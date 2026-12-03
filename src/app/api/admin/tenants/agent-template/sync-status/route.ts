import { NextResponse } from "next/server";
import { handleApiError } from "@/lib/api";
import { requireApiPermission } from "@/lib/auth/api-auth";
import { computeSyncStatus } from "@/lib/tenant/agent-template";

/**
 * 模板对账（统一策略重定位，2026-11-30 一期；2026-12-03 二期：可选模板/版本）
 *
 * GET ?templateName=X&version=N → { template, tenants: [{ tenantId, label, status, reason,
 *        lastSyncedTemplateName, lastSyncedVersion, lastSyncedAt, checkedAt, diffCount, diffs }]
 * 参数省略 = 活跃模板最新版；指定后按选中模板对账。
 * status：synced（内容一致）/ drifted（有差异）/ failed（上次同步失败或读不到配置）/ pending（模板未建立）
 * 内容 diff 为唯一真相（版本号仅展示）；结果回写 oc_tenant_sync。
 */
export async function GET(request: Request) {
  try {
    await requireApiPermission("tenant:agentconfig:list");
    const url = new URL(request.url);
    const name = url.searchParams.get("templateName") || undefined;
    const v = Number(url.searchParams.get("version"));
    const data = await computeSyncStatus(name, v > 0 ? v : undefined);
    return NextResponse.json(data);
  } catch (e) {
    return handleApiError(e, "配置对账失败");
  }
}
