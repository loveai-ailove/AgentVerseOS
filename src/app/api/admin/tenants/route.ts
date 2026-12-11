import { NextResponse } from "next/server";
import { handleApiError } from "@/lib/api";
import { requireApiPermission } from "@/lib/auth/api-auth";
import { logOperation } from "@/lib/logger";
import { OperType } from "@/generated/prisma/client";
import {
  containerStats,
  disableTenant,
  enableTenant,
  hostResources,
  listOrphanTenants,
  listTenants,
  purgeTenant,
  tenantAction,
  type TenantRow,
} from "@/lib/tenant/ops";
import { rotateTenantSecret, updateTenantLabel, updateTenantNetwork, setTenantSecret } from "@/lib/tenant/provision";

function maskSecret(s: string): string {
  if (!s) return "";
  if (s.length <= 8) return "****";
  return s.slice(0, 4) + "****" + s.slice(-4);
}

/**
 * 租户容器管理
 * GET  ?withStats=1 → 租户列表 + docker stats + 主机资源
 *      （默认不带 stats：秒开，前端异步补拉；stats 走 10s 轮询）
 *      每个租户附 secretMasked（x-oc-secret 掩码，完整值只在轮换时返回一次）
 *      同时返回 orphans：sys_tenant 有记录但无同名 sys_user 的残留租户
 * POST { tenantId, action: stop|start|restart }
 *      destroy 已废弃（2026-12-02 用户定案）：旧「只删容器保留 state」与彻底清理冲突，
 *        统一走 action=purge；action=destroy 现在会返回错误提示，不再执行任何删除。
 *      { tenantId, action: "disable" } → 停容器 + status=DISABLED（保留 state）
 *      { tenantId, action: "enable" } → status=ACTIVE + 重建 nginx 入口
 *      { tenantId, action: "purge", confirm } → 彻底清理（删容器/网络/state/同名登录账号/注册表），
 *        confirm 必须等于 tenantId（二次确认）
 *      { tenantId, action: "rotate-secret" } → 轮换 x-oc-secret（nginx 重载，返回新值一次）
 *      { tenantId, action: "set-secret", secret } → 手动修改密钥（仅 nginx reload，不重建容器）
 *      { tenantId, action: "rename", label } → 改显示名
 *      { tenantId, action: "update-network", gatewayPort?, containerIp?, containerName? }
 *        → 改端口/容器 IP/容器名（地址变→重建容器+网络+nginx；空字符串 = 恢复派生值）
 */
export async function GET(request: Request) {
  try {
    await requireApiPermission("tenant:ops:list");
    const params = new URL(request.url).searchParams;
    const withStats = params.get("withStats") === "1";
    const [tenants, resources, orphans] = await Promise.all([
      listTenants(),
      hostResources(200),
      listOrphanTenants(),
    ]);
    // 密钥掩码（列表展示用；完整值不落前端）
    const { prisma } = await import("@/lib/prisma");
    const secretRows = await prisma.tenant.findMany({
      select: { id: true, secret: true, containerName: true, containerIp: true },
    });
    const secrets = new Map(secretRows.map((r) => [r.id, r.secret] as const));
    const rows: Array<TenantRow & { secretMasked: string; nameCustom: boolean; ipCustom: boolean }> =
      tenants.map((t) => ({
        ...t,
        secretMasked: maskSecret(secrets.get(t.id) || ""),
        nameCustom: (secretRows.find((r) => r.id === t.id)?.containerName || "").trim().length > 0,
        ipCustom: (secretRows.find((r) => r.id === t.id)?.containerIp || "").trim().length > 0,
      }));
    if (withStats) {
      const stats = await containerStats();
      return NextResponse.json({ tenants: rows, stats, resources, orphans, time: Date.now() });
    }
    return NextResponse.json({ tenants: rows, stats: [], resources, orphans, time: Date.now() });
  } catch (e) {
    return handleApiError(e, "加载租户列表失败");
  }
}

export async function POST(request: Request) {
  const t0 = Date.now();
  try {
    await requireApiPermission("tenant:ops:manage");
    const body = (await request.json().catch(() => ({}))) as {
      tenantId?: string;
      action?: string;
      label?: string;
      secret?: string;
      confirm?: string;
      gatewayPort?: number | null;
      containerIp?: string | null;
      containerName?: string | null;
    };
    const tenantId = String(body.tenantId || "").trim();
    const action = body.action || "";
    if (!tenantId) throw new Error("缺少 tenantId");

    if (action === "enable") {
      const status = await enableTenant(tenantId);
      await logOperation({
        module: "租户管理",
        operType: OperType.UPDATE,
        description: `启用租户 ${tenantId}`,
        request,
        costTime: Date.now() - t0,
      });
      return NextResponse.json({ status });
    }

    if (action === "disable") {
      const r = await disableTenant(tenantId);
      await logOperation({
        module: "租户管理",
        operType: OperType.UPDATE,
        description: `禁用租户 ${tenantId}${r.stopped ? "（容器已停止）" : ""}`,
        request,
        costTime: Date.now() - t0,
      });
      return NextResponse.json(r);
    }

    if (action === "purge") {
      if (String(body.confirm || "").trim() !== tenantId) {
        throw new Error("彻底清理需要二次确认：confirm 必须等于租户 id");
      }
      const r = await purgeTenant(tenantId);
      await logOperation({
        module: "租户管理",
        operType: OperType.DELETE,
        description: `彻底清理租户 ${tenantId}：容器 ${r.container}、state ${r.stateRemoved ? "已删除" : "未删除"}、登录账号 ${r.userRemoved ? "已删除" : "无同名账号"}`,
        request,
        costTime: Date.now() - t0,
      });
      return NextResponse.json({ status: "purged", ...r });
    }

    if (action === "rotate-secret") {
      const secret = await rotateTenantSecret(tenantId);
      await logOperation({
        module: "租户管理",
        operType: OperType.UPDATE,
        description: `轮换租户密钥 ${tenantId}`,
        request,
        costTime: Date.now() - t0,
      });
      return NextResponse.json({ status: "rotated", secret });
    }

    if (action === "rename") {
      const label = await updateTenantLabel(tenantId, String(body.label ?? ""));
      await logOperation({
        module: "租户管理",
        operType: OperType.UPDATE,
        description: `租户 ${tenantId} 显示名 → ${label || "(空)"}`,
        request,
        costTime: Date.now() - t0,
      });
      return NextResponse.json({ status: "renamed", label });
    }

    if (action === "set-secret") {
      const secret = String(body.secret ?? "").trim();
      await setTenantSecret(tenantId, secret);
      await logOperation({
        module: "租户管理",
        operType: OperType.UPDATE,
        description: `手动修改租户密钥 ${tenantId}`,
        request,
        costTime: Date.now() - t0,
      });
      return NextResponse.json({ status: "saved", secretMasked: maskSecret(secret) });
    }

    if (action === "update-network") {
      const result = await updateTenantNetwork(tenantId, {
        gatewayPort:
          body.gatewayPort === undefined
            ? undefined
            : body.gatewayPort === null
              ? null
              : Number(body.gatewayPort),
        containerIp:
          body.containerIp === undefined ? undefined : String(body.containerIp).trim() || null,
        containerName:
          body.containerName === undefined ? undefined : String(body.containerName).trim() || null,
      });
      await logOperation({
        module: "租户管理",
        operType: OperType.UPDATE,
        description: `更新租户网络地址 ${tenantId}: ${result.container} ${result.containerIp} port=${result.gatewayPort}${result.recreated ? "（已重建容器）" : ""}`,
        request,
        costTime: Date.now() - t0,
      });
      return NextResponse.json({ status: "saved", ...result });
    }

    if (![
      "stop", "start", "restart", "destroy",
    ].includes(action)) throw new Error("未知操作 " + String(action));
    const status = await tenantAction(tenantId, action as "stop" | "start" | "restart" | "destroy");
    await logOperation({
      module: "租户管理",
      operType: OperType.UPDATE,
      description: `容器操作 ${tenantId}: ${action}`,
      request,
      costTime: Date.now() - t0,
    });
    return NextResponse.json({ status });
  } catch (e) {
    return handleApiError(e, "容器操作失败");
  }
}
