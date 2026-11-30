"use client";

import { useCallback, useEffect, useState } from "react";
import { adminFetch } from "@/lib/tenant/api-client";
import { ALL_TENANTS, TenantSelector, type TenantOpt } from "./TenantSelector";

export function TenantConfigManager() {
  const [tenants, setTenants] = useState<TenantOpt[]>([]);
  // 2026-11-30：「所有租户」= 模板修改模式（保存 = 整体写入出厂模板新版本）
  const [tenant, setTenant] = useState<string>(ALL_TENANTS);
  const [raw, setRaw] = useState("");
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
  // 「所有租户」= 模板修改模式：读/写都走 __all__（API 侧映射模板管控字段集）
  const effTenant = isAll ? ALL_TENANTS : tenant;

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
    } catch (e) {
      setError((e as Error).message);
      setRaw("");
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
      let d: { status?: string; applied?: string[]; failed?: Array<{ id: string; error: string }>; template?: { version: number } };
      if (isAll) {
        // 「所有租户」= 模板修改模式：整体替换模板管控字段集（仅管控顶层键，校验后新版本）
        if (!confirm(`将当前内容（${Object.keys(config as Record<string, unknown>).length} 组顶层字段）整体保存为统一模板新版本？\n仅允许管控字段（非管控字段会被校验拒绝）；保存后到「配置同步」页下发。`)) return;
        d = await adminFetch("/api/admin/tenants/config", {
          body: { tenant: ALL_TENANTS, config },
        });
        setMsg(
          d.template
            ? `已保存为统一模板 v${d.template.version}（未下发，请到「配置同步」页执行同步）`
            : `已保存：${d.status}`,
        );
        return;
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
          「所有租户」= 模板修改模式：当前展示统一模板的管控字段集（agents/models/tools/plugins/skills/mcp/memory/ui），
          保存整体替换模板新版本（仅管控字段，不碰容器），到「配置同步」页统一下发到全部 {tenants.length} 个租户。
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
                {saving ? "保存中…" : isAll ? "保存为统一模板" : "保存配置"}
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
        {isAll
          ? "模板模式下仅允许管控字段（gateway 密钥/网段等个性化字段不在模板内，不会被同步覆盖）。"
          : "直接编辑租户容器内的 openclaw.json。保存会先备份为 .pre-edit-*，勾选“保存后重启”会重启容器使配置生效。"}
      </p>
    </div>
  );
}
