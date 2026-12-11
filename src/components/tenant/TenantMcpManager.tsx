"use client";

import { useCallback, useEffect, useState } from "react";
import { adminFetch } from "@/lib/tenant/api-client";
import { ALL_TENANTS, templateTenant, type TenantOpt } from "./TenantSelector";

interface McpServer {
  enabled: boolean;
  transport?: "stdio" | "sse" | "streamable-http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
}

const emptyServer = (): McpServer => ({ enabled: true, transport: "stdio" });

interface ProbeResult {
  ok: boolean;
  transport: string;
  tools: Array<{ name: string; description: string }>;
  latencyMs: number;
  error?: string;
}

function parseKv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}
function kvText(rec?: Record<string, string>): string {
  return Object.entries(rec ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
}

/**
 * MCP 的 env/headers 值支持 `${NAME}` 引用（OpenClaw 启动子进程时按容器环境变量解析，
 * 2026-12-01 在 oc-t1 实测：`${X}` 可解析、`$X` 不解析、缺失变量保留原样）。
 * 引用名统一取自「凭据库」，因此保存前校验名字是否存在。
 */
const MCP_REF_RE = /\$\{([A-Z][A-Z0-9_]{0,127})\}/g;
function collectRefs(rec?: Record<string, string>): string[] {
  const out: string[] = [];
  for (const v of Object.values(rec ?? {})) {
    for (const m of String(v).matchAll(MCP_REF_RE)) out.push(m[1]);
  }
  return out;
}

/** env / headers 的 `${NAME}` 引用说明（名字来自凭据库） */
function RefHint({ names }: { names: string[] }) {
  return (
    <p className="mt-1 text-xs text-gray-500">
      值可写 <code className="rounded bg-gray-100 px-1">{"${NAME}"}</code> 引用凭据库变量（启动 MCP 子进程时自动解析）；
      {names.length ? (
        <>
          当前可用：
          <span className="font-mono text-gray-600">{names.join("、")}</span>
        </>
      ) : (
        <>凭据库还没有变量，可到「扩展与广场 → 凭据库」新建。</>
      )}
    </p>
  );
}

/**
 * 当前模式由「智能体配置」页头选择器统一控制：ALL_TENANTS=模板修改模式，否则为具体租户
 */
export function TenantMcpManager({ tenant }: { tenant: string }) {
  const [tenants, setTenants] = useState<TenantOpt[]>([]);
  const [servers, setServers] = useState<Record<string, McpServer>>({});
  const [editing, setEditing] = useState<string | null>(null); // 名称或 "__new__"
  const [draft, setDraft] = useState<McpServer>(emptyServer());
  // env/headers 的输入原文：编辑期间保留原文，保存/探测时才解析。
  // 不能边输入边 parseKv 回显：不含 = 的行会被丢弃，导致第一个字符都打不进去（2026-12-11 修复）
  const [headersText, setHeadersText] = useState("");
  const [envText, setEnvText] = useState("");
  const [newName, setNewName] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [restart, setRestart] = useState<"if-running" | "never" | "always">("if-running");
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  // 连接探测
  const [probe, setProbe] = useState<{ label: string; result: ProbeResult | null; loading: boolean } | null>(null);
  /** 凭据库变量名（MCP env/headers 的 ${NAME} 引用来源，2026-12-01） */
  const [secretNames, setSecretNames] = useState<string[]>([]);

  useEffect(() => {
    (async () => {
      try {
        const d = await adminFetch<{ tenants: TenantOpt[] }>("/api/admin/tenants");
        setTenants(d.tenants);
        // 默认保持「所有租户」（ALL_TENANTS）
      } catch (e) {
        setError((e as Error).message);
      }
      try {
        const s = await adminFetch<{ secrets: Array<{ name: string }> }>("/api/admin/secrets");
        setSecretNames((s.secrets || []).map((x) => x.name));
      } catch {
        setSecretNames([]);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const isAll = tenant === ALL_TENANTS;
  // 「所有租户」= 模板修改模式：读/写都走 __all__（API 侧映射模板）
  const effTenant = isAll ? ALL_TENANTS : tenant;

  const load = useCallback(async (id: string) => {
    if (!id) return;
    setLoading(true);
    setError("");
    setMsg("");
    try {
      const d = await adminFetch<{ servers: Record<string, McpServer> }>(
        `/api/admin/tenants/mcp?tenant=${encodeURIComponent(id)}`,
      );
      setServers(d.servers || {});
      setEditing(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(effTenant);
  }, [effTenant, load]);

  // 单租户页「应用到全部租户」：写统一策略并下发（保持 hash 一致，避免与策略漂移）
  const saveViaPolicy = async (mcp: Record<string, McpServer>, restartMode: string) => {
    const seedId = templateTenant(tenants)?.id ?? "";
    const p = await adminFetch<{ policy: Record<string, any> | null }>("/api/admin/tenants/policy");
    const ex = p.policy ?? {};
    const policy = {
      toolPolicy: ex.toolPolicy ?? { profile: null, alsoAllow: [], deny: [], allow: [] },
      webSearchEnabled: ex.webSearchEnabled ?? null,
      webFetchEnabled: ex.webFetchEnabled ?? null,
      plugins: (ex.plugins ?? {}) as Record<string, boolean>,
      skills: (ex.skills ?? {}) as Record<string, boolean>,
      mcp,
    };
    return adminFetch<{ applied: string[]; failed: Array<{ id: string; error: string }> }>(
      "/api/admin/tenants/policy",
      { body: { policy, seedFrom: seedId, tenantIds: [], restart: restartMode } },
    );
  };

  const save = async (bulk: boolean) => {
    // 先把正在编辑的草稿并入（env/headers 原文在此解析成对象）
    const merged: McpServer = { ...draft, headers: parseKv(headersText), env: parseKv(envText) };
    let next = servers;
    if (editing === "__new__") {
      const name = newName.trim();
      if (!name) return setError("请填写 server 名称");
      next = { ...servers, [name]: merged };
    } else if (editing) {
      next = { ...servers, [editing]: merged };
    }
    if (bulk && !confirm(`将当前 MCP 配置（${Object.keys(next).length} 个 server）应用到全部 ${tenants.length} 个租户？`)) return;

    // 引用校验：${NAME} 必须能在凭据库里找到，否则容器内会保留字面量导致鉴权失败
    const refs = Object.values(next).flatMap((s) => [...collectRefs(s.env), ...collectRefs(s.headers)]);
    const missingRefs = [...new Set(refs)].filter((n) => !secretNames.includes(n));
    if (missingRefs.length) {
      setError(`引用了凭据库中不存在的变量：${missingRefs.join("、")}；请先在「扩展与广场 → 凭据库」新建，或改用已有变量。`);
      return;
    }

    setSaving(true);
    setError("");
    setMsg("");
    try {
      let d: { status?: string; applied?: string[]; failed?: Array<{ id: string; error: string }>; template?: { name: string } };
      if (isAll) {
        // 「所有租户」= 模板修改模式：整体替换模板 mcp.servers（覆盖落库，不碰容器）
        if (!confirm(`将当前 MCP 配置（${Object.keys(next).length} 个 server）保存并覆盖统一模板？\n保存后到「配置同步」页下发到全部租户。`)) {
          setSaving(false);
          return;
        }
        d = await adminFetch("/api/admin/tenants/mcp", {
          body: { tenant: ALL_TENANTS, servers: next },
        });
      } else if (bulk) {
        // 单租户页的「全部应用」也走统一策略（保持 hash 一致，避免各租户与策略漂移）
        if (!confirm(`将当前 MCP 配置（${Object.keys(next).length} 个 server）写入统一策略并同步到全部 ${tenants.length} 个租户？`)) {
          setSaving(false);
          return;
        }
        d = await saveViaPolicy(next, restart);
      } else {
        d = await adminFetch("/api/admin/tenants/mcp", {
          body: { tenant: tenant, servers: next, restart },
        });
      }
      if (d.applied) {
        setMsg(`同步完成：成功 ${d.applied.length}，失败 ${(d.failed || []).length}${(d.failed || []).length ? `（${d.failed!.map((f) => f.id + ": " + f.error).join("；")}` : ""}`);
      } else if (d.template) {
        setMsg(`已保存到模板 ${d.template.name}（未下发，请到「配置同步」页执行同步）`);
      } else {
        setMsg(`已保存：${d.status}`);
      }
      setEditing(null);
      setNewName("");
      await load(effTenant);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const remove = async (name: string) => {
    if (!confirm(`删除 MCP server「${name}」？`)) return;
    const next = { ...servers };
    delete next[name];
    setSaving(true);
    setError("");
    setMsg("");
    try {
      let d: { status?: string; applied?: string[]; failed?: Array<{ id: string; error: string }>; template?: { name: string } };
      if (isAll) {
        // 模板修改模式：删除 = 整体替换模板 mcp.servers
        d = await adminFetch("/api/admin/tenants/mcp", {
          body: { tenant: ALL_TENANTS, servers: next },
        });
      } else {
        d = await adminFetch("/api/admin/tenants/mcp", {
          body: { tenant: tenant, servers: next, restart },
        });
      }
      setMsg(d.template ? `已删除 ${name}，模板 ${d.template.name} 已覆盖保存（到「配置同步」页下发）` : d.applied ? `已删除 ${name}，同步成功 ${d.applied.length} 个容器` : `已删除 ${name}：${d.status}`);
      setServers(next);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const startEdit = (name?: string) => {
    if (name) {
      const s = { ...emptyServer(), ...servers[name] };
      setEditing(name);
      setDraft(s);
      setHeadersText(kvText(s.headers));
      setEnvText(kvText(s.env));
      setNewName("");
    } else {
      setEditing("__new__");
      setDraft(emptyServer());
      setHeadersText("");
      setEnvText("");
      setNewName("");
    }
    setError("");
  };

  const doProbe = async (label: string, url: string, transport: McpServer["transport"], headers?: Record<string, string>) => {
    if (!url) return;
    setProbe({ label, result: null, loading: true });
    try {
      const d = await adminFetch<ProbeResult>("/api/admin/tenants/mcp", {
        body: { action: "probe", url, transport: transport || "auto", headers },
      });
      setProbe({ label, result: d, loading: false });
    } catch (e) {
      setProbe({
        label,
        result: { ok: false, transport: "-", tools: [], latencyMs: 0, error: (e as Error).message },
        loading: false,
      });
    }
  };

  const transport = draft.transport || "stdio";
  const isHttp = transport === "sse" || transport === "streamable-http";

  return (
    <div className="space-y-4">
      {error && <div className="rounded-lg bg-red-50 px-4 py-2 text-sm text-red-600">{error}</div>}
      {msg && <div className="rounded-lg bg-emerald-50 px-4 py-2 text-sm text-emerald-700">{msg}</div>}

      <div className="flex flex-wrap items-center gap-3">
        <button
          disabled={loading || !effTenant}
          onClick={() => load(effTenant)}
          className="rounded-lg bg-gray-100 px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-200 disabled:opacity-50"
        >
          刷新
        </button>
        <button
          onClick={() => startEdit()}
          className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700"
        >
          + 新增 Server
        </button>
      </div>

      {isAll && (
        <div className="rounded-xl border border-blue-100 bg-blue-50/60 px-4 py-2.5 text-xs text-blue-800">
          「所有租户」= 模板修改模式：当前展示统一模板的 MCP 配置，保存/删除会覆盖写入模板（不碰容器），
          到「配置同步」页统一下发到全部 {tenants.length} 个租户。连接探测需选择具体租户。
        </div>
      )}

      {/* 列表 */}
      <div className="rounded-2xl bg-white shadow-sm ring-1 ring-gray-100">
        <div className="border-b border-gray-100 px-4 py-3 text-xs text-gray-400">
          共 {Object.keys(servers).length} 个 MCP server
        </div>
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b border-gray-100 text-xs text-gray-400">
              <th className="px-4 py-2 font-medium">名称</th>
              <th className="px-4 py-2 font-medium">传输</th>
              <th className="px-4 py-2 font-medium">目标</th>
              <th className="px-4 py-2 text-right font-medium">操作</th>
            </tr>
          </thead>
          <tbody>
            {Object.entries(servers).map(([name, s]) => (
              <tr key={name} className="border-b border-gray-50 hover:bg-gray-50/50">
                <td className="px-4 py-2.5 font-medium text-gray-800">
                  {name}{" "}
                  {!s.enabled && <span className="rounded bg-gray-100 px-1.5 py-0.5 text-xs text-gray-500">已禁用</span>}
                </td>
                <td className="px-4 py-2.5 font-mono text-xs text-gray-500">{s.transport || "-"}</td>
                <td className="max-w-md truncate px-4 py-2.5 font-mono text-xs text-gray-500" title={s.url || s.command}>
                  {s.url || [s.command, ...(s.args || [])].join(" ") || "-"}
                </td>
                <td className="whitespace-nowrap px-4 py-2.5 text-right">
                  {s.transport !== "stdio" && s.url && (
                    <button
                      onClick={() => doProbe(name, s.url!, s.transport, s.headers)}
                      className="mr-3 text-xs text-emerald-600 hover:underline"
                    >
                      探测
                    </button>
                  )}
                  <button onClick={() => startEdit(name)} className="mr-3 text-xs text-blue-600 hover:underline">
                    编辑
                  </button>
                  <button onClick={() => remove(name)} className="text-xs text-red-500 hover:underline">
                    删除
                  </button>
                </td>
              </tr>
            ))}
            {Object.keys(servers).length === 0 && (
              <tr>
                <td colSpan={4} className="px-4 py-10 text-center text-sm text-gray-400">
                  暂无 MCP server。点「新增 Server」添加（stdio 本地命令 或 SSE/streamable-http 远程端点）。
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* 编辑器 */}
      {editing && (
        <div className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-blue-100">
          <div className="mb-3 flex items-center justify-between">
            <h3 className="text-sm font-semibold text-gray-800">
              {editing === "__new__" ? "新增 MCP Server" : `编辑：${editing}`}
            </h3>
            <button onClick={() => setEditing(null)} className="text-xs text-gray-400 hover:text-gray-600">
              取消
            </button>
          </div>
          <div className="grid max-w-3xl grid-cols-1 gap-4 sm:grid-cols-2">
            {editing === "__new__" && (
              <div className="sm:col-span-2">
                <label className="mb-1 block text-xs font-medium text-gray-600">名称（openclaw.json 中的 key）</label>
                <input
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="如 fetch / github / my-remote"
                  className="w-full rounded-lg border border-gray-200 px-3 py-2 font-mono text-sm"
                />
              </div>
            )}
            <div>
              <label className="mb-1 block text-xs font-medium text-gray-600">传输方式</label>
              <select
                value={transport}
                onChange={(e) => setDraft({ ...draft, transport: e.target.value as McpServer["transport"] })}
                className="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm"
              >
                <option value="stdio">stdio（本地命令）</option>
                <option value="sse">sse（远程端点）</option>
                <option value="streamable-http">streamable-http（远程端点）</option>
              </select>
            </div>
            <div className="flex items-end pb-2">
              <label className="flex items-center gap-2 text-sm text-gray-700">
                <input
                  type="checkbox"
                  checked={draft.enabled !== false}
                  onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
                  className="h-4 w-4"
                />
                启用
              </label>
            </div>

            {isHttp ? (
              <>
                <div className="sm:col-span-2">
                  <label className="mb-1 block text-xs font-medium text-gray-600">URL</label>
                  <input
                    value={draft.url ?? ""}
                    onChange={(e) => setDraft({ ...draft, url: e.target.value })}
                    placeholder="https://mcp.example.com/sse"
                    className="w-full rounded-lg border border-gray-200 px-3 py-2 font-mono text-sm"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="mb-1 block text-xs font-medium text-gray-600">请求头（每行 KEY=VALUE）</label>
                  <textarea
                    value={headersText}
                    onChange={(e) => setHeadersText(e.target.value)}
                    placeholder={"Authorization=Bearer ${MCP_TOKEN}"}
                    className="block min-h-[80px] w-full resize-y rounded-lg border border-gray-200 bg-gray-50 p-3 font-mono text-xs"
                  />
                  <RefHint names={secretNames} />
                </div>
              </>
            ) : (
              <>
                <div className="sm:col-span-2">
                  <label className="mb-1 block text-xs font-medium text-gray-600">命令</label>
                  <input
                    value={draft.command ?? ""}
                    onChange={(e) => setDraft({ ...draft, command: e.target.value })}
                    placeholder="如 npx -y @modelcontextprotocol/server-filesystem /data"
                    className="w-full rounded-lg border border-gray-200 px-3 py-2 font-mono text-sm"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-gray-600">参数（空格分隔）</label>
                  <input
                    value={(draft.args ?? []).join(" ")}
                    onChange={(e) =>
                      setDraft({ ...draft, args: e.target.value ? e.target.value.split(/\s+/) : [] })
                    }
                    placeholder="/path/to/dir"
                    className="w-full rounded-lg border border-gray-200 px-3 py-2 font-mono text-sm"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-gray-600">工作目录 cwd（容器内路径）</label>
                  <input
                    value={draft.cwd ?? ""}
                    onChange={(e) => setDraft({ ...draft, cwd: e.target.value || undefined })}
                    placeholder="/app"
                    className="w-full rounded-lg border border-gray-200 px-3 py-2 font-mono text-sm"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="mb-1 block text-xs font-medium text-gray-600">环境变量（每行 KEY=VALUE）</label>
                  <textarea
                    value={envText}
                    onChange={(e) => setEnvText(e.target.value)}
                    placeholder={"API_KEY=${MY_API_KEY}"}
                    className="block min-h-[80px] w-full resize-y rounded-lg border border-gray-200 bg-gray-50 p-3 font-mono text-xs"
                  />
                  <RefHint names={secretNames} />
                </div>
              </>
            )}
          </div>
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <button
              disabled={saving}
              onClick={() => save(false)}
              className="rounded-lg bg-blue-600 px-5 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
            >
              {saving ? "保存中…" : isAll ? "保存为统一模板" : "保存到该租户"}
            </button>
            {!isAll && (
              <button
                disabled={saving}
                onClick={() => save(true)}
                className="rounded-lg bg-gray-100 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-200 disabled:opacity-50"
              >
                应用到全部租户
              </button>
            )}
            {isHttp && draft.url && (
              <button
                disabled={saving}
                onClick={() => doProbe(editing === "__new__" ? newName || "(未命名)" : editing!, draft.url!, transport, parseKv(headersText))}
                className="rounded-lg bg-emerald-50 px-4 py-2 text-sm font-medium text-emerald-600 hover:bg-emerald-100 disabled:opacity-50"
              >
                探测连接（不保存）
              </button>
            )}
            <select
              value={restart}
              onChange={(e) => setRestart(e.target.value as typeof restart)}
              className="rounded-lg border border-gray-200 px-2 py-1.5 text-xs"
            >
              <option value="if-running">仅运行中重启</option>
              <option value="never">不重启（下次启动生效）</option>
              <option value="always">强制重启</option>
            </select>
          </div>
        </div>
      )}

      {/* 探测结果 */}
      {probe && (
        <div className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-emerald-100">
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-sm font-semibold text-gray-800">
              连接探测：{probe.label}
              {probe.result?.ok && (
                <span className="ml-2 rounded bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700">
                  连通 · {probe.result.transport} · {probe.result.latencyMs}ms
                </span>
              )}
              {!probe.result?.ok && !probe.loading && (
                <span className="ml-2 rounded bg-red-50 px-2 py-0.5 text-xs font-medium text-red-600">未连通</span>
              )}
            </h3>
            <button onClick={() => setProbe(null)} className="text-xs text-gray-400 hover:text-gray-600">
              关闭
            </button>
          </div>
          {probe.loading && <div className="py-6 text-center text-sm text-gray-400">正在连接并列出工具…（超时 12s）</div>}
          {!probe.loading && probe.result && (
            probe.result.ok ? (
              <div className="space-y-1">
                <div className="text-xs text-gray-500">发现 {probe.result.tools.length} 个工具：</div>
                <div className="grid grid-cols-1 gap-1 md:grid-cols-2">
                  {probe.result.tools.map((t) => (
                    <div key={t.name} className="rounded bg-gray-50 px-2 py-1">
                      <span className="font-mono text-xs font-medium text-gray-800">{t.name}</span>
                      <span className="ml-2 text-xs text-gray-400">{t.description}</span>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="rounded bg-red-50 px-3 py-2 text-xs text-red-600">{probe.result.error}</div>
            )
          )}
          <p className="mt-2 text-xs text-gray-400">
            探测在管理端宿主网络直连（不经租户容器），与容器内实际可达性可能不同；stdio 型无法远程探测。
          </p>
        </div>
      )}
      <p className="text-xs text-gray-400">
        MCP server 定义写入 openclaw.json 的 mcp.servers（留 .pre-edit 备份）。stdio 命令在租户容器内以 node 用户执行；远程端点需容器网络可达。
      </p>
    </div>
  );
}
