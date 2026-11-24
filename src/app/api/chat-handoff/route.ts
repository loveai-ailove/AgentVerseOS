import { NextResponse } from "next/server";
import { promises as fs } from "node:fs";
import path from "node:path";
import { getCurrentUser } from "@/lib/auth/current-user";
import {
  issueTicket,
  TICKET_COOKIE_MAX_AGE,
  TICKET_COOKIE_NAME,
} from "@/lib/auth/ticket";

/**
 * 聊天 handoff 签发（trusted-proxy 生产架构）
 *
 * 流程：登录用户访问 /api/chat-handoff?tenant=<tid>
 *   1. 校验 admin_session（getCurrentUser）
 *   2. 租户访问权：is_admin → 任意；否则 username === tid（自己的租户）
 *   3. 签发短命 HMAC ticket → cookie（httpOnly）
 *   4. 302 → /ui-bootstrap.html?tenant=<tid>
 *      引导页把 gateway 指针预写进 UI 的 localStorage 后跳 /ui/index.html，
 *      避免官方 UI 弹 "Switch to other Gateway?" 确认框（URL 不带 gatewayUrl 参数）
 *
 * 浏览器随后经 nginx /oc/<tid>/（auth_request 验 ticket）→ 注入 x-forwarded-user
 * → 租户容器（trusted-proxy 模式，设备自动批准）。URL 中不再出现任何 token。
 */
const POC_REGISTRY = path.join(process.cwd(), "poc", "tenants.json");

type TenantEntry = {
  label: string;
  gatewayPort: number;
  secret: string;
};

export async function GET(request: Request) {
  const user = await getCurrentUser();
  if (!user) {
    // 未登录：回登录页（带 redirect，登录后回来）
    return NextResponse.redirect(new URL("/login", request.url), 302);
  }

  const url = new URL(request.url);
  const tenant = url.searchParams.get("tenant");
  if (!tenant) {
    return NextResponse.json({ error: "missing ?tenant=<tid>" }, { status: 400 });
  }
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(tenant)) {
    return NextResponse.json({ error: "invalid tenant id" }, { status: 400 });
  }

  let registry: Record<string, TenantEntry>;
  try {
    registry = JSON.parse(await fs.readFile(POC_REGISTRY, "utf8"));
  } catch {
    return NextResponse.json({ error: "tenant registry unavailable" }, { status: 500 });
  }

  const entry = registry[tenant];
  if (!entry) {
    // 普通用户登录后会被分流到 /api/chat-handoff?tenant=<username>；
    // 若该用户还没分配聊天实例，给一个友好页面而不是 JSON 404
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>暂无聊天实例</title>
<style>body{font-family:system-ui,-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f1f5f9}
.card{background:#fff;border-radius:16px;padding:40px 48px;box-shadow:0 10px 30px rgba(2,6,23,.08);text-align:center;max-width:420px}
h1{font-size:18px;color:#0f172a;margin:0 0 8px}p{color:#64748b;font-size:14px;line-height:1.7;margin:0 0 20px}
a{color:#2563eb;text-decoration:none;font-size:14px}</style></head>
<body><div class="card"><h1>您还没有分配聊天实例</h1>
<p>账号 <b>${tenant.replace(/[<>]/g, "")}</b> 尚未开通专属 AI 助手，请联系管理员开通后再试。</p>
<a href="/login">返回登录</a></div></body></html>`;
    return new NextResponse(html, { status: 404, headers: { "Content-Type": "text/html; charset=utf-8" } });
  }

  // 访问权：管理员任意；普通用户仅自己的租户（username === tid）
  if (!user.isAdmin && user.username !== tenant) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  const ticket = issueTicket({
    userId: user.id,
    username: user.username,
    tenantId: tenant,
  });

  // 浏览器可达的统一入口 = 本站 origin（nginx 反代 /oc/<tid>/）
  const forwardedHost = request.headers.get("x-forwarded-host");
  const host = forwardedHost ?? request.headers.get("host") ?? "localhost:8800";
  const proto = request.headers.get("x-forwarded-proto") ?? "http";
  const origin = `${proto}://${host}`;

  // 不再在 URL 里带 gatewayUrl 参数：参数与 UI 已存设置不一致时会触发
  // "Switch to other Gateway?" 确认框。改由静态引导页预写 localStorage。
  const target = `${origin}/ui-bootstrap.html?tenant=${encodeURIComponent(tenant)}`;

  const res = NextResponse.redirect(target, 302);
  res.cookies.set(TICKET_COOKIE_NAME, ticket, {
    httpOnly: true,
    sameSite: "lax",
    secure: false, // POC http；生产 https 后自动 true
    path: "/",
    maxAge: TICKET_COOKIE_MAX_AGE,
  });
  return res;
}
