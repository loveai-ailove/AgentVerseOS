import { NextResponse } from "next/server";
import { handleApiError } from "@/lib/api";
import { requireApiPermission } from "@/lib/auth/api-auth";
import { getCurrentUser } from "@/lib/auth/current-user";
import { logOperation } from "@/lib/logger";
import { OperType } from "@/generated/prisma/client";
import {
  getCurrentTemplate,
  getTemplateByVersion,
  listTemplates,
  saveTemplate,
  type TemplateFiles,
} from "@/lib/tenant/agent-template";

/**
 * 智能体配置模板（2026-11-30 一期：厂家统一管控的唯一事实来源）
 *
 * GET  → { template, history }（?version=N 查看历史版本内容）
 * POST { files: TemplateFiles, note? } → 校验（path 级错误）通过才落库，版本自增
 */
export async function GET(request: Request) {
  try {
    await requireApiPermission("tenant:agentconfig:list");
    const url = new URL(request.url);
    const v = url.searchParams.get("version");
    const template = v
      ? await getTemplateByVersion(Number(v))
      : await getCurrentTemplate();
    const history = await listTemplates();
    return NextResponse.json({ template, history });
  } catch (e) {
    return handleApiError(e, "加载智能体配置模板失败");
  }
}

export async function POST(request: Request) {
  const t0 = Date.now();
  try {
    await requireApiPermission("tenant:agentconfig:manage");
    const user = await getCurrentUser();
    const body = (await request.json().catch(() => ({}))) as {
      files?: unknown;
      note?: unknown;
    };
    if (!body.files || typeof body.files !== "object") throw new Error("缺少 files（模板内容）");
    const note = typeof body.note === "string" && body.note.trim() ? body.note.trim().slice(0, 200) : null;

    // saveTemplate 内部先 validateTemplateFiles：错误带 path 级信息，校验不过不落库
    const row = await saveTemplate(body.files as TemplateFiles, note, user?.username ?? "unknown");
    await logOperation({
      module: "租户管理",
      operType: OperType.UPDATE,
      description: `智能体配置模板 v${row.version} 保存（hash=${row.filesHash.slice(0, 8)}，note=${note ?? "-"}）`,
      request,
      costTime: Date.now() - t0,
    });
    return NextResponse.json({ template: row });
  } catch (e) {
    return handleApiError(e, "保存智能体配置模板失败");
  }
}
