"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { adminFetch } from "@/lib/tenant/api-client";
import { TenantModelManager } from "./TenantModelManager";
import { TenantExtensionManager } from "./TenantExtensionManager";
import { TenantMcpManager } from "./TenantMcpManager";
import { TenantAgentManager } from "./TenantAgentManager";
import { TenantConfigManager } from "./TenantConfigManager";

interface TemplateFiles {
  openclaw: Record<string, unknown>;
  personas: Record<string, string>;
}
interface TemplateRow {
  version: number;
  files: TemplateFiles;
  filesHash: string;
  note: string | null;
  createdBy: string;
  createdAt: string;
}
interface HistoryRow {
  version: number;
  note: string | null;
  createdBy: string;
  createdAt: string;
}
interface TemplateData {
  template: TemplateRow | null;
  history: HistoryRow[];
}

const PERSONA_FILES = [
  { name: "AGENTS.md", label: "工作区约定（AGENTS.md）", hint: "对全部租户生效的工作区协作约定" },
  { name: "IDENTITY.md", label: "身份（IDENTITY.md）", hint: "智能体对外身份介绍" },
  { name: "SOUL.md", label: "人设（SOUL.md）", hint: "性格、语气、行为准则" },
] as const;

const TOOLS_PROFILE_OPTIONS = ["minimal", "coding", "messaging", "full"];

function getPath(obj: Record<string, unknown> | undefined, p: string): unknown {
  let cur: unknown = obj;
  for (const k of p.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}
function setPath(obj: Record<string, unknown>, p: string, value: unknown): void {
  const keys = p.split(".");
  let cur = obj;
  for (const k of keys.slice(0, -1)) {
    const next = cur[k];
    if (next == null || typeof next !== "object" || Array.isArray(next)) cur[k] = {};
    cur = cur[k] as Record<string, unknown>;
  }
  cur[keys[keys.length - 1]] = value;
}

/**
 * 智能体配置（2026-11-30 一期：厂家统一管控；同日按用户要求收敛为单页全功能）
 * Tab 分两组：
 * - 模板组（人设文件/配置字段/历史版本）：编辑出厂模板（AgentTemplate 表），
 *   保存前服务端逐字段校验，通过才落库；下发在「配置同步」页执行。
 * - 功能组（模型/插件技能/MCP/智能体设置/容器配置）：原配置页表单原样收编
 *   （选租户直改或「所有租户」模式），与模板体系并存——直改后「配置同步」
 *   页会显示 drift，可反向对账。
 */
export function AgentConfigEditor() {
  const [data, setData] = useState<TemplateData | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");

  // 编辑态（模板权威内容）
  const [oc, setOc] = useState<Record<string, unknown>>({});
  const [personas, setPersonas] = useState<Record<string, string>>({});
  const [note, setNote] = useState("");
  const [tab, setTab] = useState<"persona" | "json" | "history" | "models" | "extensions" | "mcp" | "agents" | "config">("persona");
  const [jsonText, setJsonText] = useState("");
  const [jsonErr, setJsonErr] = useState("");
  const [viewVersion, setViewVersion] = useState<number | null>(null); // 查看历史版本（只读提示）

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const d = await adminFetch<TemplateData>("/api/admin/tenants/agent-template");
      setData(d);
      if (d.template) {
        setOc(d.template.files.openclaw ?? {});
        setPersonas(d.template.files.personas ?? {});
        setViewVersion(null);
        setJsonText("");
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // 快捷控件（直接改 oc 树；未含路径写 undefined = 不下发）
  const primaryModel = String(getPath(oc, "agents.defaults.model.primary") ?? "");
  const webSearch = getPath(oc, "tools.web.search.enabled");
  const webFetch = getPath(oc, "tools.web.fetch.enabled");
  const toolProfile = getPath(oc, "tools.profile");

  const setField = (p: string, v: unknown) => {
    setOc((prev) => {
      const next = structuredClone(prev) as Record<string, unknown>;
      if (v === undefined) {
        // 删除路径（回到 openclaw 默认值）
        const keys = p.split(".");
        let cur: Record<string, unknown> = next;
        for (const k of keys.slice(0, -1)) {
          if (cur[k] == null || typeof cur[k] !== "object") return prev;
          cur = cur[k] as Record<string, unknown>;
        }
        delete cur[keys[keys.length - 1]];
        return next;
      }
      setPath(next, p, v);
      return next;
    });
  };

  const save = async () => {
    if (jsonErr) { setTab("json"); return; }
    setSaving(true);
    setError("");
    setMsg("");
    try {
      await adminFetch("/api/admin/tenants/agent-template", {
        body: { files: { openclaw: oc, personas }, note },
      });
      setMsg("模板已保存为新版本（未自动下发，请到「配置同步」页执行同步）");
      setNote("");
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  // 历史版本查看/载入
  const viewHistory = async (version: number) => {
    setLoading(true);
    setError("");
    try {
      const d = await adminFetch<TemplateData>(`/api/admin/tenants/agent-template?version=${version}`);
      if (!d.template) throw new Error(`版本 v${version} 不存在`);
      setOc(d.template.files.openclaw ?? {});
      setPersonas(d.template.files.personas ?? {});
      setViewVersion(version);
      setMsg(`已载入历史版本 v${version}（只读参考；保存将生成新版本）`);
      setTab("persona");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const ocJson = useMemo(() => JSON.stringify(oc, null, 2), [oc]);
  const personaCount = PERSONA_FILES.filter((f) => (personas[f.name] ?? "").trim()).length;

  if (loading && !data) {
    return <div className="rounded-2xl bg-white p-10 text-center text-sm text-gray-400 shadow-sm ring-1 ring-gray-100">加载中…</div>;
  }

  return (
    <div className="space-y-4">
      {error && <div className="rounded-lg bg-red-50 px-4 py-2 text-sm text-red-600">{error}</div>}
      {msg && <div className="rounded-lg bg-emerald-50 px-4 py-2 text-sm text-emerald-700">{msg}</div>}

      {/* 头部：版本信息 + 保存 */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
        <div>
          <h2 className="text-base font-semibold text-gray-800">智能体配置（出厂模板）</h2>
          <p className="mt-0.5 text-xs text-gray-400">
            {data?.template
              ? `当前 v${data.template.version} · ${new Date(data.template.createdAt).toLocaleString("zh-CN")} · ${data.template.createdBy} · hash ${data.template.filesHash.slice(0, 8)}`
              : "模板尚未建立（保存后将生成 v1）"}
            {viewVersion != null && <span className="ml-2 rounded-full bg-amber-50 px-2 py-0.5 text-amber-600">正在查看 v{viewVersion}</span>}
            <span className="ml-2">人设 {personaCount}/3 个文件 · 管控字段 {Object.keys(oc).length} 组</span>
          </p>
        </div>
        <div className="flex items-center gap-2">
          <input
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="本次修改说明（可选）"
            className="w-52 rounded-lg border border-gray-200 px-3 py-2 text-xs"
          />
          <button
            disabled={loading || saving}
            onClick={load}
            className="rounded-lg bg-gray-100 px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-200 disabled:opacity-50"
          >
            刷新
          </button>
          <button
            disabled={saving}
            onClick={save}
            className="rounded-lg bg-blue-600 px-5 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
          >
            {saving ? "校验并保存中…" : "保存（校验后生成新版本）"}
          </button>
        </div>
      </div>

      {/* Tab：模板组（编辑出厂模板）+ 功能组（原配置页表单，选租户直改） */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-1 rounded-xl bg-gray-100 p-1 text-sm">
          <span className="px-2 text-xs text-gray-400">出厂模板</span>
          {([
            ["persona", `人设文件（${personaCount}/3）`],
            ["json", "配置字段（JSON）"],
            ["history", `历史版本（${data?.history.length ?? 0}）`],
          ] as const).map(([k, label]) => (
            <button
              key={k}
              onClick={() => setTab(k)}
              className={`rounded-lg px-3 py-2 font-medium transition ${tab === k ? "bg-white text-gray-800 shadow-sm" : "text-gray-500 hover:text-gray-700"}`}
            >
              {label}
            </button>
          ))}
          <span className="ml-2 px-2 text-xs text-gray-400">配置功能（选租户直改）</span>
          {([
            ["models", "模型配置"],
            ["extensions", "插件与技能"],
            ["mcp", "MCP 管理"],
            ["agents", "智能体设置"],
            ["config", "容器配置"],
          ] as const).map(([k, label]) => (
            <button
              key={k}
              onClick={() => setTab(k)}
              className={`rounded-lg px-3 py-2 font-medium transition ${tab === k ? "bg-white text-gray-800 shadow-sm" : "text-gray-500 hover:text-gray-700"}`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {tab === "persona" && (
        <div className="space-y-3">
          {PERSONA_FILES.map((f) => (
            <div key={f.name} className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
              <div className="mb-2 flex items-center justify-between">
                <div>
                  <span className="text-sm font-medium text-gray-800">{f.label}</span>
                  <span className="ml-2 text-xs text-gray-400">{f.hint}</span>
                </div>
                <span className="text-xs text-gray-400">{(personas[f.name] ?? "").length} 字符</span>
              </div>
              <textarea
                value={personas[f.name] ?? ""}
                onChange={(e) => setPersonas((prev) => ({ ...prev, [f.name]: e.target.value }))}
                rows={f.name === "AGENTS.md" ? 10 : 6}
                maxLength={64 * 1024}
                className="w-full rounded-lg border border-gray-200 p-3 font-mono text-xs leading-relaxed focus:border-blue-400 focus:outline-none"
                placeholder={`同步时整体下发到每个租户的 workspace/${f.name}（留空 = 清空该文件）`}
              />
            </div>
          ))}
        </div>
      )}

      {tab === "json" && (
        <div className="space-y-3">
          {/* 快捷控件 */}
          <div className="grid gap-3 rounded-2xl bg-white p-4 shadow-sm ring-1 ring-gray-100 md:grid-cols-2">
            <label className="text-xs text-gray-600">
              主模型（agents.defaults.model.primary）
              <input
                value={primaryModel === "undefined" ? "" : primaryModel}
                onChange={(e) => setField("agents.defaults.model.primary", e.target.value)}
                placeholder="如 szr/Qwen3.8（清空 = 不下发该字段）"
                className="mt-1 w-full rounded-lg border border-gray-200 px-3 py-2 text-sm"
              />
            </label>
            <label className="text-xs text-gray-600">
              工具预设（tools.profile）
              <select
                value={typeof toolProfile === "string" ? toolProfile : ""}
                onChange={(e) => setField("tools.profile", e.target.value || undefined)}
                className="mt-1 w-full rounded-lg border border-gray-200 px-3 py-2 text-sm"
              >
                <option value="">（不下发）</option>
                {TOOLS_PROFILE_OPTIONS.map((p) => <option key={p} value={p}>{p}</option>)}
              </select>
            </label>
            <label className="flex items-center gap-2 text-xs text-gray-600">
              <input
                type="checkbox"
                checked={webSearch === true}
                onChange={(e) => setField("tools.web.search.enabled", e.target.checked)}
                className="h-4 w-4"
              />
              启用联网搜索（tools.web.search.enabled）
            </label>
            <label className="flex items-center gap-2 text-xs text-gray-600">
              <input
                type="checkbox"
                checked={webFetch === true}
                onChange={(e) => setField("tools.web.fetch.enabled", e.target.checked)}
                className="h-4 w-4"
              />
              启用网页抓取（tools.web.fetch.enabled）
            </label>
          </div>

          {/* 完整 JSON */}
          <div className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-sm font-medium text-gray-800">管控字段全集（JSON）</span>
              <div className="flex items-center gap-2">
                {jsonText && jsonText !== ocJson && (
                  <button
                    onClick={() => {
                      try {
                        const parsed = JSON.parse(jsonText);
                        if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("必须是 JSON 对象");
                        setOc(parsed);
                        setJsonErr("");
                        setMsg("JSON 已解析并应用");
                      } catch (e) {
                        setJsonErr(`JSON 解析失败：${(e as Error).message}`);
                      }
                    }}
                    className="rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-600"
                  >
                    解析并应用
                  </button>
                )}
                <button
                  onClick={() => { setJsonText(ocJson); setJsonErr(""); }}
                  className="rounded-lg bg-gray-100 px-3 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-200"
                >
                  重新序列化
                </button>
              </div>
            </div>
            {jsonErr && <div className="mb-2 rounded bg-red-50 px-3 py-1.5 text-xs text-red-600">{jsonErr}</div>}
            <textarea
              value={jsonText || ocJson}
              onChange={(e) => setJsonText(e.target.value)}
              rows={18}
              className="w-full rounded-lg border border-gray-200 p-3 font-mono text-xs leading-relaxed focus:border-blue-400 focus:outline-none"
              placeholder="只包含管控字段：agents / models / tools / plugins / skills / mcp / memory / ui / gateway.auth.trustedProxy"
            />
            <p className="mt-2 text-xs text-gray-400">
              允许的顶层键：agents、models、tools、plugins、skills、mcp、memory、ui、gateway.auth.trustedProxy。
              per-tenant 字段（认证密钥 / 网段 / label 等）不在此处，也不会被同步覆盖。保存时服务端会逐字段校验类型。
            </p>
          </div>
        </div>
      )}

      {tab === "history" && (
        <div className="overflow-hidden rounded-2xl bg-white shadow-sm ring-1 ring-gray-100">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-gray-100 text-xs text-gray-400">
                <th className="px-4 py-2 font-medium">版本</th>
                <th className="px-4 py-2 font-medium">说明</th>
                <th className="px-4 py-2 font-medium">操作人</th>
                <th className="px-4 py-2 font-medium">时间</th>
                <th className="px-4 py-2 text-right font-medium">操作</th>
              </tr>
            </thead>
            <tbody>
              {(data?.history ?? []).map((h) => (
                <tr key={h.version} className="border-b border-gray-50 hover:bg-gray-50/50">
                  <td className="px-4 py-2.5 font-mono text-xs">v{h.version}</td>
                  <td className="px-4 py-2.5 text-xs text-gray-600">{h.note ?? "-"}</td>
                  <td className="px-4 py-2.5 text-xs text-gray-500">{h.createdBy}</td>
                  <td className="px-4 py-2.5 text-xs text-gray-500">{new Date(h.createdAt).toLocaleString("zh-CN")}</td>
                  <td className="px-4 py-2.5 text-right">
                    <button
                      onClick={() => viewHistory(h.version)}
                      className="rounded-lg bg-gray-100 px-3 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-200"
                    >
                      查看并载入
                    </button>
                  </td>
                </tr>
              ))}
              {data && data.history.length === 0 && (
                <tr><td colSpan={5} className="px-4 py-10 text-center text-sm text-gray-400">暂无历史版本</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* 功能组 Tab：原配置页组件原样收编（表单化，选租户或「所有租户」模式） */}
      {tab === "models" && <TenantModelManager />}
      {tab === "extensions" && <TenantExtensionManager />}
      {tab === "mcp" && <TenantMcpManager />}
      {tab === "agents" && <TenantAgentManager />}
      {tab === "config" && <TenantConfigManager />}

      <p className="text-xs text-gray-400">
        说明：「出厂模板」三个页签编辑模板，保存只写模板（不影响租户），在「配置同步」页查看对账并执行同步/回滚；
        「配置功能」五个页签为原配置页表单（选租户直改或「所有租户」下发），直改后会在「配置同步」页显示为 drift，可对账回查。
      </p>
    </div>
  );
}
