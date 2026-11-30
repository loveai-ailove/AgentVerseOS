import { NextResponse } from "next/server";
import { handleApiError } from "@/lib/api";
import { requireApiPermission } from "@/lib/auth/api-auth";
import { computeSyncStatus } from "@/lib/tenant/agent-template";

/**
 * 模板对账（统一策略重定位，2026-11-30 一期）
 *
 * GET → { template, tenants: [{ tenantId, label, status, reason,
 *        lastSyncedVersion, lastSyncedAt, checkedAt, diffCount, diffs }]
 * status：synced（内容一致）/ drifted（有差异）/ failed（上次同步失败或读不到配置）/ pending（模板未建立）
 * 内容 diff 为唯一真相（版本号仅展示）；结果回写 oc_tenant_sync。
 */
export async function GET() {
  try {
    await requireApiPermission("tenant:agentconfig:list");
    const data = await computeSyncStatus();
    return NextResponse.json(data);
  } catch (e) {
    return handleApiError(e, "配置对账失败");
  }
}
