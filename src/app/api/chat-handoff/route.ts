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
 *   4. 302 → /ui/index.html?gatewayUrl=ws://<本站>/oc/<tid>/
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
    return NextResponse.json({ error: `unknown tenant: ${tenant}` }, { status: 404 });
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

  const gwUrl = `ws://${host}/oc/${tenant}/`;
  const target = `${origin}/ui/index.html?gatewayUrl=${encodeURIComponent(gwUrl)}`;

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
