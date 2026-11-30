"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { adminFetch } from "@/lib/tenant/api-client";

interface TenantOpt {
  id: string;
  gatewayPort: number;
  containerState: string;
}

const PRESET_SCOPES = ["ws", "gateway", "sessions", "plugins", "config", "browser", "tools"];

function lineClass(l: string): string {
  if (/error|fatal|ECONNREFUSED|\bdenied\b/i.test(l)) return "text-red-400";
  if (/warn(ing)?/i.test(l)) return "text-amber-300";
  return "text-gray-100";
}

export function TenantLogViewer() {
  const [tenants, setTenants] = useState<TenantOpt[]>([]);
  const [tenant, setTenant] = useState("");
  const [tail, setTail] = useState(500);
  const [lines, setLines] = useState("");
  const [total, setTotal] = useState(0);
  const [shown, setShown] = useState(0);
  const [loading, setLoading] = useState(false);
  const [auto, setAuto] = useState(true);
  const [error, setError] = useState("");
  const [scopes, setScopes] = useState<Set<string>>(new Set());
  const [customScopes, setCustomScopes] = useState("");
  const [level, setLevel] = useState<"all" | "warn" | "error">("all");
  const [q, setQ] = useState("");
  const [stuck, setStuck] = useState(true);
  const boxRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    (async () => {
      try {
        const d = await adminFetch<{ tenants: TenantOpt[] }>("/api/admin/tenants");
        setTenants(d.tenants);
        if (!tenant && d.tenants.length) setTenant(d.tenants[0].id);
      } catch (e) {
        setError((e as Error).message);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const scopeList = [
    ...scopes,
    ...customScopes.split(",").map((s) => s.trim()).filter(Boolean),
  ];

  const load = useCallback(
    async (id: string, n: number) => {
      if (!id) return;
      setLoading(true);
      try {
        const params = new URLSearchParams({ tenant: id, tail: String(n) });
        if (scopeList.length) params.set("scope", scopeList.join(","));
        if (level !== "all") params.set("level", level);
        if (q) params.set("q", q);
        const d = await adminFetch<{ lines: string; total: number; shown: number }>(
          `/api/admin/tenants/logs?${params.toString()}`,
        );
        setLines(d.lines);
        setTotal(d.total ?? 0);
        setShown(d.shown ?? 0);
        setError("");
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setLoading(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tenant, tail, level, q, JSON.stringify([...scopes]), customScopes],
  );

  useEffect(() => {
    void load(tenant, tail);
  }, [tenant, tail, load]);

  useEffect(() => {
    if (!auto || !tenant) return;
    const t = setInterval(() => void load(tenant, tail), 5000);
    return () => clearInterval(t);
  }, [auto, tenant, tail, load]);

  // 贴底自动滚动：用户上滚查看历史时不打扰
  useEffect(() => {
    const el = boxRef.current;
    if (el && stuck) el.scrollTop = el.scrollHeight;
  }, [lines, stuck]);
  const onScroll = () => {
    const el = boxRef.current;
    if (!el) return;
    setStuck(el.scrollHeight - el.scrollTop - el.clientHeight < 40);
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(lines);
    } catch {
      /* 剪贴板不可用 */
    }
  };
  const download = () => {
    const blob = new Blob([lines], { type: "text/plain" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `oc-${tenant}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.log`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const toggleScope = (s: string) => {
    setScopes((prev) => {
      const next = new Set(prev);
      if (next.has(s)) next.delete(s);
      else next.add(s);
      return next;
    });
  };

  const outLines = lines ? lines.split("\n") : [];

  return (
    <div className="space-y-4">
      {error && <div className="rounded-lg bg-red-50 px-4 py-2 text-sm text-red-600">{error}</div>}

      <div className="flex flex-wrap items-center gap-3">
        <label className="text-sm font-medium text-gray-700">租户</label>
        <select
          value={tenant}
          onChange={(e) => setTenant(e.target.value)}
          className="rounded-lg border border-gray-200 px-3 py-2 text-sm"
        >
          {tenants.map((t) => (
            <option key={t.id} value={t.id}>
              {t.id}（:{t.gatewayPort} · {t.containerState}）
            </option>
          ))}
        </select>
        <label className="text-sm text-gray-600">行数</label>
        <select
          value={tail}
          onChange={(e) => setTail(Number(e.target.value))}
          className="rounded-lg border border-gray-200 px-2 py-2 text-sm"
        >
          {[100, 200, 500, 1000, 2000, 5000].map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
        <select
          value={level}
          onChange={(e) => setLevel(e.target.value as typeof level)}
          className="rounded-lg border border-gray-200 px-2 py-2 text-sm"
        >
          <option value="all">全部级别</option>
          <option value="warn">Warning 及以上</option>
          <option value="error">仅错误</option>
        </select>
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="关键字过滤"
          className="w-40 rounded-lg border border-gray-200 px-3 py-2 text-sm"
        />
        <label className="flex items-center gap-1.5 text-sm text-gray-600">
          <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} />
          自动刷新（5s）
        </label>
        <button
          disabled={loading || !tenant}
          onClick={() => load(tenant, tail)}
          className="ml-auto rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
        >
          {loading ? "加载中…" : "刷新"}
        </button>
      </div>

      {/* scope 过滤 chips */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-gray-400">日志来源：</span>
        <button
          onClick={() => setScopes(new Set())}
          className={`rounded-full px-3 py-1 text-xs ${
            scopes.size === 0 && !customScopes
              ? "bg-blue-600 text-white"
              : "bg-gray-100 text-gray-600 hover:bg-gray-200"
          }`}
        >
          全部
        </button>
        {PRESET_SCOPES.map((s) => (
          <button
            key={s}
            onClick={() => toggleScope(s)}
            className={`rounded-full px-3 py-1 font-mono text-xs ${
              scopes.has(s) ? "bg-blue-600 text-white" : "bg-gray-100 text-gray-600 hover:bg-gray-200"
            }`}
          >
            {s}
          </button>
        ))}
        <input
          value={customScopes}
          onChange={(e) => setCustomScopes(e.target.value)}
          placeholder="其他 scope（逗号分隔）"
          className="w-44 rounded-lg border border-gray-200 px-2 py-1 font-mono text-xs"
        />
        <span className="ml-auto text-xs text-gray-400">
          {total > 0 ? `匹配 ${shown} / 拉取 ${total} 行` : `显示 ${outLines.length} 行`}
        </span>
      </div>

      <div className="overflow-hidden rounded-2xl bg-gray-950 shadow-sm ring-1 ring-gray-800">
        <div className="flex items-center justify-between border-b border-gray-800 px-4 py-2">
          <span className="font-mono text-xs text-gray-500">
            {tenant ? `docker logs oc-${tenant}` : "-"}
            {stuck ? " · 跟随最新" : " · 历史查看中（回到底部恢复跟随）"}
          </span>
          <div className="flex gap-2">
            <button onClick={copy} className="rounded bg-gray-800 px-3 py-1 text-xs text-gray-300 hover:bg-gray-700">
              复制
            </button>
            <button onClick={download} className="rounded bg-gray-800 px-3 py-1 text-xs text-gray-300 hover:bg-gray-700">
              下载
            </button>
          </div>
        </div>
        <pre
          ref={boxRef}
          onScroll={onScroll}
          className="max-h-[62vh] min-h-[420px] overflow-auto p-4 text-xs leading-5"
        >
          {outLines.length === 0
            ? "（无输出）"
            : outLines.map((l, i) => (
                <div key={i} className={lineClass(l)}>
                  {l}
                </div>
              ))}
        </pre>
      </div>
      <p className="text-xs text-gray-400">
        过滤在服务端完成（scope = 日志方括号标签；level 含 error/warn 关键字匹配；关键字为大小写不敏感子串）。自动刷新 5s 一次。
      </p>
    </div>
  );
}
