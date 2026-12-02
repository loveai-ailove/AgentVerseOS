import { NextResponse } from "next/server";
import { readFileSync } from "node:fs";
import path from "node:path";
import { getCurrentUser } from "@/lib/auth/current-user";
import { userEntryOrigin } from "@/lib/tenant/public-origin";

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
  // 统一用「用户入口」origin（与 chat-handoff 一致），保证未登录跳转也落在
  // nginx（/ui、/oc 只在 nginx 上可用），而不是当前请求端口（可能是管理端 3001）。
  const origin = userEntryOrigin(request);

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
