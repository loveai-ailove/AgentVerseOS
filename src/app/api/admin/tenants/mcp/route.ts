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
import { probeMcpServer, type McpProbeResult } from "@/lib/tenant/mcp-probe";

function parseRestart(v: unknown): ConfigRestartMode {
  if (v === "always") return "always";
  if (v === "if-running") return "if-running";
  return "never";
}

/**
 * MCP 统一管理
 * GET  ?tenant= → { servers: { [name]: { enabled, transport, command, args, env, url, headers } } }
 * POST { tenant, servers, restart } → { status }（整体替换 mcp.servers）
 * POST { tenantIds:[...], servers, restart } → { applied, failed }（批量）
 */
export async function GET(request: Request) {
  try {
    await requireApiPermission("tenant:mcp:list");
    const tenant = String(new URL(request.url).searchParams.get("tenant") || "").trim();
    if (!tenant) throw new Error("缺少 tenant 参数");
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
      action?: string;
      url?: string;
      transport?: "auto" | "sse" | "streamable-http";
      headers?: Record<string, string>;
    };

    // 探测（连接 MCP server 并列出工具；宿主侧直连，不写配置）
    if (body.action === "probe") {
      if (!body.url) throw new Error("缺少 url");
      const transport = body.transport === "sse" || body.transport === "streamable-http" ? body.transport : "auto";
      const result: McpProbeResult = await probeMcpServer(body.url, transport, body.headers);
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
