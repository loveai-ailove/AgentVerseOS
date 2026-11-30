import { NextResponse } from "next/server";
import { handleApiError } from "@/lib/api";
import { requireApiPermission } from "@/lib/auth/api-auth";
import { logOperation } from "@/lib/logger";
import { OperType } from "@/generated/prisma/client";
import type { ConfigRestartMode } from "@/lib/tenant/ops";
import { prisma } from "@/lib/prisma";
import {
  allTenantIds,
  applyUnifiedPolicyBulk,
  getUnifiedPolicy,
  normalizeUnifiedPolicy,
  readTenantPolicySnapshot,
  saveUnifiedPolicy,
  type UnifiedPolicy,
} from "@/lib/tenant/agent-config";

function parseRestart(v: unknown): ConfigRestartMode {
  if (v === "always") return "always";
  if (v === "if-running") return "if-running";
  return "never";
}

/**
 * 统一策略（2026-11-27：管理端"所有租户"保存的唯一真相源 + 一致性比对）
 *
 * GET  → { policy, hash, updatedAt, tenants: [{ id, label, status, synced, syncedAt }] }
 *        synced = 该租户上次下发的 hash 与当前全局 hash 一致
 *
 * POST { policy: UnifiedPolicy, tenantIds?: string[], restart?, seedFrom?: string }
 *   - 策略写入 DB（唯一真相源）
 *   - seedFrom：策略尚不存在时，从该租户当前配置提取基线，再叠加本次提交的字段
 *   - tenantIds 省略/空 = 全部租户
 *   - 串行下发各容器（一次配置写入 + 一次重启），并记录各租户同步 hash
 *   → { policy, hash, updatedAt, applied, failed }
 */
export async function GET() {
  try {
    await requireApiPermission("tenant:policy:list");
    const [row, tenants, syncRows] = await Promise.all([
      getUnifiedPolicy(),
      prisma.tenant.findMany({ select: { id: true, label: true, status: true } }),
      prisma.ocTenantPolicySync.findMany({ select: { tenantId: true, hash: true, appliedAt: true } }),
    ]);
    const syncMap = new Map(syncRows.map((r) => [r.tenantId, r] as const));
    const hash = row?.hash ?? null;
    return NextResponse.json({
      policy: row?.policy ?? null,
      hash,
      updatedAt: row?.updatedAt ?? null,
      tenants: tenants.map((t) => {
        const s = syncMap.get(t.id);
        return {
          id: t.id,
          label: t.label,
          status: t.status,
          synced: !!s && hash !== null && s.hash === hash,
          syncedAt: s ? s.appliedAt.toISOString() : null,
        };
      }),
    });
  } catch (e) {
    return handleApiError(e, "加载统一策略失败");
  }
}

export async function POST(request: Request) {
  const t0 = Date.now();
  try {
    await requireApiPermission("tenant:policy:manage");
    const body = (await request.json().catch(() => ({}))) as {
      policy?: unknown;
      tenantIds?: string[];
      restart?: ConfigRestartMode;
      seedFrom?: string;
    };
    if (!body.policy || typeof body.policy !== "object") throw new Error("缺少 policy");
    const restart = parseRestart(body.restart);
    const submitted = normalizeUnifiedPolicy(body.policy);

    // 统一策略首次建立：从 seedFrom 租户取基线（工具策略/联网/插件/技能），
    // 再叠加本次提交的字段（提交方只改自己那一段）
    let policy = submitted;
    const existing = await getUnifiedPolicy();
    if (!existing && body.seedFrom) {
      const base = await readTenantPolicySnapshot(String(body.seedFrom).trim());
      const s = submitted;
      policy = {
        toolPolicy:
          s.toolPolicy.profile !== null || s.toolPolicy.allow.length || s.toolPolicy.alsoAllow.length || s.toolPolicy.deny.length
            ? s.toolPolicy
            : base.toolPolicy,
        webSearchEnabled: s.webSearchEnabled !== null || s.webFetchEnabled !== null ? s.webSearchEnabled : base.webSearchEnabled,
        webFetchEnabled: s.webSearchEnabled !== null || s.webFetchEnabled !== null ? s.webFetchEnabled : base.webFetchEnabled,
        plugins: Object.keys(s.plugins).length ? s.plugins : base.plugins,
        skills: Object.keys(s.skills).length ? s.skills : base.skills,
        mcp: Object.keys(s.mcp).length ? s.mcp : base.mcp,
      };
    }

    const row = await saveUnifiedPolicy(policy);
    const ids = (body.tenantIds || []).map((s) => String(s).trim()).filter(Boolean);
    const targets = ids.length ? ids : await allTenantIds();
    const bulk = await applyUnifiedPolicyBulk(targets, policy, row.hash, restart);
    await logOperation({
      module: "租户管理",
      operType: OperType.UPDATE,
      description: `统一策略保存并下发（${bulk.applied.length} 成功 / ${bulk.failed.length} 失败，restart=${restart}）`,
      request,
      costTime: Date.now() - t0,
    });
    return NextResponse.json({ ...row, applied: bulk.applied, failed: bulk.failed });
  } catch (e) {
    return handleApiError(e, "保存统一策略失败");
  }
}
