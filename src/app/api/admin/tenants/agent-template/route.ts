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
  importTemplate,
  listTemplateNames,
  saveTemplate,
  setActiveTemplate,
  type TemplateFiles,
} from "@/lib/tenant/agent-template";

/**
 * 智能体配置模板（2026-11-30 一期：厂家统一管控的唯一事实来源；2026-12-03 多模板，同日简化：一模板一配置）
 *
 * GET  → { template, names, active }
 *   ?name=X 指定模板（缺省活跃）；?export=1 下载模板 JSON
 * POST { action?: "save" | "create" | "set-active" | "import" | "delete", ... }
 *   save       { files, note?, name? }   校验通过才落库，同名覆盖
 *   create     { name, fromName? }       新建模板（复制源模板 files；留旧配置就靠它）
 *   set-active { name }                  切换活跃指针（不自动同步租户）
 *   import     { json, name? }           导入模板 JSON（同名覆盖/异名新建）
 *   delete     { name }                  删除模板（活跃模板不可删）
 */
export async function GET(request: Request) {
  try {
    await requireApiPermission("tenant:agentconfig:list");
    const url = new URL(request.url);
    const name = url.searchParams.get("name") || undefined;

    if (url.searchParams.get("export") === "1") {
      const data = await exportTemplate(name);
      const fname = encodeURIComponent(`template-${data.name}.json`);
      return new NextResponse(JSON.stringify(data, null, 2), {
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": `attachment; filename="${fname}"`,
        },
      });
    }

    const template = name ? await getTemplateByName(name) : await getCurrentTemplate();
    const names = await listTemplateNames();
    const active = await activeTemplateName();
    return NextResponse.json({ template, names, active });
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
      desc = `智能体配置模板 ${row.name} 保存（hash=${row.filesHash.slice(0, 8)}，note=${note ?? "-"}）`;
    } else if (action === "create") {
      const row = await createTemplate(String(body.name || ""), createdBy, body.fromName);
      result = { template: row };
      operType = OperType.CREATE;
      desc = `新建智能体配置模板 ${row.name}（从源模板复制）`;
    } else if (action === "set-active") {
      const active = await setActiveTemplate(String(body.name || ""));
      result = { active };
      desc = `切换活跃智能体配置模板为 ${active}（需显式同步租户生效）`;
    } else if (action === "import") {
      const row = await importTemplate(body.json ?? body.files, createdBy, body.name);
      result = { template: row };
      operType = OperType.CREATE;
      desc = `导入智能体配置模板 ${row.name}（同名覆盖/异名新建）`;
    } else if (action === "delete") {
      const name = String(body.name || "");
      await deleteTemplate(name);
      result = { ok: true };
      operType = OperType.DELETE;
      desc = `删除智能体配置模板 ${name}`;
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
