import { NextResponse } from "next/server";
import { handleApiError } from "@/lib/api";
import { requireApiPermission } from "@/lib/auth/api-auth";
import { logOperation } from "@/lib/logger";
import { OperType } from "@/generated/prisma/client";
import { tenantConfigGet, tenantConfigMergeSet } from "@/lib/tenant/ops";
import { bulkApply } from "@/lib/tenant/agent-config";

/**
 * 容器内配置（租户 openclaw.json）
 * GET  ?tenant=  → { path, config }
 * POST { tenant, config, restart } → 覆盖写入（留 .pre-edit 备份）+ 可选重启
 * POST { tenantIds:[...], config, restart } → 批量深合并补丁（只改传入的段，
 *      不动各租户 token 等个性化字段；null = 显式删除该段）→ { applied, failed }
 */
export async function GET(request: Request) {
  try {
    await requireApiPermission("tenant:config:list");
    const tenant = String(new URL(request.url).searchParams.get("tenant") || "").trim();
    if (!tenant) throw new Error("缺少 tenant 参数");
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
    };
    if (!body.config || typeof body.config !== "object") throw new Error("缺少 config");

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
