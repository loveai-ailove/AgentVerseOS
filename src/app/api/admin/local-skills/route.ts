import { NextResponse } from "next/server";
import { handleApiError } from "@/lib/api";
import { requireApiPermission } from "@/lib/auth/api-auth";
import { logOperation } from "@/lib/logger";
import { OperType } from "@/generated/prisma/client";
import {
  importSkillPackage,
  listLocalSkills,
  removeLocalSkill,
  localSkillsDir,
  SKILL_MAX_BYTES,
} from "@/lib/tenant/local-skills";

/**
 * 自研技能（local skills）导入/删除（2026-12-04）
 *
 * GET  → { items, dir }                 列出 <stateRoot>/local-skills 下的技能
 * POST multipart { file }               上传 zip/tar.gz 技能包（含 SKILL.md），
 *                                        落盘 <local-skills>/<slug>；同名 = 覆盖更新。
 *                                        返回 { slug, name, version, files, bytes, containerPath }
 * POST { action: "remove", slug }       删除本地技能目录（不删清单条目，由调用方处理）
 *
 * 导入后到「标准清单」新增 path 条目（spec=/opt/local-skills/<slug>）并下发（强制）即对租户生效。
 */
export async function GET() {
  try {
    await requireApiPermission("tenant:agent:manage");
    const items = await listLocalSkills();
    return NextResponse.json({ items, dir: localSkillsDir() });
  } catch (e) {
    return handleApiError(e, "自研技能列表读取失败");
  }
}

export async function POST(request: Request) {
  const t0 = Date.now();
  try {
    await requireApiPermission("tenant:agent:manage");

    const ctype = request.headers.get("content-type") || "";
    if (ctype.includes("multipart/form-data")) {
      const form = await request.formData();
      const file = form.get("file");
      if (!(file instanceof File)) throw new Error("缺少文件（multipart 字段 file）");
      if (file.size > SKILL_MAX_BYTES) throw new Error(`压缩包超过 100MB 限制（当前 ${(file.size / 1048576).toFixed(1)}MB）`);
      const buf = Buffer.from(await file.arrayBuffer());
      const res = await importSkillPackage(buf, file.name);
      await logOperation({
        module: "自研技能",
        operType: OperType.CREATE,
        description: `导入自研技能 ${res.slug}（${res.name} v${res.version || "?"}，${res.files} 文件 → ${res.targetDir}）`,
        request,
        costTime: Date.now() - t0,
      });
      return NextResponse.json({ ...res, containerPath: `/opt/local-skills/${res.slug}` });
    }

    const body = (await request.json().catch(() => ({}))) as { action?: string; slug?: string };
    if (body.action === "remove") {
      if (!body.slug) throw new Error("缺少 slug");
      await removeLocalSkill(body.slug);
      await logOperation({
        module: "自研技能",
        operType: OperType.DELETE,
        description: `删除自研技能 ${body.slug}`,
        request,
        costTime: Date.now() - t0,
      });
      return NextResponse.json({ ok: true, slug: body.slug });
    }
    throw new Error("不支持的请求（multipart 上传或 { action: remove, slug }）");
  } catch (e) {
    return handleApiError(e, "自研技能操作失败");
  }
}
