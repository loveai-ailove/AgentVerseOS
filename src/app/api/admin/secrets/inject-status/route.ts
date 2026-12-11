import { NextResponse } from "next/server";
import { handleApiError } from "@/lib/api";
import { requireApiPermission } from "@/lib/auth/api-auth";
import { prisma } from "@/lib/prisma";
import { Status } from "@/generated/prisma/client";
import { tenantEnvDiff, tenantEnvList } from "@/lib/tenant/catalog";
import { containerState, resolveContainerName } from "@/lib/tenant/docker";

/**
 * 凭据注入状态（2026-12-11）：逐租户对比容器 env 与凭据库/模型目录期望值。
 * 凭据不进配置文件（文件里只有 ${NAME} 引用），配置同步的文件 diff 看不到注入状态，
 * 这里单独对账 docker inspect 的 env。只返回变量名和状态，绝不回传值（明文/掩码都不回）。
 * GET → { expected: string[], tenants: [{ tenantId, label, container, status, missing, stale }] }
 *   status: ok = 名值齐全；pending = 缺变量或值过期（需重建注入）；no-container = 未创建（下次供给自动带）
 */
export async function GET() {
  try {
    await requireApiPermission("tenant:agentconfig:list");
    const expected = (await tenantEnvList()).map(([k]) => k);
    const tenants = await prisma.tenant.findMany({
      where: { status: Status.ACTIVE },
      orderBy: { id: "asc" },
    });
    const rows: Array<{
      tenantId: string;
      label: string;
      container: "running" | "stopped" | "missing";
      status: "ok" | "pending" | "no-container";
      missing: string[];
      stale: string[];
    }> = [];
    for (const t of tenants) {
      const name = resolveContainerName(t);
      const container = await containerState(name);
      if (container === "missing") {
        rows.push({ tenantId: t.id, label: t.label, container, status: "no-container", missing: [], stale: [] });
        continue;
      }
      const d = await tenantEnvDiff(name);
      rows.push({
        tenantId: t.id,
        label: t.label,
        container,
        status: d.missing.length || d.stale.length ? "pending" : "ok",
        missing: d.missing,
        stale: d.stale,
      });
    }
    return NextResponse.json({ expected, tenants: rows });
  } catch (e) {
    return handleApiError(e, "加载凭据注入状态失败");
  }
}