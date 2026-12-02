/**
 * 智能体头像取值归一化（2026-12-02）
 *
 * 背景：gateway 的 validateIdentityAvatar 接受三种值——
 * agent workspace 内相对路径 / http(s) 绝对 URL / data URI；
 * 但员工端 control-ui 只渲染 data:image/* 与站内 "/" 开头的路径
 * （bundle 内 ap(): Wf(e) || /^\/(?!\/)/，Wf 仅匹配 /^data:image\//i）。
 * 因此写 http(s) 绝对 URL 时配置本身合法、CLI 也能读，员工端却只显示
 * 兜底表情脸（AgentAvatarFace），且不会发起任何图片请求。
 *
 * 结论：管理端/模板同步一律把头像归一成 data URI 写入 openclaw.json，
 * 这样任何入口（IP、域名、反代）都能同源渲染，且不依赖文件权限。
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { stateRootDir } from "./docker";

/** gateway AVATAR_MAX_DATA_URL_CHARS / control-ui 上限：2,796,230 字符 */
export const AVATAR_MAX_DATA_URL_CHARS = 2_796_230;

/** 上传原图上限：base64 膨胀 4/3 后需落在上面的字符数内 */
export const AVATAR_MAX_SOURCE_BYTES = 1_572_864;

const DATA_URI_RE = /^data:image\/[\w.+-]+;base64,/i;

const MIME_BY_EXT: Record<string, string> = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

export function isAvatarDataUri(v: string): boolean {
  return DATA_URI_RE.test(v) && v.length <= AVATAR_MAX_DATA_URL_CHARS;
}

export function checkAvatarDataUri(uri: string): string {
  if (!DATA_URI_RE.test(uri)) throw new Error("头像 data URI 格式不正确（需 data:image/...;base64,）");
  if (uri.length > AVATAR_MAX_DATA_URL_CHARS) {
    throw new Error(
      `头像 data URI 超出上限（${uri.length} > ${AVATAR_MAX_DATA_URL_CHARS} 字符），请压缩图片后重试`,
    );
  }
  return uri;
}

/** public 下的站内路径（如 /ui/agentverse-logo.svg）→ data URI */
export function publicPathToDataUri(urlPath: string): string {
  const rel = urlPath.replace(/^\/+/, "");
  if (!rel || rel.includes("..") || path.isAbsolute(rel)) {
    throw new Error(`非法头像路径：${urlPath}`);
  }
  return fileToDataUri(path.join(process.cwd(), "public", rel));
}

function fileToDataUri(abs: string): string {
  const buf = readFileSync(abs);
  const mime = MIME_BY_EXT[path.extname(abs).toLowerCase()] || "image/png";
  return checkAvatarDataUri(`data:${mime};base64,${buf.toString("base64")}`);
}

/**
 * 历史值迁移：把写进配置的 http(s) 绝对 URL 换回 data URI。
 * 涵盖两种来源：站内静态 logo（/ui/agentverse-logo.svg）
 * 与管理端上传接口（/api/admin/tenants/avatars/<tid>/<file>）。
 * 无法识别时返回空串。
 */
function legacyAvatarUrlToDataUri(url: string): string {
  let pathname = "";
  try {
    pathname = decodeURIComponent(new URL(url).pathname);
  } catch {
    return "";
  }
  if (/\/agentverse-logo\.svg$/i.test(pathname) || pathname.startsWith("/ui/")) {
    try {
      return publicPathToDataUri(pathname);
    } catch {
      return "";
    }
  }
  const m = pathname.match(/^\/api\/admin\/tenants\/avatars\/([^/]+)\/([^/]+)$/);
  if (!m) return "";
  const tid = m[1];
  const file = path.basename(m[2]);
  const roots =
    tid === "_shared"
      ? [path.join(stateRootDir(), "_shared")]
      : [path.join(stateRootDir(), tid), path.join(stateRootDir(), tid, "state")];
  for (const root of roots) {
    const abs = path.join(root, "assets", file);
    if (existsSync(abs)) {
      try {
        return fileToDataUri(abs);
      } catch {
        return "";
      }
    }
  }
  return "";
}

/**
 * 归一化录入的头像值，返回值保证 control-ui 能渲染、gateway 校验能通过。
 * 空串 = 清除头像（回落默认表情脸）。
 */
export function normalizeAvatarValue(value: string): string {
  const s = value.trim();
  if (!s) return "";
  if (isAvatarDataUri(s)) return s;
  if (s.startsWith("/") && !s.startsWith("//")) return publicPathToDataUri(s);
  if (/^https?:\/\//i.test(s)) {
    const migrated = legacyAvatarUrlToDataUri(s);
    if (migrated) return migrated;
    throw new Error(
      "头像不能填 http(s) 绝对地址：员工端 control-ui 只渲染 data URI，请用「上传图片」或「使用 AgentVerse logo」",
    );
  }
  throw new Error(`无法识别的头像值：${s.slice(0, 60)}`);
}
