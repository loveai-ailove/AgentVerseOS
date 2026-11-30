import { prisma } from "@/lib/prisma";
import { resolveStateDir, stateRootDir } from "@/lib/tenant/docker";
import fsp from "node:fs/promises";
import path from "node:path";

/**
 * 头像文件服务（GET /api/admin/tenants/avatars/<tenant|_shared>/<file>）
 * 无登录态（随机 16hex 文件名即凭证）；严格校验租户存在 + 文件名格式 + 路径不逃逸。
 */
export async function GET(
  _request: Request,
  ctx: { params: Promise<{ tenant: string; file: string }> },
) {
  try {
    const { tenant, file } = await ctx.params;
    if (!/^avatar-[a-f0-9]{16}\.(png|jpe?g|webp|gif)$/.test(file)) {
      return new Response("not found", { status: 404 });
    }
    let baseDir: string;
    if (tenant === "_shared") {
      // 共享头像（所有租户）：不校验租户，直接取 stateRoot/_shared
      baseDir = path.join(stateRootDir(), "_shared");
    } else {
      const tenantRow = await prisma.tenant.findUnique({ where: { id: tenant } });
      if (!tenantRow) return new Response("not found", { status: 404 });
      baseDir = await resolveStateDir(tenant, stateRootDir());
    }
    const p = path.join(baseDir, "assets", file);
    if (!p.startsWith(baseDir + path.sep)) return new Response("not found", { status: 404 });
    const buf = await fsp.readFile(p).catch(() => null);
    if (!buf) return new Response("not found", { status: 404 });
    const type = file.endsWith(".png")
      ? "image/png"
      : file.endsWith(".jpg")
        ? "image/jpeg"
        : file.endsWith(".webp")
          ? "image/webp"
          : "image/gif";
    return new Response(new Uint8Array(buf), {
      headers: {
        "content-type": type,
        "cache-control": "public, max-age=86400",
      },
    });
  } catch {
    return new Response("not found", { status: 404 });
  }
}
