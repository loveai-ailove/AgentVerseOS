import { NextResponse } from "next/server";
import { handleApiError } from "@/lib/api";
import { requireApiPermission } from "@/lib/auth/api-auth";
import { getCurrentUser } from "@/lib/auth/current-user";
import { logOperation } from "@/lib/logger";
import { OperType } from "@/generated/prisma/client";
import {
  activateRelease,
  depsOverview,
  removeRelease,
  saveBase,
  saveSettings,
  startGenerate,
} from "@/lib/tenant/skill-deps";

/**
 * 技能依赖管理（2026-12-11）：公共依赖版本目录 + 各技能的依赖状态
 * GET  → DepsOverview（基础清单、设置、版本列表、生成任务进度、各技能依赖状态）
 * POST { action:
 *   "saveBase",    base }                 保存基础依赖清单（不触发生成）
 *   "saveSettings", indexUrl }            pip 源地址
 *   "generate" }                           后台生成新版本（生成 → 校验 → 启用），进度见 GET 的 job
 *   "activate",   id }                     启用 / 回滚到某个已校验通过的版本
 *   "remove",     id }                    删除版本（当前生效的不能删）
 * }
 */
export async function GET() {
  try {
    await requireApiPermission("tenant:ext:list");
    return NextResponse.json(await depsOverview());
  } catch (e) {
    return handleApiError(e, "技能依赖信息读取失败");
  }
}

export async function POST(request: Request) {
  const t0 = Date.now();
  try {
    await requireApiPermission("tenant:ext:manage");
    const body = (await request.json().catch(() => ({}))) as { action?: string; base?: string; indexUrl?: string; id?: string };
    const action = String(body.action || "");
    const user = await getCurrentUser().catch(() => null);

    let result: Record<string, unknown>;
    let desc = "";
    let operType: OperType = OperType.UPDATE;
    if (action === "saveBase") {
      const base = await saveBase(body.base ?? "");
      result = { base };
      desc = "技能依赖：修改基础依赖清单（未生成，需点「生成新版本」）";
    } else if (action === "saveSettings") {
      const settings = await saveSettings({ indexUrl: body.indexUrl });
      result = { settings };
      desc = `技能依赖：pip 源地址改为 ${settings.indexUrl}`;
    } else if (action === "generate") {
      const job = await startGenerate(user?.username || "system");
      result = { job };
      desc = "技能依赖：生成新版本（后台执行，生成后自动校验并启用）";
    } else if (action === "activate") {
      await activateRelease(String(body.id || ""));
      result = { ok: true };
      desc = `技能依赖：启用版本 ${body.id}（回滚即启用旧版本）`;
    } else if (action === "remove") {
      await removeRelease(String(body.id || ""));
      result = { ok: true };
      desc = `技能依赖：删除版本 ${body.id}`;
      operType = OperType.DELETE;
    } else {
      throw new Error("未知 action " + action);
    }

    await logOperation({ module: "技能依赖", operType, description: desc, request, costTime: Date.now() - t0 });
    return NextResponse.json(result);
  } catch (e) {
    return handleApiError(e, "技能依赖操作失败");
  }
}
