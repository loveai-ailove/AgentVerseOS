import { NextResponse } from "next/server";
import { handleApiError } from "@/lib/api";
import { requireApiPermission } from "@/lib/auth/api-auth";
import { logOperation } from "@/lib/logger";
import { OperType, Status } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import {
  listSecrets,
  saveSecret,
  deleteSecret,
  SECRET_NAME_RE,
} from "@/lib/tenant/secrets";
import {
  containerHasTenantEnv,
  rebuildTenantImage,
  activeImage,
} from "@/lib/tenant/catalog";
import {
  run,
  errMsg,
  containerState,
  resolveContainerName,
  resolveContainerIp,
  waitForGateway,
} from "@/lib/tenant/docker";

/**
 * 统一凭据库（2026-12-01）
 * GET  → { secrets: [{ id, name, category, note, enabled, updatedAt, masked }] }
 * POST { action?: "save"|"delete"|"apply", ... }：
 *   - save（默认）：{ id?, name, value?, category?, note?, enabled? }（value 留空=不改）
 *   - delete：{ id }
 *   - apply：把凭据注入全部运行中租户容器（缺 env 或值过期的容器重建；返回 applied/failed）
 * 值只写库（加密），接口永不回传明文。
 */
export async function GET() {
  try {
    await requireApiPermission("tenant:ext:list");
    return NextResponse.json({ secrets: await listSecrets(), nameRule: SECRET_NAME_RE.source });
  } catch (e) {
    return handleApiError(e, "加载凭据库失败");
  }
}

export async function POST(request: Request) {
  const t0 = Date.now();
  try {
    await requireApiPermission("tenant:ext:manage");
    const body = (await request.json().catch(() => ({}))) as {
      action?: string;
      tenant?: string;
      id?: number;
      name?: string;
      value?: string;
      category?: string;
      note?: string | null;
      enabled?: boolean;
    };

    if (body.action === "delete") {
      if (!body.id) throw new Error("缺少 id");
      const r = await deleteSecret(Number(body.id));
      await logOperation({
        module: "租户管理",
        operType: OperType.DELETE,
        description: `删除凭据 ${r.name}`,
        request,
        costTime: Date.now() - t0,
      });
      return NextResponse.json({ status: "deleted", name: r.name });
    }

    // 注入全部运行中租户容器（env 名+值与期望完全一致才跳过，缺变量或值过期都重建，2026-12-11）
    if (body.action === "apply") {
      // tenant 可选：只注入指定租户（技能/插件绑定密钥后的即时生效），缺省 = 全部 ACTIVE
      const tenantId = String(body.tenant || "").trim();
      const tenants = tenantId
        ? await prisma.tenant.findMany({ where: { id: tenantId } })
        : await prisma.tenant.findMany({ where: { status: Status.ACTIVE }, orderBy: { id: "asc" } });
      const image = await activeImage();
      const applied: string[] = [];
      const skipped: string[] = [];
      const failed: Array<{ id: string; error: string }> = [];
      for (const t of tenants) {
        const name = resolveContainerName(t);
        try {
          const state = await containerState(name);
          if (state !== "running" && state !== "stopped") {
            skipped.push(t.id); // 未创建过容器：下次供给自动带 env
            continue;
          }
          if (state === "running" && (await containerHasTenantEnv(name))) {
            skipped.push(t.id);
            continue;
          }
          if (state === "stopped") {
            // 停止的容器直接 start 前提是 env 名+值已齐全，否则重建后再停回休眠
            if (await containerHasTenantEnv(name)) {
              skipped.push(t.id);
              continue;
            }
            await rebuildTenantImage(t.id, image);
            await run("docker", ["stop", name], 60_000);
            applied.push(t.id);
            continue;
          }
          await rebuildTenantImage(t.id, image);
          await waitForGateway(resolveContainerIp(t), 18789, 180_000);
          applied.push(t.id);
        } catch (e) {
          failed.push({ id: t.id, error: errMsg(e) });
        }
      }
      await logOperation({
        module: "租户管理",
        operType: OperType.UPDATE,
        description: `凭据注入租户容器（重建 ${applied.length} / 跳过 ${skipped.length} / 失败 ${failed.length}）`,
        request,
        costTime: Date.now() - t0,
      });
      return NextResponse.json({ status: "applied", applied, skipped, failed });
    }

    const r = await saveSecret({
      id: body.id ? Number(body.id) : undefined,
      name: body.name,
      value: body.value,
      category: body.category,
      note: body.note,
      enabled: body.enabled,
    });
    await logOperation({
      module: "租户管理",
      operType: body.id ? OperType.UPDATE : OperType.CREATE,
      description: `凭据 ${r.name} 保存（${body.id ? "更新" : "新增"}）`,
      request,
      costTime: Date.now() - t0,
    });
    return NextResponse.json({ status: "saved", secret: r });
  } catch (e) {
    return handleApiError(e, "保存凭据失败");
  }
}
