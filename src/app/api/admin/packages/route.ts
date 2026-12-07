import { NextResponse } from "next/server";
import { handleApiError } from "@/lib/api";
import { requireApiPermission } from "@/lib/auth/api-auth";
import { getCurrentUser } from "@/lib/auth/current-user";
import { logOperation } from "@/lib/logger";
import { OperType } from "@/generated/prisma/client";
import {
  createPackage,
  deletePackage,
  deliverPackages,
  exportPackages,
  fillPendingPackages,
  importPackages,
  listPackages,
  updatePackage,
} from "@/lib/tenant/packages";

/**
 * 标准插件/技能包清单（平台统一管控，2026-12-01；2026-12-03 二期：导出导入）
 * GET  → { items, totalTenants }  清单 + 覆盖率；?export=1 下载 packages.json
 * POST { action:
 *   "create",   kind, spec, displayName?, version?, note? }
 *   "update",   id, enabled? | displayName? | version? | note? }
 *   "delete",   id }
 *   "deliver",  ids: number[], targets: "all" | string[] }  → 运行中立即装 / 休眠记 pending
 *   "fill",     tenant }  → 手动触发某租户补装（运维兜底）
 *   "import",   items: [...] }  → 逐条建（查重跳过），不触发下发
 * }
 */
export async function GET(request: Request) {
  try {
    await requireApiPermission("tenant:ext:list");
    if (new URL(request.url).searchParams.get("export") === "1") {
      const data = await exportPackages();
      return new NextResponse(JSON.stringify(data, null, 2), {
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": 'attachment; filename="packages.json"',
        },
      });
    }
    const d = await listPackages();
    return NextResponse.json(d);
  } catch (e) {
    return handleApiError(e, "标准清单读取失败");
  }
}

export async function POST(request: Request) {
  const t0 = Date.now();
  try {
    await requireApiPermission("tenant:ext:manage");
    const body = (await request.json().catch(() => ({}))) as {
      action?: string;
      id?: number;
      ids?: number[];
      kind?: string;
      spec?: string;
      displayName?: string;
      version?: string;
      note?: string;
      enabled?: boolean;
      targets?: "all" | string[];
      tenant?: string;
      items?: unknown;
      force?: boolean;
    };
    const action = String(body.action || "");
    const user = await getCurrentUser().catch(() => null);

    let result: Record<string, unknown>;
    let desc = "";
    if (action === "create") {
      const row = await createPackage({
        kind: body.kind,
        spec: body.spec,
        displayName: body.displayName,
        version: body.version,
        note: body.note,
        createdBy: user?.username ?? null,
      });
      result = { item: row };
      desc = `标准清单新增 ${row.kind}: ${row.spec}（来源 ${row.sourceType}）`;
    } else if (action === "update") {
      const id = Number(body.id);
      if (!Number.isInteger(id)) throw new Error("缺少 id");
      const row = await updatePackage(id, {
        enabled: body.enabled,
        displayName: body.displayName,
        version: body.version,
        note: body.note,
      });
      result = { item: row };
      desc = `标准清单更新 ${row.spec}${body.enabled !== undefined ? `（${body.enabled ? "启用" : "停用"}）` : ""}`;
    } else if (action === "delete") {
      const id = Number(body.id);
      if (!Number.isInteger(id)) throw new Error("缺少 id");
      await deletePackage(id);
      result = { ok: true };
      desc = `标准清单删除条目 #${id}`;
    } else if (action === "deliver") {
      const d = await deliverPackages(Array.isArray(body.ids) ? body.ids : [], body.targets === "all" ? "all" : Array.isArray(body.targets) ? body.targets : [], { force: !!body.force });
      const st = d.results.reduce<Record<string, number>>((m, r) => ((m[r.status] = (m[r.status] || 0) + 1), m), {});
      result = { ...d, summary: st };
      desc = `标准清单下发 ${(body.ids || []).length} 项 → ${d.tenants} 个租户（${body.force ? "强制重装" : "装 " + (st.installed || 0)} / 待办 ${st.pending || 0} / 跳过 ${st.skipped || 0} / 失败 ${st.failed || 0}）`;
    } else if (action === "fill") {
      const tenant = String(body.tenant || "").trim();
      if (!tenant) throw new Error("缺少 tenant");
      result = await fillPendingPackages(tenant);
      desc = `标准清单补装 ${tenant}`;
    } else if (action === "import") {
      const d = await importPackages({ items: body.items }, user?.username ?? null);
      result = d;
      desc = `标准清单导入（新增 ${d.created} / 查重跳过 ${d.skipped} / 失败 ${d.failed.length}）`;
    } else {
      throw new Error("未知 action " + action);
    }

    if (desc) {
      await logOperation({
        module: "租户管理",
        operType: action === "delete" ? OperType.DELETE : action === "create" ? OperType.CREATE : OperType.UPDATE,
        description: desc,
        request,
        costTime: Date.now() - t0,
      });
    }
    return NextResponse.json(result);
  } catch (e) {
    return handleApiError(e, "标准清单操作失败");
  }
}
