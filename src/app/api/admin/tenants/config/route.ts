import { NextResponse } from "next/server";
import { handleApiError } from "@/lib/api";
import { requireApiPermission } from "@/lib/auth/api-auth";
import { getCurrentUser } from "@/lib/auth/current-user";
import { logOperation } from "@/lib/logger";
import { OperType } from "@/generated/prisma/client";
import { tenantConfigGet, tenantConfigMergeSet } from "@/lib/tenant/ops";
import { bulkApply } from "@/lib/tenant/agent-config";
import { checkNoPlaintextModelKey } from "@/lib/tenant/catalog";
import {
  TEMPLATE_TENANT_ID,
  getTemplateConfig,
  saveTemplateConfig,
} from "@/lib/tenant/agent-template";

/**
 * 容器内配置（租户 openclaw.json）
 * GET  ?tenant= → { path, config }
 *      ?tenant=__all__ → 读模板管控字段集（「所有租户」= 模板修改模式）
 * POST { tenant:"__all__", config } → 整体替换模板 openclaw 树（仅管控字段，校验后新版本）
 * POST { tenant, config, restart } → 覆盖写入（留 .pre-edit 备份）+ 可选重启
 * POST { tenantIds:[...], config, restart } → 批量深合并补丁（只改传入的段，
 *      不动各租户 token 等个性化字段；null = 显式删除该段）→ { applied, failed }
 */
export async function GET(request: Request) {
  try {
    await requireApiPermission("tenant:config:list");
    const tenant = String(new URL(request.url).searchParams.get("tenant") || "").trim();
    if (!tenant) throw new Error("缺少 tenant 参数");
    if (tenant === TEMPLATE_TENANT_ID) {
      return NextResponse.json(await getTemplateConfig());
    }
    return NextResponse.json(await tenantConfigGet(tenant));
  } catch (e) {
    return handleApiError(e, "加载配置失败");
  }
}

export async function POST(request: Request) {
  const t0 = Date.now();
  try {
    await requireApiPermission("tenant:config:manage");
    const body = (await request.json().catch(() => ({}))) as {
      tenant?: string;
      tenantIds?: string[];
      config?: unknown;
      restart?: boolean;
      note?: string;
    };
    if (!body.config || typeof body.config !== "object") throw new Error("缺少 config");
    // 模型密钥只能以 env 引用形式落配置（明文由「模型配置」页维护，容器创建时注入）
    const keyErr = checkNoPlaintextModelKey(body.config);
    if (keyErr) throw new Error(keyErr);

    // 「所有租户」= 模板修改模式：整体替换模板 openclaw 树（仅管控字段）
    if (String(body.tenant || "").trim() === TEMPLATE_TENANT_ID) {
      const user = await getCurrentUser();
      const row = await saveTemplateConfig(
        body.config as Record<string, unknown>,
        typeof body.note === "string" && body.note.trim() ? body.note.trim().slice(0, 200) : null,
        user?.username ?? "unknown",
      );
      await logOperation({
        module: "租户管理", operType: OperType.UPDATE,
        description: `模板 v${row.version} 容器配置（管控字段集）保存`,
        request, costTime: Date.now() - t0,
      });
      return NextResponse.json({ status: "template", template: row });
    }

    // 批量深合并补丁（"所有租户"模式）
    if (Array.isArray(body.tenantIds) && body.tenantIds.length) {
      const ids = body.tenantIds.map((s) => String(s).trim()).filter(Boolean);
      const bulk = await bulkApply(ids, (tid) =>
        tenantConfigMergeSet(tid, body.config as Record<string, any>, body.restart === true),
      );
      await logOperation({
        module: "租户管理", operType: OperType.UPDATE,
        description: `批量合并容器配置（${bulk.applied.length} 成功 / ${bulk.failed.length} 失败）${body.restart ? "（含重启）" : ""}`,
        request, costTime: Date.now() - t0,
      });
      return NextResponse.json(bulk);
    }

    const tenant = String(body.tenant || "").trim();
    if (!tenant) throw new Error("缺少 tenant");
    const status = await tenantConfigMergeSet(tenant, body.config as Record<string, any>, body.restart === true, { replace: true });
    await logOperation({
      module: "租户管理", operType: OperType.UPDATE,
      description: `保存容器配置 ${tenant}${body.restart ? "（含重启）" : ""}`,
      request, costTime: Date.now() - t0,
    });
    return NextResponse.json({ status });
  } catch (e) {
    return handleApiError(e, "保存配置失败");
  }
}
