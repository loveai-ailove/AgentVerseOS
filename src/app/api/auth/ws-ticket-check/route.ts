import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { verifyTicket, TICKET_COOKIE_NAME } from "@/lib/auth/ticket";

/**
 * nginx auth_request 端点：验证 WS ticket，回传员工身份。
 *
 * nginx（每个 /oc/<tid>/ location）：
 *   auth_request /_internal/ticket-check;
 *   auth_request_set $oc_user $http_x_oc_user;
 *   proxy_set_header X-OC-Tenant <tid>;        # 传给本端点
 *   proxy_set_header x-forwarded-user $oc_user; # 注入容器
 *
 * 返回：
 *   200 + X-OC-User: <username>   ticket 有效且租户匹配
 *   401                          否则（ticket 缺失/过期/签名错/租户不符）
 */
export async function GET(request: Request) {
  const expectedTenant = request.headers.get("x-oc-tenant");
  if (!expectedTenant) {
    return new Response("missing tenant", { status: 400 });
  }

  const cookieStore = await cookies();
  const ticket = cookieStore.get(TICKET_COOKIE_NAME)?.value;

  const result = verifyTicket(ticket, expectedTenant);
  if (!result.ok) {
    return new Response(`ticket rejected: ${result.reason}`, { status: 401 });
  }

  return NextResponse.json(
    { ok: true },
    {
      status: 200,
      headers: {
        "X-OC-User": result.username,
        "X-OC-UserId": String(result.userId),
      },
    },
  );
}
