import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/current-user";
import {
  issueTicket,
  TICKET_COOKIE_MAX_AGE,
  TICKET_COOKIE_NAME,
} from "@/lib/auth/ticket";
import { ensureTenantFor } from "@/lib/tenant/provision";

/**
 * 聊天 handoff 签发（trusted-proxy 生产架构 + 自动开通）
 *
 * 产品逻辑：超管→管理平台；其他用户登录后直达自己的聊天实例。
 * 没有"分配实例"环节——租户容器由 provisioner 自动开通。
 *
 * 流程：登录用户访问 /api/chat-handoff?tenant=<tid>
 *   1. 校验 admin_session（getCurrentUser）
 *   2. 租户访问权：is_admin → 任意；否则 username === tid（自己的租户）
 *   3. ensureTenantFor：容器不存在则自动开通（docker run + 健康检查 + nginx reload），
 *      进行中 → 返回"开通中"等待页（前端 3s 自动刷新本页），失败 → 可操作的错误页
 *   4. 就绪 → 签发短命 HMAC ticket → cookie（httpOnly）
 *   5. 302 → /ui-bootstrap?tenant=<tid>
 *      服务端引导页校验登录态后，把 gateway 指针预写进 UI 的 localStorage，
 *      再跳 /ui/index.html，避免官方 UI 弹 "Switch to other Gateway?" 确认框
 *      （URL 不带 gatewayUrl 参数）
 *
 * 浏览器随后经 nginx /oc/<tid>/（auth_request 验 ticket）→ 注入 x-forwarded-user
 * → 租户容器（trusted-proxy 模式，设备自动批准）。URL 中不再出现任何 token。
 */

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function provisionPage(tenant: string, title: string, bodyHtml: string, autoReload: boolean): Response {
  const script = autoReload
    ? `<script>
(function(){
  var tries = 0;
  var t = setInterval(function(){
    tries++;
    if (tries > 60) {
      clearInterval(t);
      var el = document.getElementById('status');
      if (el) { el.innerHTML = '<p>开通时间较长，如长时间无进展请点击下方"重新开通"。</p><a href="/api/chat-handoff?tenant=${encodeURIComponent(tenant)}">重新开通</a>'; }
    } else {
      location.reload();
    }
  }, 3000);
})();
</script>`
    : "";
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>body{font-family:system-ui,-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f1f5f9}
.card{background:#fff;border-radius:16px;padding:40px 48px;box-shadow:0 10px 30px rgba(2,6,23,.08);text-align:center;max-width:460px}
h1{font-size:18px;color:#0f172a;margin:0 0 8px}p{color:#64748b;font-size:14px;line-height:1.7;margin:0 0 20px}
a,button{color:#2563eb;text-decoration:none;font-size:14px;background:none;border:none;cursor:pointer;font-family:inherit}
button.retry{padding:8px 20px;border-radius:8px;background:#2563eb;color:#fff;margin-right:10px}
button.logout{padding:8px 20px;border-radius:8px;background:#f1f5f9;color:#475569}
.spin{width:28px;height:28px;border:3px solid #e2e8f0;border-top-color:#2563eb;border-radius:50%;margin:0 auto 18px;animation:spin 1s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}</style>
</head><body><div class="card">
${autoReload ? '<div class="spin"></div>' : ""}
<h1>${esc(title)}</h1>
<div id="status">${bodyHtml}</div>
${autoReload ? "" : `<button class="retry" onclick="location.reload()">重新开通</button>
<button class="logout" onclick="fetch('/api/auth/logout',{method:'POST'}).finally(function(){location.href='/login'})">返回登录</button>`}
</div>${script}</body></html>`;
  return new NextResponse(html, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const tenant = url.searchParams.get("tenant");
  if (!tenant) {
    return NextResponse.json({ error: "missing ?tenant=<tid>" }, { status: 400 });
  }
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(tenant)) {
    return NextResponse.json({ error: "invalid tenant id" }, { status: 400 });
  }

  const user = await getCurrentUser();
  if (!user) {
    // 未登录：回登录页（带 redirect，登录后回到自己的 handoff）
    return NextResponse.redirect(
      new URL(
        `/login?redirect=${encodeURIComponent(`/api/chat-handoff?tenant=${tenant}`)}`,
        request.url,
      ),
      302,
    );
  }

  // 访问权：管理员任意；普通用户仅自己的租户（username === tid）
  if (!user.isAdmin && user.username !== tenant) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  // 自动开通：容器不存在则创建（首次约 10-60s）；休眠则 docker start
  const state = await ensureTenantFor(tenant);
  if (state.status === "provisioning") {
    return provisionPage(
      tenant,
      "正在开通您的专属 AI 助手",
      `<p>首次使用需要初始化您的独立实例（约 10-60 秒），页面将自动刷新，请勿关闭。</p>`,
      true,
    );
  }
  if (state.status === "failed") {
    return provisionPage(
      tenant,
      "实例开通失败",
      `<p>账号 <b>${esc(tenant)}</b> 的专属 AI 助手初始化未成功。<br><span style="color:#94a3b8;font-size:12px">${esc(state.error)}</span></p>`,
      false,
    );
  }

  const ticket = issueTicket({
    userId: user.id,
    username: user.username,
    tenantId: tenant,
  });

  // 浏览器可达的统一入口 = 本站 origin（nginx 反代 /oc/<tid>/）
  const forwardedHost = request.headers.get("x-forwarded-host");
  const host = forwardedHost ?? request.headers.get("host") ?? "localhost:8890";
  const proto = request.headers.get("x-forwarded-proto") ?? "http";
  const origin = `${proto}://${host}`;

  // 不再在 URL 里带 gatewayUrl 参数：参数与 UI 已存设置不一致时会触发
  // "Switch to other Gateway?" 确认框。改由服务端引导页预写 localStorage。
  const target = `${origin}/ui-bootstrap?tenant=${encodeURIComponent(tenant)}`;

  const res = NextResponse.redirect(target, 302);
  res.cookies.set(TICKET_COOKIE_NAME, ticket, {
    httpOnly: true,
    sameSite: "lax",
    secure: false, // 私有化部署走 http；https 后改为 true
    path: "/",
    maxAge: TICKET_COOKIE_MAX_AGE,
  });
  return res;
}
