import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { getCurrentUser } from "@/lib/auth/current-user";
import { readTicket, TICKET_COOKIE_NAME } from "@/lib/auth/ticket";
import { prisma } from "@/lib/prisma";
import { resolveContainerIp, TENANT_GATEWAY_PORT } from "@/lib/tenant/docker";

/**
 * control-ui 外发媒体下载：/ui/api/chat/media/outgoing/<sessionKey>/<attachmentId>/(full|thumbnail)
 *
 * 背景（2026-12-07 test1 PPT 下载损坏事件）：
 *   官方 UI 的附件下载 URL 是带 /ui 前缀的同源路径（gateway.controlUi.basePath=/ui），
 *   此前 nginx 没有该路径的精确路由，落到 location /ui/ 的 SPA 回退 → 浏览器把
 *   index.html（约 42KB，状态码 200）当 .pptx 存盘 → WPS 报「文件已损坏」。
 *   与 /ui/api/users/<id>/avatar（同日修复）同一类坑，是第三个。
 *
 * 机制：
 *   租户识别顺序 = oc_ticket（handoff 签发）→ 登录会话（username === 租户 id）
 *   →（管理员）全部 ACTIVE 租户。命中候选后，把请求原样流式转发到该租户 gateway
 *   <containerIp>:18789/api/chat/media/...（保留原 query 的 mediaTicket 与 Range/
 *   条件头），逐个候选尝试：gateway 侧的 mediaTicket 是内存 grant（TTL 5min、绑定
 *   签发它的 WS 连接），别家租户的 ticket 在本 gateway 解析不到 → 404，因此多候选
 *   试探是安全的，授权完全由 gateway 判定。
 *
 * 注意：
 *   - 必须流式透传（直接返回 upstream body），不得 arrayBuffer 缓冲：视频等可达
 *     GB 级，缓冲会吃满内存/临时盘。
 *   - 不转发 X-Forwarded-* 头：本路由从宿主 veth 直连租户 gateway（来源 IP 非
 *     trusted-proxy），带转发头会让 gateway 判 unattributable-proxy 并告警。
 */
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const UPSTREAM_TIMEOUT_MS = 600_000; // 与 nginx proxy_read_timeout 对齐：大文件慢慢流

/** 识别当前请求可访问的租户（有序去重）：ticket → 登录会话 →（admin）全部 ACTIVE。 */
async function resolveTenantCandidates(): Promise<string[]> {
  const ordered: string[] = [];
  const push = (id?: string | null) => {
    const s = (id ?? "").trim();
    if (s && !ordered.includes(s)) ordered.push(s);
  };

  try {
    const ticket = (await cookies()).get(TICKET_COOKIE_NAME)?.value;
    const payload = readTicket(ticket);
    if (payload.ok) push(payload.tenantId);
  } catch {
    /* cookies 不可用：继续用登录会话 */
  }

  try {
    const user = await getCurrentUser();
    if (user?.username) push(user.username);
    if (user?.isAdmin) {
      const tenants = await prisma.tenant.findMany({
        where: { status: "ACTIVE" },
        select: { id: true },
      });
      for (const t of tenants) push(t.id);
    }
  } catch {
    /* 未登录：只靠 ticket */
  }

  return ordered;
}

const FORWARD_REQUEST_HEADERS = ["range", "if-range", "if-none-match", "accept", "user-agent"];
const PASS_THROUGH_RESPONSE_HEADERS = [
  "content-type",
  "content-disposition",
  "content-length",
  "content-range",
  "accept-ranges",
  "cache-control",
  "etag",
  "last-modified",
];

/** 转发到指定租户 gateway；成功（含 404）返回响应，不可达/无该租户返回 null 让上层换下一个候选。 */
async function proxyToTenant(tenantId: string, request: Request): Promise<Response | null> {
  let ip: string;
  try {
    const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant || tenant.status !== "ACTIVE") return null;
    ip = resolveContainerIp(tenant);
  } catch {
    return null;
  }

  const u = new URL(request.url);
  const idx = u.pathname.indexOf("/api/chat/media/");
  if (idx < 0) return null; // 本路由只挂在 /ui/api/chat/media/ 下，理论不可达
  const gwPath = u.pathname.slice(idx); // /api/chat/media/outgoing/...（保留原编码）

  const headers = new Headers();
  for (const key of FORWARD_REQUEST_HEADERS) {
    const v = request.headers.get(key);
    if (v) headers.set(key, v);
  }

  let up: Response;
  try {
    up = await fetch(`http://${ip}:${TENANT_GATEWAY_PORT}${gwPath}${u.search}`, {
      method: request.method,
      headers,
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch {
    return null; // 容器休眠/不可达：换下一个候选
  }

  const out = new Headers();
  for (const key of PASS_THROUGH_RESPONSE_HEADERS) {
    const v = up.headers.get(key);
    if (v) out.set(key, v);
  }
  // 流式透传：body 直接交给客户端，不缓冲
  return new Response(up.body, { status: up.status, statusText: up.statusText, headers: out });
}

export async function GET(request: Request) {
  const candidates = await resolveTenantCandidates();
  if (candidates.length === 0) {
    return new NextResponse("media not found", { status: 404 });
  }

  let lastError: unknown;
  // gateway 的 404 是该租户的权威答案（ticket 无效/过期/附件不存在）；
  // 全部候选都 404 时原样返回最后一个（而非本路由的通用 404）
  let lastNotFound: Response | null = null;
  for (const tenantId of candidates) {
    try {
      const res = await proxyToTenant(tenantId, request);
      if (!res) continue; // 容器休眠/不可达：换下一个候选
      if (res.status === 404) {
        lastNotFound = res;
        continue;
      }
      return res;
    } catch (e) {
      lastError = e;
    }
  }

  if (lastNotFound) return lastNotFound;
  if (lastError) throw lastError;
  return new NextResponse("media not found", { status: 404 });
}

export async function HEAD(request: Request) {
  return GET(request);
}
