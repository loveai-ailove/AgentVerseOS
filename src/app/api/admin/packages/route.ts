import { NextResponse } from "next/server";
import { handleApiError } from "@/lib/api";
import { requireApiPermission } from "@/lib/auth/api-auth";
import { getCurrentUser } from "@/lib/auth/current-user";
import { logOperation } from "@/lib/logger";
import { OperType } from "@/generated/prisma/client";
import { depsOverview } from "@/lib/tenant/skill-deps";
import {
  createPackage,
  deletePackage,
  deliverPackages,
  exportPackages,
  fillPendingPackages,
  importPackages,
  listPackages,
  uninstallPackages,
  updatePackage,
} from "@/lib/tenant/packages";

/**
 * 标准插件/技能包清单（平台统一管控，2026-12-01；2026-12-03 二期：导出导入）
 * GET  → { items, totalTenants }  清单 + 覆盖率；?export=1 下载 packages.json
 * POST { action:
 *   "create",   kind, spec, displayName?, version?, deps?, note? }   deps=技能依赖声明（requirements.txt 写法）
 *   "update",   id, enabled? | displayName? | version? | deps? | note? }
 *   "delete",   id, keepInstalled? }  → 技能默认同时从全部租户卸载；keepInstalled=true 仅移除清单；插件只移除清单
 *   "deliver",  ids: number[], targets: "all" | string[] }  → 运行中立即装 / 休眠记 pending
 *   "fill",     tenant }  → 手动触发某租户补装（运维兜底）
 *   "uninstall", ids?: number[], names?: string[], targets: "all" | string[] }  → 批量卸载技能（容器停止也可执行）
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
      deps?: string;
      note?: string;
      enabled?: boolean;
      targets?: "all" | string[];
      tenant?: string;
      items?: unknown;
      force?: boolean;
      names?: string[];
      keepInstalled?: boolean;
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
        deps: body.deps,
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
        deps: body.deps,
        note: body.note,
      });
      result = { item: row };
      // 改了指定版本不会自动下发：需要再点「下发」，各租户才会更新到该版本
      desc =
        `标准清单更新 ${row.spec}` +
        `${body.enabled !== undefined ? `（${body.enabled ? "启用" : "停用"}）` : ""}` +
        `${body.version !== undefined ? `（指定版本 → ${row.version || "不指定"}）` : ""}` +
        `${body.deps !== undefined ? "（依赖声明）" : ""}`;
    } else if (action === "delete") {
      const id = Number(body.id);
      if (!Number.isInteger(id)) throw new Error("缺少 id");
      const d = await deletePackage(id, { keepInstalled: body.keepInstalled === true });
      const st = d.uninstall.reduce<Record<string, number>>((m, r) => ((m[r.status] = (m[r.status] || 0) + 1), m), {});
      // 返回结构与 "uninstall" 一致（summary + results），前端复用卸载结果面板
      result = { ok: true, summary: st, results: d.uninstall, warning: d.warning };
      // 卸载范围是全部租户，结果条数即租户数
      desc =
        `标准清单删除条目 #${id}` +
        (d.uninstall.length
          ? `，同时从 ${d.uninstall.length} 个租户卸载技能（删除 ${st.uninstalled || 0} / 失败 ${st.failed || 0}）`
          : body.keepInstalled === true
            ? "（仅移除清单，租户里已装的技能保留）"
            : d.warning
              ? `（${d.warning}）`
              : "");
    } else if (action === "deliver") {
      const d = await deliverPackages(Array.isArray(body.ids) ? body.ids : [], body.targets === "all" ? "all" : Array.isArray(body.targets) ? body.targets : [], { force: !!body.force });
      const st = d.results.reduce<Record<string, number>>((m, r) => ((m[r.status] = (m[r.status] || 0) + 1), m), {});
      // 下发的技能里有依赖声明尚未生成的：只提示，不自动生成
      const delivered = new Set(d.results.map((r) => r.spec));
      const depsNotices = (await depsOverview()).skills
        .filter((s) => s.state !== "ok" && delivered.has(s.spec))
        .map((s) => `${s.name}：${s.state === "unbuilt" ? "还没有生成过依赖" : "依赖声明在上次生成后有变化"}${s.missing.length ? `，缺少 ${s.missing.join("、")}` : ""}，请到「技能依赖」生成新版本`);
      result = { ...d, summary: st, depsNotices };
      desc = `${depsNotices.length ? `（提示：${depsNotices.join("；")}）` : ""}标准清单下发 ${(body.ids || []).length} 项 → ${d.tenants} 个租户（${body.force ? "强制重装" : "装 " + (st.installed || 0)} / 待办 ${st.pending || 0} / 跳过 ${st.skipped || 0} / 失败 ${st.failed || 0}）`;
    } else if (action === "fill") {
      const tenant = String(body.tenant || "").trim();
      if (!tenant) throw new Error("缺少 tenant");
      result = await fillPendingPackages(tenant);
      desc = `标准清单补装 ${tenant}`;
    } else if (action === "uninstall") {
      const d = await uninstallPackages({
        packageIds: Array.isArray(body.ids) ? body.ids : [],
        names: Array.isArray(body.names) ? body.names : [],
        targets: body.targets === "all" ? "all" : Array.isArray(body.targets) ? body.targets : [],
      });
      const st = d.results.reduce<Record<string, number>>((m, r) => ((m[r.status] = (m[r.status] || 0) + 1), m), {});
      result = { ...d, summary: st };
      desc = `标准清单卸载技能 → ${d.tenants} 个租户（删除 ${st.uninstalled || 0} / 本来未装 ${st.absent || 0} / 失败 ${st.failed || 0}）：${[
        ...new Set(d.results.map((r) => r.name)),
      ].join("、")}`;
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
        operType: action === "delete" || action === "uninstall" ? OperType.DELETE : action === "create" ? OperType.CREATE : OperType.UPDATE,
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
