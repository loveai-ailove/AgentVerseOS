import { NextResponse } from "next/server";
import { handleApiError } from "@/lib/api";
import { requireApiPermission } from "@/lib/auth/api-auth";
import { logOperation } from "@/lib/logger";
import { OperType } from "@/generated/prisma/client";
import { rollbackTenant } from "@/lib/tenant/agent-template";

/**
 * 租户回滚（2026-11-30 一期）：恢复最近一次写入前的现场
 * POST { tenantId } → openclaw.json + 人设文件各自恢复最新 .pre-edit-* 备份，
 * 容器运行中则 restart + healthz 探活。
 */
export async function POST(request: Request) {
  const t0 = Date.now();
  try {
    await requireApiPermission("tenant:agentconfig:rollback");
    const body = (await request.json().catch(() => ({}))) as { tenantId?: string };
    const tenantId = String(body.tenantId ?? "").trim();
    if (!tenantId) throw new Error("缺少 tenantId");

    const result = await rollbackTenant(tenantId);
    await logOperation({
      module: "租户管理",
      operType: OperType.UPDATE,
      description: `租户 ${tenantId} 配置回滚（${result.restored.join(", ")}，${result.status}）`,
      request,
      costTime: Date.now() - t0,
    });
    return NextResponse.json(result);
  } catch (e) {
    return handleApiError(e, "回滚失败");
  }
}
