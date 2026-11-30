import { NextResponse } from "next/server";
import { handleApiError } from "@/lib/api";
import { requireApiPermission } from "@/lib/auth/api-auth";
import { logOperation } from "@/lib/logger";
import { OperType } from "@/generated/prisma/client";
import {
  activeImage,
  defaultImage,
  rebuildTenantImage,
  setActiveImage,
  startUpgrade,
  upgradeStatus,
} from "@/lib/tenant/catalog";
import { listTenants } from "@/lib/tenant/ops";

/**
 * 镜像升级
 * GET  → 生效镜像/默认镜像/升级任务状态/各租户实际镜像
 * POST → { action: "set", image } 设为生效
 *        { action: "rebuild", tenantId, image? } 单租户重建
 *        { action: "upgrade", image? } 一键升级全部租户（后台顺序执行）
 */
export async function GET() {
  try {
    await requireApiPermission("tenant:image:list");
    const [active, tenants] = await Promise.all([activeImage(), listTenants()]);
    return NextResponse.json({
      active,
      default: defaultImage(),
      upgrade: upgradeStatus(),
      tenants: tenants.map((t) => ({
        id: t.id,
        image: t.image,
        state: t.containerState,
        gatewayPort: t.gatewayPort,
      })),
    });
  } catch (e) {
    return handleApiError(e, "加载镜像信息失败");
  }
}

export async function POST(request: Request) {
  const t0 = Date.now();
  try {
    await requireApiPermission("tenant:image:manage");
    const body = (await request.json().catch(() => ({}))) as {
      action?: "set" | "rebuild" | "upgrade";
      image?: string;
      tenantId?: string;
    };
    const action = body.action;

    if (action === "set") {
      const img = await setActiveImage(String(body.image || ""));
      await logOperation({
        module: "镜像升级", operType: OperType.UPDATE,
        description: `设为生效镜像 ${img}`, request, costTime: Date.now() - t0,
      });
      return NextResponse.json({ active: img });
    }

    if (action === "rebuild") {
      const tenantId = String(body.tenantId || "").trim();
      if (!tenantId) throw new Error("缺少 tenantId");
      const img = (body.image?.trim() || (await activeImage()));
      await rebuildTenantImage(tenantId, img);
      await logOperation({
        module: "镜像升级", operType: OperType.UPDATE,
        description: `重建租户容器 ${tenantId} → ${img}`, request, costTime: Date.now() - t0,
      });
      return NextResponse.json({ status: "rebuilt", image: img, tenantId });
    }

    if (action === "upgrade") {
      const job = await startUpgrade(body.image);
      await logOperation({
        module: "镜像升级", operType: OperType.UPDATE,
        description: `启动一键升级 ${job.image}`, request, costTime: Date.now() - t0,
      });
      return NextResponse.json({ running: job.running, image: job.image });
    }

    throw new Error("未知操作 " + String(action));
  } catch (e) {
    return handleApiError(e, "镜像操作失败");
  }
}
