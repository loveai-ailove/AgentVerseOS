import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { verifyTicket, TICKET_COOKIE_NAME } from "@/lib/auth/ticket";
import { getCurrentUser } from "@/lib/auth/current-user";

/**
 * nginx auth_request 端点：验证 WS ticket，回传员工身份。
 *
 * nginx（每个 /oc/<tid>/ location）：
 *   auth_request /_internal/ticket-check;
 *   auth_request_set $oc_user $upstream_http_x_oc_user;
 *   proxy_set_header X-OC-Tenant <tid>;        # 传给本端点
 *   proxy_set_header x-forwarded-user $oc_user; # 注入容器
 *
 * 认证顺序：
 *   1) oc_ticket（handoff 签发，TTL 120s）有效且租户匹配 → 200
 *   2) ticket 缺失/过期 → 回退校验 Portal 登录会话（admin_session），
 *      并重新校验租户访问权（is_admin 任意；否则 username === tenantId）→ 200
 *      —— 修复 WS 断开自动重连时 ticket 已过期导致的 401 重登死循环
 *      （企业场景：笔记本睡眠/网络抖动/页面后台挂起，必踩）
 *   3) 都没有 → 401
 *
 * 安全边界不变：能过本端点的只有「持有有效 ticket」或「已登录 Portal 且
 * 对该租户有访问权」的请求；跨租户访问在第 2 步被 tenantId 校验拦住。
 */
export async function GET(request: Request) {
  const expectedTenant = request.headers.get("x-oc-tenant");
  if (!expectedTenant) {
    return new Response("missing tenant", { status: 400 });
  }

  const ok = (username: string, userId: number | string) =>
    NextResponse.json(
      { ok: true },
      {
        status: 200,
        headers: {
          "X-OC-User": username,
          "X-OC-UserId": String(userId),
        },
      },
    );

  const cookieStore = await cookies();
  const ticket = cookieStore.get(TICKET_COOKIE_NAME)?.value;
  const result = verifyTicket(ticket, expectedTenant);
  if (result.ok) {
    return ok(result.username, result.userId);
  }

  // ticket 失效 → 回退：Portal 登录会话 + 租户访问权
  try {
    const user = await getCurrentUser();
    if (user && (user.isAdmin || user.username === expectedTenant)) {
      return ok(user.username, user.id);
    }
  } catch {
    // 会话查询失败按 401 处理
  }

  return new Response(`ticket rejected: ${result.reason}`, { status: 401 });
}
