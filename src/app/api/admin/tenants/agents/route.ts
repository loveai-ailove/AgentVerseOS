import { NextResponse } from "next/server";
import { handleApiError } from "@/lib/api";
import { requireApiPermission } from "@/lib/auth/api-auth";
import { logOperation } from "@/lib/logger";
import { OperType } from "@/generated/prisma/client";
import type { ConfigRestartMode } from "@/lib/tenant/ops";
import {
  bulkApply,
  getAgentSettings,
  getPersona,
  saveAgentSettings,
  savePersona,
  type AgentSettingsInput,
} from "@/lib/tenant/agent-config";

function parseRestart(v: unknown): ConfigRestartMode {
  if (v === "always") return "always";
  if (v === "if-running") return "if-running";
  return "never";
}

/**
 * 智能体统一配置
 * GET  ?tenant=&withPersona=1 → { settings, persona? }
 * POST { tenant, settings?, persona?, restart }
 *   - settings 存在 → 保存身份/模型/工具/联网（写 openclaw.json，按 restart 重启）
 *   - persona  存在 → 保存人设 md 文件（无需重启）
 *   - 两者可同时传
 * POST { action: "bulk", tenantIds:[...], settings?/persona?, restart } → 批量下发（{applied,failed}）
 */
export async function GET(request: Request) {
  try {
    await requireApiPermission("tenant:agent:list");
    const tenant = String(new URL(request.url).searchParams.get("tenant") || "").trim();
    if (!tenant) throw new Error("缺少 tenant 参数");
    const withPersona =
      new URL(request.url).searchParams.get("withPersona") === "1";
    const settings = await getAgentSettings(tenant);
    if (withPersona) {
      return NextResponse.json({ settings, persona: await getPersona(tenant) });
    }
    return NextResponse.json({ settings });
  } catch (e) {
    return handleApiError(e, "加载智能体配置失败");
  }
}

export async function POST(request: Request) {
  const t0 = Date.now();
  try {
    await requireApiPermission("tenant:agent:manage");
    const body = (await request.json().catch(() => ({}))) as {
      action?: string;
      tenant?: string;
      tenantIds?: string[];
      settings?: AgentSettingsInput;
      persona?: Record<string, string>;
      restart?: ConfigRestartMode;
    };

    if (body.action === "bulk") {
      const ids = (body.tenantIds || []).map((s) => String(s).trim()).filter(Boolean);
      if (!ids.length) throw new Error("缺少 tenantIds");
      if (!body.settings && !body.persona) throw new Error("缺少 settings 或 persona");
      const bulk = await bulkApply(ids, (tid) =>
        body.settings
          ? saveAgentSettings(tid, body.settings!, parseRestart(body.restart))
          : savePersona(tid, body.persona!),
      );
      await logOperation({
        module: "租户管理",
        operType: OperType.UPDATE,
        description: `批量下发智能体配置（${bulk.applied.length} 成功 / ${bulk.failed.length} 失败）`,
        request,
        costTime: Date.now() - t0,
      });
      return NextResponse.json(bulk);
    }

    const tenant = String(body.tenant || "").trim();
    if (!tenant) throw new Error("缺少 tenant");
    if (!body.settings && !body.persona) throw new Error("缺少 settings 或 persona");

    const restart = parseRestart(body.restart);
    let status = "ok";
    if (body.settings) {
      status = await saveAgentSettings(tenant, body.settings, restart);
    }
    if (body.persona) {
      const ps = await savePersona(tenant, body.persona);
      status = ps === "saved" && status === "ok" ? "saved" : status;
    }
    await logOperation({
      module: "租户管理",
      operType: OperType.UPDATE,
      description: `保存智能体配置 ${tenant}（${[
        body.settings ? "设置" : "",
        body.persona ? "人设" : "",
      ]
        .filter(Boolean)
        .join("+")}${restart !== "never" ? `，restart=${restart}` : ""}）`,
      request,
      costTime: Date.now() - t0,
    });
    return NextResponse.json({ status });
  } catch (e) {
    return handleApiError(e, "保存智能体配置失败");
  }
}
