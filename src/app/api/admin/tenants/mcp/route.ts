import { NextResponse } from "next/server";
import { handleApiError } from "@/lib/api";
import { requireApiPermission } from "@/lib/auth/api-auth";
import { logOperation } from "@/lib/logger";
import { OperType } from "@/generated/prisma/client";
import type { ConfigRestartMode } from "@/lib/tenant/ops";
import {
  bulkApply,
  getMcpServers,
  saveMcpServers,
  type McpServerInput,
} from "@/lib/tenant/agent-config";
import {
  TEMPLATE_TENANT_ID,
  getTemplateMcpServers,
  saveTemplateMcpServers,
} from "@/lib/tenant/agent-template";
import { getCurrentUser } from "@/lib/auth/current-user";
import { probeMcpServer, type McpProbeResult } from "@/lib/tenant/mcp-probe";
import { secretEnvList } from "@/lib/tenant/secrets";

function parseRestart(v: unknown): ConfigRestartMode {
  if (v === "always") return "always";
  if (v === "if-running") return "if-running";
  return "never";
}

/**
 * 探测在管理端直连、不经容器 env，请求头里的 ${NAME} 引用需在此从凭据库解析
 * （与容器注入同源：启用项）；变量缺失时保留字面量，与 OpenClaw 行为一致。
 * 解析出的明文只用于本次探测请求，不写日志、不回传前端（2026-12-11）。
 */
async function resolveProbeHeaders(headers?: Record<string, string>): Promise<Record<string, string> | undefined> {
  if (!headers || !Object.values(headers).some((v) => String(v).includes("${"))) return headers;
  const env = new Map(await secretEnvList());
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = String(v).replace(/\$\{([A-Z][A-Z0-9_]{0,127})\}/g, (m, n: string) => env.get(n) ?? m);
  }
  return out;
}

/**
 * MCP 统一管理
 * GET  ?tenant= → { servers: { [name]: { enabled, transport, command, args, env, url, headers } } }
 *      ?tenant=__all__ → 读模板 mcp.servers（「所有租户」= 模板修改模式）
 * POST { tenant:"__all__", servers } → 覆盖保存模板 mcp.servers（不碰容器，同步在「配置同步」页）
 * POST { tenant, servers, restart } → { status }（整体替换 mcp.servers，单租户直改）
 * POST { tenantIds:[...], servers, restart } → { applied, failed }（批量）
 */
export async function GET(request: Request) {
  try {
    await requireApiPermission("tenant:mcp:list");
    const tenant = String(new URL(request.url).searchParams.get("tenant") || "").trim();
    if (!tenant) throw new Error("缺少 tenant 参数");
    if (tenant === TEMPLATE_TENANT_ID) {
      return NextResponse.json({ servers: await getTemplateMcpServers() });
    }
    return NextResponse.json({ servers: await getMcpServers(tenant) });
  } catch (e) {
    return handleApiError(e, "加载 MCP 配置失败");
  }
}

export async function POST(request: Request) {
  const t0 = Date.now();
  try {
    await requireApiPermission("tenant:mcp:manage");
    const body = (await request.json().catch(() => ({}))) as {
      tenant?: string;
      tenantIds?: string[];
      servers?: Record<string, McpServerInput>;
      restart?: ConfigRestartMode;
      note?: string;
      action?: string;
      url?: string;
      transport?: "auto" | "sse" | "streamable-http";
      headers?: Record<string, string>;
    };

    // 探测（连接 MCP server 并列出工具；宿主侧直连，不写配置）
    if (body.action === "probe") {
      if (!body.url) throw new Error("缺少 url");
      const transport = body.transport === "sse" || body.transport === "streamable-http" ? body.transport : "auto";
      const result: McpProbeResult = await probeMcpServer(body.url, transport, await resolveProbeHeaders(body.headers));
      await logOperation({
        module: "租户管理",
        operType: OperType.QUERY,
        description: `MCP 探测 ${body.url}（${transport}）→ ${result.ok ? result.tools.length + " 个工具" : "失败"}`,
        request,
        costTime: Date.now() - t0,
      });
      return NextResponse.json(result);
    }

    if (!body.servers || typeof body.servers !== "object") throw new Error("缺少 servers");
    const restart = parseRestart(body.restart);

    // 「所有租户」= 模板修改模式：整体替换模板 mcp.servers（校验后覆盖保存）
    if (String(body.tenant || "").trim() === TEMPLATE_TENANT_ID) {
      const user = await getCurrentUser();
      const row = await saveTemplateMcpServers(
        body.servers,
        typeof body.note === "string" && body.note.trim() ? body.note.trim().slice(0, 200) : null,
        user?.username ?? "unknown",
      );
      await logOperation({
        module: "租户管理",
        operType: OperType.UPDATE,
        description: `模板 ${row.name} MCP 保存（${Object.keys(body.servers).length} 个 server）`,
        request,
        costTime: Date.now() - t0,
      });
      return NextResponse.json({ status: "template", template: row });
    }

    if (Array.isArray(body.tenantIds) && body.tenantIds.length) {
      const ids = body.tenantIds.map((s) => String(s).trim()).filter(Boolean);
      const bulk = await bulkApply(ids, (tid) => saveMcpServers(tid, body.servers!, restart));
      await logOperation({
        module: "租户管理",
        operType: OperType.UPDATE,
        description: `批量下发 MCP 配置（${bulk.applied.length} 成功 / ${bulk.failed.length} 失败）`,
        request,
        costTime: Date.now() - t0,
      });
      return NextResponse.json(bulk);
    }

    const tenant = String(body.tenant || "").trim();
    if (!tenant) throw new Error("缺少 tenant");
    const status = await saveMcpServers(tenant, body.servers, restart);
    await logOperation({
      module: "租户管理",
      operType: OperType.UPDATE,
      description: `保存 MCP 配置 ${tenant}（${Object.keys(body.servers).length} 个 server）`,
      request,
      costTime: Date.now() - t0,
    });
    return NextResponse.json({ status });
  } catch (e) {
    return handleApiError(e, "保存 MCP 配置失败");
  }
}
