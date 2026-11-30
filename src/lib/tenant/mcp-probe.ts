/**
 * MCP 服务探测（2026-11-26，参考 AgentVerse MCP 服务节点实现）
 *
 * 管理端（宿主 Node 进程）直连 MCP server 端点：
 *   streamable-http → StreamableHTTPClientTransport
 *   sse             → SSEClientTransport
 *   auto            → 先 streamable-http，失败降级 sse
 * 连接成功后 list tools 返回工具名/描述，供管理端展示"这个 server 有哪些能力"。
 *
 * 注意：探测走宿主网络（与容器网络可达性可能不同）；stdio 型 server 无法远程探测
 * （需在容器内执行命令），UI 里 stdio 不显示探测按钮。
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { setTimeout as delay } from "node:timers/promises";

export interface McpProbeResult {
  ok: boolean;
  transport: string; // 实际生效的传输
  tools: Array<{ name: string; description: string }>;
  latencyMs: number;
  error?: string;
}

const CONNECT_TIMEOUT_MS = 12_000;

function httpUrl(u: string): URL {
  const url = new URL(u);
  if (!/^https?:$/.test(url.protocol)) throw new Error("URL 必须为 http(s)");
  return url;
}

async function probeOne(
  url: string,
  transport: "streamable-http" | "sse",
  headers?: Record<string, string>,
  timeoutMs = CONNECT_TIMEOUT_MS,
): Promise<{ tools: Array<{ name: string; description: string }>; latencyMs: number }> {
  const t0 = Date.now();
  const client = new Client({ name: "admin-system-probe", version: "1.0.0" });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const h = headers && Object.keys(headers).length ? headers : undefined;
    const transportObj =
      transport === "sse"
        ? new SSEClientTransport(httpUrl(url), { requestInit: { headers: h, signal: ctrl.signal } })
        : new StreamableHTTPClientTransport(httpUrl(url), { requestInit: { headers: h, signal: ctrl.signal } });
    await client.connect(transportObj);
    const res = await client.listTools();
    const tools = (res.tools || []).map((t) => ({
      name: String(t.name),
      description: String(t.description || "").slice(0, 300),
    }));
    return { tools, latencyMs: Date.now() - t0 };
  } finally {
    clearTimeout(timer);
    try {
      await client.close();
    } catch {
      /* ignore */
    }
  }
}

export async function probeMcpServer(
  url: string,
  transport: "auto" | "sse" | "streamable-http",
  headers?: Record<string, string>,
): Promise<McpProbeResult> {
  const u = String(url || "").trim();
  if (!u) throw new Error("缺少 URL");
  const order: Array<"streamable-http" | "sse"> =
    transport === "auto"
      ? ["streamable-http", "sse"]
      : [transport === "sse" ? "sse" : "streamable-http"];
  const errors: string[] = [];
  for (const t of order) {
    try {
      const r = await probeOne(u, t, headers);
      return { ok: true, transport: t, tools: r.tools, latencyMs: r.latencyMs };
    } catch (e) {
      errors.push(`${t}: ${(e as Error)?.message?.slice(0, 200) || e}`);
      if (transport !== "auto") break;
      await delay(150);
    }
  }
  return { ok: false, transport: transport, tools: [], latencyMs: 0, error: errors.join("；").slice(0, 500) };
}
