import { NextResponse } from "next/server";
import { readFileSync } from "node:fs";
import path from "node:path";
import { getCurrentUser } from "@/lib/auth/current-user";

/**
 * UI 引导页（服务端路由）
 *
 * 背景：public/ui-bootstrap.html 是静态文件，Next 只在 /ui-bootstrap.html 路径下
 * 提供它；而 /api/chat-handoff 的 302 目标是 /ui-bootstrap（不带 .html）→ 404。
 * 本路由补上 /ui-bootstrap，并按设计在服务端校验登录态后再放出引导页。
 *
 * 流程：
 *   1. 校验 ?tenant= 格式
 *   2. getCurrentUser：未登录 → 302 /login?redirect=...
 *   3. 访问权：管理员任意；普通用户仅自己的租户（username === tenant）
 *   4. 返回 public/ui-bootstrap.html（客户端脚本预写 gateway 指针到
 *      localStorage 后 location.replace("/ui/")，nginx /oc/<tid>/ 凭
 *      chat-handoff 种下的 ticket cookie 通过 auth_request）
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const tenant = url.searchParams.get("tenant") ?? "";
  // 经 nginx 反代时 request.url 是上游地址（localhost:3001），
  // 真实 origin 要从 X-Forwarded-Host/Proto 取（与 chat-handoff 一致）
  const forwardedHost = request.headers.get("x-forwarded-host");
  const host = forwardedHost ?? request.headers.get("host") ?? "localhost:3001";
  const proto = request.headers.get("x-forwarded-proto") ?? "http";
  const origin = `${proto}://${host}`;

  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(tenant)) {
    return NextResponse.redirect(new URL("/login", origin), 302);
  }

  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.redirect(
      new URL(
        `/login?redirect=${encodeURIComponent(`/ui-bootstrap?tenant=${tenant}`)}`,
        origin,
      ),
      302,
    );
  }
  if (!user.isAdmin && user.username !== tenant) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  let html: string;
  try {
    html = readFileSync(
      path.join(process.cwd(), "public", "ui-bootstrap.html"),
      "utf8",
    );
  } catch {
    return NextResponse.json(
      { error: "ui-bootstrap.html missing from public/" },
      { status: 500 },
    );
  }
  return new NextResponse(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}
