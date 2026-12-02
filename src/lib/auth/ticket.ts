import crypto from "node:crypto";

/**
 * WS handoff ticket（POC）
 *
 * 用途：登录用户经 /api/chat-handoff 跳转官方 UI 后，浏览器带着短命 ticket cookie
 * 通过 nginx 访问 /oc/<tid>/；nginx auth_request 调 /api/auth/ws-ticket-check 验签，
 * 通过后由 nginx 注入 x-forwarded-user 到租户容器（trusted-proxy 模式）。
 *
 * 格式：base64url(payload).base64url(hmac-sha256)
 * payload: v1|<userId>|<username>|<tenantId>|<expEpochMs>
 *
 * 正式化：payload 可加随机 nonce 防重放；secret 走 env/密管。
 */

const TICKET_TTL_MS = 120_000; // 2 分钟够用：跳转 + 首次连接
const VERSION = "v1";

function ticketSecret(): string {
  const secret = process.env.TICKET_SECRET;
  if (!secret) {
    throw new Error("TICKET_SECRET not configured");
  }
  return secret;
}

function b64url(input: string): string {
  return Buffer.from(input).toString("base64url");
}

export function issueTicket(params: {
  userId: number;
  username: string;
  tenantId: string;
  ttlMs?: number;
}): string {
  const exp = Date.now() + (params.ttlMs ?? TICKET_TTL_MS);
  const payload = `${VERSION}|${params.userId}|${params.username}|${params.tenantId}|${exp}`;
  const mac = crypto
    .createHmac("sha256", ticketSecret())
    .update(payload)
    .digest("base64url");
  return `${b64url(payload)}.${mac}`;
}

type TicketPayload =
  | { ok: true; userId: number; username: string; tenantId: string }
  | { ok: false; reason: string };

/** 只验签 + 查过期，回传 payload 里的 tenantId（不做 expected 比对）。
 *  用途：/ui/avatar/<id> 这类「不带租户前缀、但需要知道当前会话属于谁」的资源请求。 */
export function readTicket(ticket: string | undefined): TicketPayload {
  if (!ticket) return { ok: false, reason: "missing" };
  const dot = ticket.lastIndexOf(".");
  if (dot < 0) return { ok: false, reason: "malformed" };
  const payloadB64 = ticket.slice(0, dot);
  const mac = ticket.slice(dot + 1);

  let payload: string;
  try {
    payload = Buffer.from(payloadB64, "base64url").toString("utf8");
  } catch {
    return { ok: false, reason: "malformed" };
  }

  const expectedMac = crypto
    .createHmac("sha256", ticketSecret())
    .update(payload)
    .digest("base64url");
  const macBuf = Buffer.from(mac);
  const expBuf = Buffer.from(expectedMac);
  if (macBuf.length !== expBuf.length || !crypto.timingSafeEqual(macBuf, expBuf)) {
    return { ok: false, reason: "bad signature" };
  }

  const parts = payload.split("|");
  if (parts.length !== 5 || parts[0] !== VERSION) {
    return { ok: false, reason: "malformed payload" };
  }
  const [, userIdStr, username, tenantId, expStr] = parts;
  const userId = Number(userIdStr);
  const exp = Number(expStr);
  if (!Number.isInteger(userId) || !username || !tenantId) {
    return { ok: false, reason: "malformed payload" };
  }
  if (Date.now() > exp) {
    return { ok: false, reason: "expired" };
  }
  return { ok: true, userId, username, tenantId };
}

export function verifyTicket(
  ticket: string | undefined,
  expectedTenant: string,
): TicketPayload {
  const r = readTicket(ticket);
  if (!r.ok) return r;
  if (r.tenantId !== expectedTenant) {
    return { ok: false, reason: "tenant mismatch" };
  }
  return r;
}

export const TICKET_COOKIE_NAME = "oc_ticket";
export const TICKET_COOKIE_MAX_AGE = Math.ceil(TICKET_TTL_MS / 1000);
