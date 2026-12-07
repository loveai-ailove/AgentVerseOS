import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import fsp from "node:fs/promises";
import path from "node:path";
import { getCurrentUser } from "@/lib/auth/current-user";
import { readTicket, TICKET_COOKIE_NAME } from "@/lib/auth/ticket";
import { stateRootDir } from "@/lib/tenant/docker";

/**
 * control-ui 用户头像资源：/ui/api/users/<profileId>/avatar?v=<revision>
 *
 * 背景（2026-12-07）：
 *   租户 gateway 配了 gateway.controlUi.basePath=/ui，presence 的 selfUser.avatarUrl
 *   是带 /ui 前缀的同源路径 `/ui/api/users/<id>/avatar?v=<sha>`。该路径此前没有任何
 *   nginx 精确路由，落到 location /ui/ 的 SPA 回退（rewrite ^ /ui/index.html break），
 *   浏览器 <img> 拿到的是 HTML（约 42KB，与 ?v= 无关）→ 图片解析失败 → 个人资料页
 *   永远显示默认头像，换头像"看起来没生效"（实际已写入租户 state 库）。
 *
 * 与 /ui/avatar/<agentId>（助手头像，2026-12-02）同一模式：nginx 精确转给本路由，
 * 这里按「当前会话所属租户」直接读租户 state 库 user_profiles 表（容器休眠时也可读，
 * 不依赖租户 gateway 在线）。
 *
 * 租户判定：oc_ticket（handoff 签发的短命票据）优先；回退到 Portal 登录会话
 * （员工 username === tenant）。都确定不了 → 404（前端回落默认头像）。
 * ?v= 仅作缓存破坏，本路由不校验。
 */

export const dynamic = "force-dynamic";

const PROFILE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MIME_OK = new Set(["image/png", "image/jpeg", "image/webp"]);

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** avatar_mime 缺失/不可信时按魔数回退（gateway 侧同样只放行三种 mime）。 */
function sniffMime(bytes: Buffer): string {
  if (bytes.length > 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") {
    return "image/webp";
  }
  if (bytes.subarray(0, 8).equals(PNG_MAGIC)) return "image/png";
  if (bytes.length > 1 && bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  return "image/png";
}

async function readTenantUserAvatar(
  tenantId: string,
  profileId: string,
): Promise<{ mime: string; bytes: Buffer } | null> {
  // state 布局随版本有 <root>/<tid>/state/openclaw.sqlite 与 <root>/<tid>/openclaw.sqlite
  // 两种，依次探测（与 provision.ts 的探测逻辑一致；不依赖 resolveStateDir 的
  // openclaw.json 探测——config 在 <root>/<tid>/ 而 sqlite 在 <root>/<tid>/state/）。
  const base = path.join(stateRootDir(), tenantId);
  const dbPath = (await Promise.all(
    [path.join(base, "state", "openclaw.sqlite"), path.join(base, "openclaw.sqlite")].map(async (p) => {
      try {
        await fsp.access(p);
        return p;
      } catch {
        return null;
      }
    }),
  )).find((p): p is string => p !== null);
  if (!dbPath) return null;
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 2000 });
  try {
    const row = db
      .prepare("SELECT avatar, avatar_mime FROM user_profiles WHERE id = ?")
      .get(profileId) as { avatar: Buffer | Uint8Array | null; avatar_mime: string | null } | undefined;
    if (!row?.avatar) return null;
    const bytes = Buffer.isBuffer(row.avatar) ? row.avatar : Buffer.from(row.avatar);
    if (!bytes.length) return null;
    const mime =
      typeof row.avatar_mime === "string" && MIME_OK.has(row.avatar_mime) ? row.avatar_mime : sniffMime(bytes);
    return { mime, bytes };
  } finally {
    db.close();
  }
}

export async function GET(
  _request: Request,
  ctx: { params: Promise<{ profileId: string }> },
) {
  const { profileId } = await ctx.params;
  if (!PROFILE_ID_RE.test(profileId)) {
    return new NextResponse("invalid profile id", { status: 400 });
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
      const img = await readTenantUserAvatar(tenantId, profileId);
      if (img) {
        return new NextResponse(new Uint8Array(img.bytes), {
          status: 200,
          headers: {
            "Content-Type": img.mime,
            "Content-Length": String(img.bytes.length),
            // ?v=（avatar sha）已在 URL 里做版本破坏；短缓存避免每次侧栏重建都打 Next。
            "Cache-Control": "private, max-age=60",
          },
        });
      }
    } catch {
      /* 不是有效租户或库读不到：继续尝试下一个候选 */
    }
  }

  return new NextResponse("avatar not found", { status: 404 });
}

/** 预检不提示任何租户信息。 */
export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: { Allow: "GET, OPTIONS" } });
}
