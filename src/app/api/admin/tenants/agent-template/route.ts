import { NextResponse } from "next/server";
import { handleApiError } from "@/lib/api";
import { requireApiPermission } from "@/lib/auth/api-auth";
import { getCurrentUser } from "@/lib/auth/current-user";
import { logOperation } from "@/lib/logger";
import { OperType } from "@/generated/prisma/client";
import {
  activeTemplateName,
  createTemplate,
  deleteTemplate,
  exportTemplate,
  getCurrentTemplate,
  getTemplateByName,
  getTemplateByVersion,
  importTemplate,
  listTemplateNames,
  listTemplates,
  saveTemplate,
  setActiveTemplate,
  type TemplateFiles,
} from "@/lib/tenant/agent-template";

/**
 * 智能体配置模板（2026-11-30 一期：厂家统一管控的唯一事实来源；2026-12-03 二期：多模板）
 *
 * GET  → { template, history, names, active }
 *   ?name=X 指定模板（缺省活跃）；?version=N 查看历史版本；?export=1 下载模板 JSON
 * POST { action?: "save" | "create" | "set-active" | "import" | "delete", ... }
 *   save       { files, note?, name? }            校验通过才落库，版本在该 name 内自增
 *   create     { name, fromName?, fromVersion? }  新建模板（复制源 files 作 v1）
 *   set-active { name }                           切换活跃指针（不自动同步租户）
 *   import     { json, name? }                    导入模板 JSON（同名追加新版本/异名建 v1）
 *   delete     { name }                           删除模板全部版本（活跃模板不可删）
 */
export async function GET(request: Request) {
  try {
    await requireApiPermission("tenant:agentconfig:list");
    const url = new URL(request.url);
    const name = url.searchParams.get("name") || undefined;
    const v = url.searchParams.get("version");

    if (url.searchParams.get("export") === "1") {
      const data = await exportTemplate(name);
      const fname = encodeURIComponent(`template-${data.name}-v${data.version}.json`);
      return new NextResponse(JSON.stringify(data, null, 2), {
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": `attachment; filename="${fname}"`,
        },
      });
    }

    const template = v
      ? await getTemplateByVersion(Number(v), name)
      : name
        ? await getTemplateByName(name)
        : await getCurrentTemplate();
    const history = await listTemplates(name);
    const names = await listTemplateNames();
    const active = await activeTemplateName();
    return NextResponse.json({ template, history, names, active });
  } catch (e) {
    return handleApiError(e, "加载智能体配置模板失败");
  }
}

export async function POST(request: Request) {
  const t0 = Date.now();
  try {
    await requireApiPermission("tenant:agentconfig:manage");
    const user = await getCurrentUser();
    const createdBy = user?.username ?? "unknown";
    const body = (await request.json().catch(() => ({}))) as {
      action?: string;
      files?: unknown;
      note?: unknown;
      name?: string;
      fromName?: string;
      fromVersion?: number;
      json?: unknown;
    };
    const action = String(body.action || "save");
    const note = typeof body.note === "string" && body.note.trim() ? body.note.trim().slice(0, 200) : null;

    let result: Record<string, unknown>;
    let desc: string;
    let operType: OperType = OperType.UPDATE;
    if (action === "save") {
      if (!body.files || typeof body.files !== "object") throw new Error("缺少 files（模板内容）");
      // saveTemplate 内部先 validateTemplateFiles：错误带 path 级信息，校验不过不落库
      const row = await saveTemplate(body.files as TemplateFiles, note, createdBy, body.name);
      result = { template: row };
      desc = `智能体配置模板 ${row.name} v${row.version} 保存（hash=${row.filesHash.slice(0, 8)}，note=${note ?? "-"}）`;
    } else if (action === "create") {
      const row = await createTemplate(String(body.name || ""), createdBy, body.fromName, body.fromVersion ? Number(body.fromVersion) : undefined);
      result = { template: row };
      operType = OperType.CREATE;
      desc = `新建智能体配置模板 ${row.name}（复制为 v${row.version}）`;
    } else if (action === "set-active") {
      const active = await setActiveTemplate(String(body.name || ""));
      result = { active };
      desc = `切换活跃智能体配置模板为 ${active}（需显式同步租户生效）`;
    } else if (action === "import") {
      const row = await importTemplate(body.json ?? body.files, createdBy, body.name);
      result = { template: row };
      operType = OperType.CREATE;
      desc = `导入智能体配置模板 ${row.name} v${row.version}`;
    } else if (action === "delete") {
      const name = String(body.name || "");
      await deleteTemplate(name);
      result = { ok: true };
      operType = OperType.DELETE;
      desc = `删除智能体配置模板 ${name}（全部版本）`;
    } else {
      throw new Error("未知 action " + action);
    }

    await logOperation({
      module: "租户管理",
      operType,
      description: desc,
      request,
      costTime: Date.now() - t0,
    });
    return NextResponse.json(result);
  } catch (e) {
    return handleApiError(e, "智能体配置模板操作失败");
  }
}
