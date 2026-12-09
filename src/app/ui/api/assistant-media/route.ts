import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { getCurrentUser } from "@/lib/auth/current-user";
import { readTicket, TICKET_COOKIE_NAME } from "@/lib/auth/ticket";
import { prisma } from "@/lib/prisma";

/**
 * control-ui 入站/工作区附件：/ui/__openclaw__/assistant-media?<query>
 *
 * 背景（2026-12-08，方案已知问题 #10）：官方 UI 的附件可用性探测（meta=1，
 *   gateway 侧需 operator 鉴权）与附件字节下载（HMAC mediaTicket，无需鉴权）
 *   都由 UI 按 data-openclaw-control-ui-base-path=/ui 拼成「/ui 前缀的同源路径」。
 *   nginx 此前没有该路径的精确路由，全部落到 location /ui/ 的 SPA 回退 →
 *   浏览器拿到 index.html（状态 200）→ 可用性探测解析 JSON 失败 →
 *   用户上传的文件 chip 永远显示「不可用」，无法反复下载查看。
 *
 * 机制（与 /ui/api/chat/media/ 出站路由同一族，但鉴权路径不同）：
 *   租户识别顺序 = oc_ticket（handoff 签发）→ 登录会话（username === 租户 id）
 *   →（管理员）全部 ACTIVE 租户。命中候选后，把请求原样经「nginx 的
 *   /oc/<tid>/ 反代」再进租户 gateway —— 不直连容器 IP：
 *     - 租户 gateway 是 trusted-proxy 模式（trustedProxies 仅 nginx 在租户网的
 *       固定 IP），宿主/Next 的 veth IP 过不了 operator 鉴权（实测 401；
 *       trusted-proxy 模式下共享密码仅 localDirect(loopback) 生效，且与
 *       trusted-proxy 互斥、容器里根本没配 token）；
 *     - 而 meta=1 探测强制走 operator 鉴权（gateway 代码
 *       needsAuthentication = ingress || isMetaRequest || !ticketCandidate）。
 *   绕道 /oc/<tid>/ 后，nginx auth_request 验 ticket（与 WS 完全同一套边界，
 *   含 ticket 过期回退登录会话），注入 x-forwarded-user + x-oc-secret，
 *   gateway 以 trusted-proxy 身份放行，媒体策略/会话可见性/HMAC ticket/
 *   Range 全部由 gateway 原生执行。授权链路 = 浏览器 cookie → ticket 校验 →
 *   gateway，与现有 WS 链路完全一致，不新增任何信任面。
 *
 * 注意：
 *   - 必须流式透传（直接返回 upstream body），不得 arrayBuffer 缓冲：附件可达
 *     GB 级（视频），nginx 侧已配 proxy_buffering off。
 *   - Cookie 必须原样转发：nginx auth_request 靠它验 ticket/登录会话。
 *   - Origin 原样转发、缺失则不带：gateway 对「无 Origin」的 trusted-proxy
 *     请求直接放行（auth.ts: 无 origin 且非 requireSameOriginFetchWithoutOrigin
 *     → 通过）；携带时必须是 allowedOrigins（用户入口 origin）之一。
 *   - 不转发 Authorization 头：本链路鉴权只走 cookie→ticket→trusted-proxy，
 *     显式凭据在 trusted-proxy 模式下反而会被 gateway 拒绝。
 *   - 502/503/504 = 该租户 gateway 休眠/不可达 → 换下一个候选；
 *     401/403 = 该租户边界拒绝（ticket 过期且会话不匹配等）→ 同样换下一个，
 *     全部候选被拒时回最后一个 401/403（与出站路由对 404 的处理同构）。
 */
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const UPSTREAM_TIMEOUT_MS = 600_000; // 与 nginx proxy_read_timeout 对齐：大文件慢慢流

/** nginx 统一入口（本机回环）：/oc/<tid>/ 反代所在。 */
function nginxEntryBase(): string {
  const port = (process.env.TENANT_ENTRY_PORT ?? "8890").trim() || "8890";
  return `http://127.0.0.1:${port}`;
}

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

const FORWARD_REQUEST_HEADERS = ["origin", "range", "if-range", "if-none-match", "accept", "user-agent"];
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

/**
 * 经 nginx /oc/<tid>/ 转发到该租户 gateway 的 assistant-media 路由。
 * 成功返回响应；租户不存在/不可达返回 null 让上层换下一个候选。
 */
async function proxyToTenant(tenantId: string, request: Request): Promise<Response | null> {
  let tenant;
  try {
    tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  } catch {
    return null;
  }
  if (!tenant || tenant.status !== "ACTIVE") return null;

  const u = new URL(request.url);
  // 保留原 query（source/sessionKey/messageId/mediaTicket/meta/variant… 全部原样）。
  // /oc/<tid>/ 的 proxy_pass 带尾斜杠：/oc/<tid>/ui/... → gateway /ui/...（basePath=/ui）。
  const upstreamUrl = `${nginxEntryBase()}/oc/${encodeURIComponent(tenantId)}/ui/__openclaw__/assistant-media${u.search}`;

  const headers = new Headers();
  const cookie = request.headers.get("cookie");
  if (cookie) headers.set("cookie", cookie);
  for (const key of FORWARD_REQUEST_HEADERS) {
    const v = request.headers.get(key);
    if (v) headers.set(key, v);
  }

  let up: Response;
  try {
    up = await fetch(upstreamUrl, {
      method: request.method,
      headers,
      // meta=1 的 POST（allow 图片）无 body；有 body 时透传。
      body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      redirect: "manual",
    });
  } catch {
    return null; // nginx/入口不可达：换下一个候选
  }

  // gateway 休眠/不可达：nginx 回 502/503/504（body 已读完，安全丢弃）→ 换候选
  if (up.status === 502 || up.status === 503 || up.status === 504) {
    await up.body?.cancel().catch(() => {});
    return null;
  }

  const out = new Headers();
  for (const key of PASS_THROUGH_RESPONSE_HEADERS) {
    const v = up.headers.get(key);
    if (v) out.set(key, v);
  }
  // 流式透传：body 直接交给客户端，不缓冲
  return new Response(up.body, { status: up.status, statusText: up.statusText, headers: out });
}

async function handle(request: Request) {
  const candidates = await resolveTenantCandidates();
  if (candidates.length === 0) {
    return new NextResponse("assistant media not found", { status: 404 });
  }

  let lastError: unknown;
  let lastRefused: Response | null = null; // 401/403：该租户边界拒绝
  let lastNotFound: Response | null = null; // 404：gateway 权威「无此附件」
  for (const tenantId of candidates) {
    let res: Response | null;
    try {
      res = await proxyToTenant(tenantId, request);
    } catch (e) {
      lastError = e;
      continue;
    }
    if (!res) continue; // 容器休眠/不可达：换下一个候选
    if (res.status === 401 || res.status === 403) {
      lastRefused = res;
      continue;
    }
    if (res.status === 404) {
      lastNotFound = res;
      continue;
    }
    return res;
  }

  if (lastRefused) return lastRefused;
  if (lastNotFound) return lastNotFound;
  if (lastError) throw lastError;
  return new NextResponse("assistant media not found", { status: 404 });
}

export async function GET(request: Request) {
  return handle(request);
}

export async function HEAD(request: Request) {
  return handle(request);
}

export async function POST(request: Request) {
  return handle(request);
}
