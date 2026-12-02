import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import fsp from "node:fs/promises";
import path from "node:path";
import { getCurrentUser } from "@/lib/auth/current-user";
import { readTicket, TICKET_COOKIE_NAME } from "@/lib/auth/ticket";
import { loadTenantConfig } from "@/lib/tenant/ops";

/**
 * control-ui 助手头像资源：/ui/avatar/<agentId>?v=<revision>
 *
 * 背景（2026-12-02）：
 *   gateway（2026.11.5）给 employee-side control-ui 返回的是「同源资源 URL」而不是
 *   data URI，形如 `/avatar/main?v=<rev>`；官方前端只接受带 resourceBasePath（由 nginx
 *   注入的 data-openclaw-control-ui-base-path="/ui"）前缀的路径，裸 `/avatar/main`
 *   会被 yT()/lT() 判定不匹配后直接丢弃（nginx 侧看不到请求，侧栏永远落默认黄脸）。
 *
 * 因此租户 gateway 统一配置 `gateway.controlUi.basePath = "/ui"`，让前端拿到
 * `/ui/avatar/main?v=<rev>` 并发起 fetch；该路径由 nginx 精确转给本路由（不再回退
 * index.html），这里按「当前会话所属租户」读取 openclaw.json 的 identity.avatar
 * （data URI）解码回图片。
 *
 * 租户判定：oc_ticket（handoff 签发的短命票据）优先；过期回退到 Portal 登录会话
 * （员工 username === tenant）。两者都确定不了（例如管理员没有 ticket 时打开员工端）
 * → 返回 AgentVerse 默认 logo，不再回落黄脸。
 */

export const dynamic = "force-dynamic";

const AGENT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const DATA_URI_RE = /^data:([\w.+-]+\/[\w.+-]+);base64,([\s\S]+)$/i;
const DEFAULT_LOGO = path.join(process.cwd(), "public", "ui", "agentverse-logo.svg");

function decodeDataUri(uri: string): { mime: string; bytes: Buffer } | null {
  const m = DATA_URI_RE.exec(uri.trim());
  if (!m) return null;
  try {
    const bytes = Buffer.from(m[2], "base64");
    return bytes.length ? { mime: m[1], bytes } : null;
  } catch {
    return null;
  }
}

function imageResponse(mime: string, bytes: Buffer): Response {
  return new NextResponse(new Uint8Array(bytes), {
    status: 200,
    headers: {
      "Content-Type": mime,
      "Content-Length": String(bytes.length),
      // revision 在 query 里，配置变更会自然 bust；短缓存避免每次侧栏重建都打 Next。
      "Cache-Control": "private, max-age=60",
    },
  });
}

async function defaultLogoResponse(): Promise<Response> {
  try {
    const svg = await fsp.readFile(DEFAULT_LOGO);
    if (svg.length) return imageResponse("image/svg+xml", svg);
  } catch {
    /* 文件缺失时走下面的 404 */
  }
  return new NextResponse("avatar not found", { status: 404 });
}

/** 取某个 agent 的 identity.avatar；agentId 不命中时回退 main。 */
function readIdentityAvatar(config: Record<string, unknown>, agentId: string): string {
  const entries = (config as { agents?: { entries?: Record<string, unknown> } })?.agents?.entries;
  if (!entries || typeof entries !== "object") return "";
  const pick = (id: string): string => {
    const entry = entries[id] as { identity?: { avatar?: unknown } } | undefined;
    const v = entry?.identity?.avatar;
    return typeof v === "string" ? v : "";
  };
  return pick(agentId) || pick("main");
}

export async function GET(
  _request: Request,
  ctx: { params: Promise<{ agentId: string }> },
) {
  const { agentId } = await ctx.params;
  if (!AGENT_ID_RE.test(agentId)) {
    return new NextResponse("invalid agent id", { status: 400 });
  }

  const candidates: string[] = [];
  try {
    const ticket = (await cookies()).get(TICKET_COOKIE_NAME)?.value;
    const payload = readTicket(ticket);
    if (payload.ok) candidates.push(payload.tenantId);
  } catch {
    /* cookies 不可用时继续用登录会话 */
  }
  try {
    const user = await getCurrentUser();
    if (user?.username && !candidates.includes(user.username)) candidates.push(user.username);
  } catch {
    /* 未登录：只靠 ticket */
  }

  for (const tenantId of candidates) {
    try {
      const { config } = await loadTenantConfig(tenantId);
      const decoded = decodeDataUri(readIdentityAvatar(config, agentId));
      if (decoded) return imageResponse(decoded.mime, decoded.bytes);
    } catch {
      /* 不是有效租户或配置读不到：继续尝试下一个候选 */
    }
  }

  return defaultLogoResponse();
}

/** 预检不提示任何租户信息。 */
export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: { Allow: "GET, OPTIONS" } });
}
