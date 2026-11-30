"use client";

import { useCallback, useEffect, useState } from "react";
import { adminFetch } from "@/lib/tenant/api-client";
import { ALL_TENANTS, TenantSelector, templateTenant, type TenantOpt } from "./TenantSelector";

/** 计算顶层变更段（深比较）：删除的键 = null；未变动的键不下发（保护各租户个性化字段） */
function diffTopSegments(
  before: Record<string, any>,
  after: Record<string, any>,
): Record<string, any> {
  const patch: Record<string, any> = {};
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const k of keys) {
    const b = JSON.stringify(before[k]);
    const a = JSON.stringify(after[k]);
    if (b !== a) patch[k] = k in after ? after[k] : null;
  }
  return patch;
}

export function TenantConfigManager() {
  const [tenants, setTenants] = useState<TenantOpt[]>([]);
  // 2026-11-27：默认「所有租户」（保存 = 变更段深合并同步全部容器）
  const [tenant, setTenant] = useState<string>(ALL_TENANTS);
  const [raw, setRaw] = useState("");
  const [baseline, setBaseline] = useState<Record<string, any> | null>(null); // 加载时的原始配置（算变更段用）
  const [path, setPath] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [restart, setRestart] = useState(true);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [parseErr, setParseErr] = useState("");

  const loadTenants = useCallback(async () => {
    try {
      const d = await adminFetch<{ tenants: TenantOpt[] }>("/api/admin/tenants");
      setTenants(d.tenants);
      // 默认保持「所有租户」（ALL_TENANTS）
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void loadTenants();
  }, [loadTenants]);

  const isAll = tenant === ALL_TENANTS;
  const tpl = templateTenant(tenants);
  const effTenant = isAll ? tpl?.id ?? "" : tenant;

  const loadConfig = useCallback(async (id: string) => {
    if (!id) return;
    setLoading(true);
    setError("");
    setMsg("");
    setParseErr("");
    try {
      const d = await adminFetch<{ path: string; config: unknown }>(
        `/api/admin/tenants/config?tenant=${encodeURIComponent(id)}`,
      );
      setPath(d.path);
      setRaw(JSON.stringify(d.config, null, 2));
      setBaseline((d.config as Record<string, any>) ?? {});
    } catch (e) {
      setError((e as Error).message);
      setRaw("");
      setBaseline(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadConfig(effTenant);
  }, [effTenant, loadConfig]);

  const onEdit = (v: string) => {
    setRaw(v);
    try {
      JSON.parse(v);
      setParseErr("");
    } catch (e) {
      setParseErr((e as Error).message);
    }
  };

  const pretty = () => {
    try {
      setRaw(JSON.stringify(JSON.parse(raw), null, 2));
      setParseErr("");
    } catch (e) {
      setParseErr((e as Error).message);
    }
  };

  const save = async () => {
    let config: unknown;
    try {
      config = JSON.parse(raw);
    } catch (e) {
      setParseErr((e as Error).message);
      return;
    }
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      setParseErr("配置必须是 JSON 对象");
      return;
    }
    setSaving(true);
    setMsg("");
    try {
      let d: { status?: string; applied?: string[]; failed?: Array<{ id: string; error: string }> };
      if (isAll) {
        // 「所有租户」：只下发变更的顶层段（深合并），不动各租户 token 等个性化字段
        const patch = diffTopSegments(baseline ?? {}, config as Record<string, any>);
        const n = Object.keys(patch).length;
        if (!n) {
          setMsg("没有检测到变更段（与加载时一致），未下发");
          return;
        }
        if (!confirm(`将变更段（${Object.keys(patch).join("、")}）深合并同步到全部 ${tenants.length} 个容器？`)) return;
        d = await adminFetch("/api/admin/tenants/config", {
          body: { tenantIds: tenants.map((t) => t.id), config: patch, restart: restart ? "always" : "never" },
        });
        setMsg(`同步完成：成功 ${d.applied?.length ?? 0}，失败 ${(d.failed || []).length}${(d.failed || []).length ? `（${d.failed!.map((f) => f.id + ": " + f.error).join("；")}` : ""}`);
      } else {
        d = await adminFetch("/api/admin/tenants/config", {
          body: { tenant, config, restart },
        });
        setMsg(`已保存：${d.status}`);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      {error && <div className="rounded-lg bg-red-50 px-4 py-2 text-sm text-red-600">{error}</div>}
      {msg && <div className="rounded-lg bg-emerald-50 px-4 py-2 text-sm text-emerald-700">{msg}</div>}

      <div className="flex flex-wrap items-center gap-3">
        <label className="text-sm font-medium text-gray-700">租户</label>
        <TenantSelector tenants={tenants} value={tenant} onChange={setTenant} />
        <button
          disabled={loading || !effTenant}
          onClick={() => loadConfig(effTenant)}
          className="rounded-lg bg-gray-100 px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-200 disabled:opacity-50"
        >
          重新加载
        </button>
      </div>

      {isAll && (
        <div className="rounded-xl border border-blue-100 bg-blue-50/60 px-4 py-2.5 text-xs text-blue-800">
          「所有租户」模式：保存时只把变更的顶层段深合并到全部 {tenants.length} 个容器（未改动的段不动，各租户 token 等个性化字段不受影响）。
          {tpl ? `当前展示 ${tpl.id} 的配置作为编辑底稿。` : "暂无租户。"}
        </div>
      )}

      {loading ? (
        <div className="rounded-2xl bg-white p-10 text-center text-sm text-gray-400 shadow-sm ring-1 ring-gray-100">
          加载配置中…
        </div>
      ) : (
        <div className="rounded-2xl bg-white shadow-sm ring-1 ring-gray-100">
          <div className="flex items-center justify-between border-b border-gray-100 px-4 py-3">
            <span className="max-w-[70%] truncate font-mono text-xs text-gray-400" title={path}>
              {path || "-"}
            </span>
            <div className="flex items-center gap-3">
              <button
                onClick={pretty}
                className="rounded-lg bg-gray-100 px-3 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-200"
              >
                格式化
              </button>
              <label className="flex items-center gap-1.5 text-xs text-gray-600">
                <input type="checkbox" checked={restart} onChange={(e) => setRestart(e.target.checked)} />
                保存后重启
              </label>
              <button
                disabled={saving || !effTenant || !!parseErr}
                onClick={save}
                className="rounded-lg bg-blue-600 px-4 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
              >
                {saving ? "保存中…" : isAll ? "保存并同步所有租户" : "保存配置"}
              </button>
            </div>
          </div>
          {parseErr && (
            <div className="border-b border-red-100 bg-red-50 px-4 py-2 text-xs text-red-600">
              JSON 解析错误：{parseErr}
            </div>
          )}
          <textarea
            value={raw}
            onChange={(e) => onEdit(e.target.value)}
            spellCheck={false}
            className="block min-h-[420px] w-full resize-y bg-gray-950 p-4 font-mono text-xs leading-5 text-gray-100 focus:outline-none"
          />
        </div>
      )}
      <p className="text-xs text-gray-400">
        直接编辑租户容器内的 openclaw.json。保存会先备份为 .pre-edit-*，勾选“保存后重启”会重启容器使配置生效。
      </p>
    </div>
  );
}
