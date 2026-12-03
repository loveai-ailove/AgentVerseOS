import { NextResponse } from "next/server";
import { handleApiError } from "@/lib/api";
import { requireApiPermission } from "@/lib/auth/api-auth";
import { logOperation } from "@/lib/logger";
import { OperType } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import type { ConfigRestartMode } from "@/lib/tenant/ops";
import { getCurrentTemplate, getTemplateByName, getTemplateByVersion, syncTemplateBulk } from "@/lib/tenant/agent-template";

function parseRestart(v: unknown): ConfigRestartMode {
  if (v === "always") return "always";
  if (v === "if-running") return "if-running";
  return "never";
}

/**
 * 模板同步下发（2026-11-30 一期；2026-12-03 二期：可选模板/版本）
 *
 * POST { tenantIds?: string[], restart?: "never" | "if-running" | "always",
 *        templateName?: string, version?: number }
 *   - templateName/version 省略 = 活跃模板最新版；指定 version 可下发历史版本（如切回 v6）
 *   - tenantIds 省略/空 = 全部租户（串行）
 *   - 每租户：快照(.pre-edit-*) → 管控字段整体替换（per-tenant 字段不动）→ 人设覆盖
 *     → 容器运行中则 restart + healthz 探活 → 状态写 oc_tenant_sync（含 templateName）
 *   → { applied, failed }
 */
export async function POST(request: Request) {
  const t0 = Date.now();
  try {
    await requireApiPermission("tenant:agentconfig:sync");
    const body = (await request.json().catch(() => ({}))) as {
      tenantIds?: string[];
      restart?: string;
      templateName?: string;
      version?: number;
    };
    const name = typeof body.templateName === "string" && body.templateName.trim() ? body.templateName.trim() : undefined;
    const version = Number(body.version) > 0 ? Number(body.version) : undefined;
    const template = version
      ? await getTemplateByVersion(version, name)
      : name
        ? await getTemplateByName(name)
        : await getCurrentTemplate();
    if (!template) throw new Error(version ? `模板 ${name ?? ""} v${version} 不存在` : "模板尚未建立，请先在「智能体配置」页保存模板");

    const ids = (body.tenantIds || []).map((s) => String(s).trim()).filter(Boolean);
    const targets = ids.length
      ? ids
      : (await prisma.tenant.findMany({ select: { id: true }, orderBy: { createdAt: "asc" } })).map((t) => t.id);

    const bulk = await syncTemplateBulk(targets, template.files, template.version, parseRestart(body.restart), template.name);
    await logOperation({
      module: "租户管理",
      operType: OperType.UPDATE,
      description: `模板 ${template.name} v${template.version} 同步下发（${bulk.applied.length} 成功 / ${bulk.failed.length} 失败，${targets.length} 个租户）`,
      request,
      costTime: Date.now() - t0,
    });
    return NextResponse.json(bulk);
  } catch (e) {
    return handleApiError(e, "同步模板失败");
  }
}
