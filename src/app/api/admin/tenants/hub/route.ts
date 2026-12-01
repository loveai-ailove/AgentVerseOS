import { NextResponse } from "next/server";
import { handleApiError } from "@/lib/api";
import { requireApiPermission } from "@/lib/auth/api-auth";
import { logOperation } from "@/lib/logger";
import { OperType } from "@/generated/prisma/client";
import { detectSource, hubSearch, installPlugin, installSkill, needsForce, uninstallPlugin, uninstallSkill } from "@/lib/tenant/clawhub";
import { TEMPLATE_TENANT_ID, pickRunningTenantId } from "@/lib/tenant/agent-template";

/** 搜索只需要有一个在线容器：「所有租户」模式（__all__）映射到第一个运行中租户 */
async function resolveSearchTenant(tenant: string): Promise<string> {
  if (tenant && tenant !== TEMPLATE_TENANT_ID) return tenant;
  const who = await pickRunningTenantId();
  if (!who) throw new Error("CONTAINER_NOT_RUNNING");
  return who;
}

/**
 * 插件/技能广场（ClawHub）
 * GET  ?tenant=&kind=plugins|skills&q=&limit= → { items }  搜索（容器需在线）
 * POST { tenant, action:
 *   "search",      kind, q, limit }
 *   "install",     kind, spec }
 *   "uninstall",   kind, id }
 * }
 */
export async function GET(request: Request) {
  try {
    await requireApiPermission("tenant:ext:list");
    const params = new URL(request.url).searchParams;
    const tenant = await resolveSearchTenant(String(params.get("tenant") || "").trim());
    const kind = String(params.get("kind") || "plugins").trim() === "skills" ? "skills" : "plugins";
    try {
      const d = await hubSearch(tenant, kind === "skills" ? "skill" : "plugin", params.get("q") || "", Number(params.get("limit") || 20));
      return NextResponse.json(d);
    } catch (e) {
      if ((e as Error).message === "CONTAINER_NOT_RUNNING") {
        return NextResponse.json({ items: [], running: false });
      }
      throw e;
    }
  } catch (e) {
    return handleApiError(e, "广场搜索失败");
  }
}

export async function POST(request: Request) {
  const t0 = Date.now();
  try {
    await requireApiPermission("tenant:ext:manage");
    const body = (await request.json().catch(() => ({}))) as {
      tenant?: string;
      action?: string;
      kind?: "plugins" | "skills";
      q?: string;
      limit?: number;
      spec?: string;
      id?: string;
    };
    const tenant = String(body.tenant || "").trim();
    const action = String(body.action || "");
    const kind = body.kind === "skills" ? "skills" : "plugins";
    if (!tenant) throw new Error("缺少 tenant");

    let result: Record<string, unknown>;
    let desc = "";
    if (action === "search") {
      // 搜索容错：__all__ 映射到在线租户（安装/卸载仍需具体租户）
      const who = await resolveSearchTenant(tenant);
      result = await hubSearch(who, kind === "skills" ? "skill" : "plugin", String(body.q || ""), Number(body.limit || 20));
      desc = `广场搜索 ${kind}: ${String(body.q || "(热门)")}`;
    } else if (action === "install") {
      const spec = String(body.spec || "").trim();
      if (!spec) throw new Error("缺少 spec");
      // 非 ClawHub 源（npm:/git:/本地路径/marketplace）需 --force 确认非交互安装
      const pk = kind === "skills" ? "skill" : "plugin";
      const source = detectSource(pk, spec);
      const force = needsForce(source);
      result =
        pk === "skill" ? await installSkill(tenant, spec, { force }) : await installPlugin(tenant, spec, { force });
      desc = `安装${kind === "skills" ? "技能" : "插件"} ${tenant}: ${spec}（来自 ${source}）`;
    } else if (action === "uninstall") {
      const id = String(body.id || "").trim();
      if (!id) throw new Error("缺少 id");
      result =
        kind === "skills" ? await uninstallSkill(tenant, id) : await uninstallPlugin(tenant, id);
      desc = `卸载${kind === "skills" ? "技能" : "插件"} ${tenant}: ${id}`;
    } else {
      throw new Error("未知 action " + action);
    }

    if (desc) {
      await logOperation({
        module: "租户管理",
        operType: OperType.UPDATE,
        description: desc,
        request,
        costTime: Date.now() - t0,
      });
    }
    return NextResponse.json(result);
  } catch (e) {
    return handleApiError(e, "广场操作失败");
  }
}
