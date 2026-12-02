import { NextResponse } from "next/server";
import { handleApiError } from "@/lib/api";
import { requireApiPermission } from "@/lib/auth/api-auth";
import { logOperation } from "@/lib/logger";
import { OperType } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import crypto from "node:crypto";
import { env, resolveStateDir, stateRootDir } from "@/lib/tenant/docker";
import fsp from "node:fs/promises";
import path from "node:path";
import { AVATAR_MAX_SOURCE_BYTES, checkAvatarDataUri } from "@/lib/tenant/avatar";

const MAX_BYTES = AVATAR_MAX_SOURCE_BYTES;
const EXT_BY_TYPE: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

function avatarUrl(tenantId: string, file: string): string {
  const host = env("TENANT_PUBLIC_HOST", "127.0.0.1");
  const port = env("TENANT_ENTRY_PORT", "8890");
  return `http://${host}:${port}/api/admin/tenants/avatars/${encodeURIComponent(tenantId)}/${file}`;
}

/**
 * 头像上传（身份配置，2026-11-26；2026-11-27 增加 shared 模式；2026-12-02 改返回 data URI）
 * POST multipart { tenant, file, shared? } → { url, file, legacyUrl }
 *   单租户：存宿主 state 卷 <stateRoot>/<tid>/assets/avatar-<rand>.<ext>
 *   shared（tenant=all 或 shared=1，「所有租户」模式）：存 <stateRoot>/_shared/assets/，单文件共用
 *
 * 返回值 url 是 data URI，不是文件 URL：员工端 control-ui 只渲染 data URI
 * 与站内 "/" 路径（bundle 内 ap()/Wf），http(s) 绝对 URL 会被丢弃并回落默认
 * 表情脸。Data URI 会直接写进 openclaw.json 的 identity.avatar。
 * legacyUrl 仅供历史兼容，不建议再使用。
 */
export async function POST(request: Request) {
  const t0 = Date.now();
  try {
    await requireApiPermission("tenant:agent:manage");
    const form = await request.formData();
    const tenant = String(form.get("tenant") || "").trim();
    const file = form.get("file");
    // shared 模式（2026-11-27）：「所有租户」上传落到 stateRoot/_shared，单文件所有租户共用
    const isShared = tenant === "all" || String(form.get("shared") || "") === "1";
    if (!isShared && !tenant) throw new Error("缺少 tenant");
    if (!(file instanceof File)) throw new Error("缺少文件（multipart 字段 file）");
    if (!isShared) {
      const tenantRow = await prisma.tenant.findUnique({ where: { id: tenant } });
      if (!tenantRow) throw new Error(`租户 ${tenant} 不存在`);
    }

    const ext = EXT_BY_TYPE[file.type] || (file.name.match(/\.(png|jpe?g|webp|gif)$/i)?.[1]?.toLowerCase().replace("jpeg", "jpg") || "");
    if (!ext) throw new Error("仅支持 png/jpeg/webp/gif 图片");
    if (file.size > MAX_BYTES) throw new Error("图片超过 1.5MB 限制（头像需内联为 data URI 下发）");

    const buf = Buffer.from(await file.arrayBuffer());
    const dataUri = checkAvatarDataUri(`data:${file.type || "image/png"};base64,${buf.toString("base64")}`);
    const baseDir = isShared
      ? path.join(stateRootDir(), "_shared")
      : await resolveStateDir(tenant, stateRootDir());
    const dir = path.join(baseDir, "assets");
    await fsp.mkdir(dir, { recursive: true });
    const fname = `avatar-${crypto.randomBytes(8).toString("hex")}.${ext}`;
    await fsp.writeFile(path.join(dir, fname), buf);
    await fsp.chmod(path.join(dir, fname), 0o644).catch(() => undefined);

    const legacyUrl = avatarUrl(isShared ? "_shared" : tenant, fname);
    await logOperation({
      module: "租户管理",
      operType: OperType.UPDATE,
      description: isShared ? `上传共享头像 ${fname}（所有租户）` : `上传租户 ${tenant} 头像 ${fname}`,
      request,
      costTime: Date.now() - t0,
    });
    return NextResponse.json({ url: dataUri, file: fname, legacyUrl });
  } catch (e) {
    return handleApiError(e, "头像上传失败");
  }
}

