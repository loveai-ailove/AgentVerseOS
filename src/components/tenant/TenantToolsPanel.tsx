"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { adminFetch } from "@/lib/tenant/api-client";

/**
 * 工具策略面板（2026-11-27：从智能体配置页并入「插件 & 技能」页统一管理）
 * - 预设 profile：minimal/coding/messaging/full；每个 profile 都显示其包含的工具清单（只读）
 * - custom：完全白名单（勾选工具）
 * - alsoAllow / deny：逗号分隔，对所有 profile 生效
 * - 联网：web search / web fetch 三态（未设置/开/关）
 * 2026-12-01 改版：工具按分组卡片展示「名称 + id + 完整描述」，支持搜索与
 * 「仅当前预设 / 全部工具」切换（原先只列 id 标签，描述藏在 title 里不可读）。
 * @param isAll 「所有租户」= 模板修改模式：读写都走 __all__（API 映射模板 tools.* 段）
 * @param templateId 兼容参数（模板模式下不再需要播种租户，保留签名不变）
 * @param onSaved 保存成功回调（用于刷新同步状态）
 */
export function TenantToolsPanel({
  tenantId,
  isAll,
  templateId,
  restart,
  onSaved,
}: {
  tenantId: string; // 单租户模式：该租户；所有租户模式：模板租户
  isAll: boolean;
  templateId: string;
  restart: string;
  onSaved?: (msg: string) => void;
}) {
  interface CatalogData {
    profiles: string[];
    profileTools: Record<string, string[]>;
    sections: Array<{ id: string; label: string; tools: Array<{ id: string; label: string; description: string }> }>;
  }
  const [profile, setProfile] = useState<string>("full"); // minimal|coding|messaging|full|custom（full=运行时默认，不设“默认”选项）
  const [allow, setAllow] = useState<Set<string>>(new Set());
  const [alsoAllow, setAlsoAllow] = useState("");
  const [deny, setDeny] = useState("");
  const [webSearch, setWebSearch] = useState<string>("unset"); // unset|on|off
  const [webFetch, setWebFetch] = useState<string>("unset");
  const [catalog, setCatalog] = useState<CatalogData | null>(null);
  const [catalogErr, setCatalogErr] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");

  // 展示状态（2026-12-01）：搜索 / 视图 / 分组折叠
  const [q, setQ] = useState("");
  const [onlyPreset, setOnlyPreset] = useState(true);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  const load = useCallback(async () => {
    if (!tenantId) return;
    setLoading(true);
    setError("");
    setMsg("");
    try {
      // isAll 时 tenantId = "__all__"：读模板映射的 tools.* 段；单租户读该租户当前值
      const d = await adminFetch<{ settings: { webSearchEnabled: boolean | null; webFetchEnabled: boolean | null; toolPolicy: { profile: string | null; alsoAllow: string[]; deny: string[]; allow: string[] } } }>(
        `/api/admin/tenants/agents?tenant=${encodeURIComponent(tenantId)}`,
      );
      const toolPolicy = d.settings.toolPolicy;
      const ws = d.settings.webSearchEnabled;
      const wf = d.settings.webFetchEnabled;
      const prof = toolPolicy.profile;
      setProfile(prof ? prof : toolPolicy.allow.length ? "custom" : "full");
      setAllow(new Set(toolPolicy.allow));
      setAlsoAllow(toolPolicy.alsoAllow.join(", "));
      setDeny(toolPolicy.deny.join(", "));
      setWebSearch(ws === null ? "unset" : ws ? "on" : "off");
      setWebFetch(wf === null ? "unset" : wf ? "on" : "off");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [tenantId, isAll]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!tenantId) return;
    let cancelled = false;
    (async () => {
      try {
        const d = await adminFetch<CatalogData>(`/api/admin/tenants/tool-catalog?tenant=${encodeURIComponent(tenantId)}`);
        if (!cancelled) setCatalog(d);
      } catch (e) {
        if (!cancelled) setCatalogErr((e as Error).message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [tenantId]);

  const allTools = useMemo(
    () => (catalog ? catalog.sections.flatMap((s) => s.tools) : []),
    [catalog],
  );
  const presetIds = useMemo(
    () => new Set(catalog?.profileTools?.[profile] ?? []),
    [catalog, profile],
  );
  const isCustom = profile === "custom";

  // 展示用分组：custom 模式恒为全部工具（勾选源）；其他模式默认只显示当前预设内
  const showAll = !onlyPreset || isCustom;
  const sections = useMemo(() => {
    if (!catalog) return [];
    const kw = q.trim().toLowerCase();
    return catalog.sections
      .map((s) => {
        const matched = s.tools.filter((t) => {
          if (!showAll && !presetIds.has(t.id)) return false;
          if (!kw) return true;
          return (
            t.id.toLowerCase().includes(kw) ||
            t.label.toLowerCase().includes(kw) ||
            t.description.toLowerCase().includes(kw)
          );
        });
        return { ...s, tools: matched, total: s.tools.length, inPreset: s.tools.filter((t) => presetIds.has(t.id)).length };
      })
      .filter((s) => s.tools.length > 0 || (showAll && s.total > 0 && !q.trim()));
  }, [catalog, showAll, presetIds, q]);

  const shownCount = sections.reduce((n, s) => n + s.tools.length, 0);

  const toggleCollapse = (id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAllow = (id: string) => {
    setAllow((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const save = async () => {
    setSaving(true);
    setError("");
    setMsg("");
    const toolPolicy = {
      profile: profile === "custom" ? null : profile,
      allow: profile === "custom" ? [...allow] : [],
      alsoAllow: alsoAllow.split(",").map((s) => s.trim()).filter(Boolean),
      deny: deny.split(",").map((s) => s.trim()).filter(Boolean),
    };
    const wsV = webSearch === "unset" ? null : webSearch === "on";
    const wfV = webFetch === "unset" ? null : webFetch === "on";
    try {
      if (!isAll) {
        const d = await adminFetch<{ status: string }>("/api/admin/tenants/agents", {
          body: {
            tenant: tenantId,
            settings: { toolPolicy, webSearchEnabled: wsV, webFetchEnabled: wfV },
            restart,
          },
        });
        setMsg(`已保存：${d.status}`);
      } else {
        // 「所有租户」= 模板修改模式：写模板 tools.* 段（新版本，不碰容器）
        const d = await adminFetch<{ status: string; template?: { version: number } }>(
          "/api/admin/tenants/agents",
          {
            body: {
              tenant: tenantId, // "__all__"
              settings: { toolPolicy, webSearchEnabled: wsV, webFetchEnabled: wfV },
            },
          },
        );
        setMsg(
          d.template
            ? `已保存为统一模板 v${d.template.version}（未下发，请到「配置同步」页执行同步）`
            : `已保存：${d.status}`,
        );
      }
      onSaved?.(msg);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const PROFILE_OPTS: Array<{ v: string; label: string; hint: string }> = [
    { v: "full", label: "Full 完整（默认）", hint: "运行时默认预设：全部核心工具" },
    { v: "minimal", label: "Minimal 最小", hint: "只读与回答：read/grep/web 等，无文件写、无命令执行" },
    { v: "coding", label: "Coding 编码", hint: "文件读写 + 命令执行 + 搜索" },
    { v: "messaging", label: "Messaging 消息", hint: "消息/会话/定时/浏览器等协作类" },
    { v: "custom", label: "自定义白名单", hint: "仅勾选的工具可用（tools.allow）" },
  ];
  const curOpt = PROFILE_OPTS.find((o) => o.v === profile);

  return (
    <div className="space-y-4">
      {error && <div className="rounded-lg bg-red-50 px-4 py-2 text-sm text-red-600">{error}</div>}
      {msg && <div className="rounded-lg bg-emerald-50 px-4 py-2 text-sm text-emerald-700">{msg}</div>}
      {loading ? (
        <div className="rounded-2xl bg-white p-10 text-center text-sm text-gray-400 shadow-sm ring-1 ring-gray-100">加载工具策略中…</div>
      ) : (
        <div className="space-y-4">
          {/* profile 选择 */}
          <div className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
            <div className="flex flex-wrap items-center gap-3">
              <label className="text-sm font-medium text-gray-700">工具预设</label>
              <select
                value={profile}
                onChange={(e) => setProfile(e.target.value)}
                className="rounded-lg border border-gray-200 px-3 py-2 text-sm"
              >
                {PROFILE_OPTS.map((o) => (
                  <option key={o.v} value={o.v}>{o.label}</option>
                ))}
              </select>
              {curOpt && <span className="text-xs text-gray-400">{curOpt.hint}</span>}
            </div>

            {/* 工具清单：分组卡片 + 描述（2026-12-01 改版） */}
            <div className="mt-4">
              <div className="mb-2 flex flex-wrap items-center gap-3">
                <span className="text-sm font-medium text-gray-700">
                  {isCustom ? "白名单工具（勾选可用）" : "工具清单"}
                </span>
                <span className="text-xs text-gray-400">
                  {isCustom
                    ? `已选 ${allow.size} 项`
                    : `当前预设 ${presetIds.size} 项 / 全部 ${allTools.length} 项`}
                  {` · 共 ${catalog?.sections.length ?? 0} 组，显示 ${shownCount} 项`}
                </span>
                <input
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                  placeholder="搜索名称 / 用途 / id"
                  className="w-56 rounded-lg border border-gray-200 px-3 py-1.5 text-xs"
                />
                {!isCustom && (
                  <label className="flex items-center gap-1.5 text-xs text-gray-600">
                    <input type="checkbox" checked={onlyPreset} onChange={(e) => setOnlyPreset(e.target.checked)} />
                    仅看当前预设内
                  </label>
                )}
              </div>

              {catalogErr ? (
                <div className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-700">
                  工具目录加载失败：{catalogErr}（需任一容器在线）
                </div>
              ) : !catalog ? (
                <div className="rounded-lg bg-gray-50 px-3 py-2 text-xs text-gray-400">工具目录加载中…</div>
              ) : (
                <div className="max-h-[520px] space-y-2 overflow-y-auto pr-1">
                  {sections.map((s) => {
                    const isCollapsed = collapsed.has(s.id);
                    return (
                      <div key={s.id} className="rounded-xl border border-gray-100">
                        <button
                          type="button"
                          onClick={() => toggleCollapse(s.id)}
                          className="flex w-full items-center justify-between gap-3 rounded-t-xl bg-gray-50/70 px-3 py-2 text-left hover:bg-gray-100"
                        >
                          <span className="flex items-center gap-2">
                            <span className="text-xs text-gray-400">{isCollapsed ? "▸" : "▾"}</span>
                            <span className="text-sm font-medium text-gray-700">{s.label}</span>
                            <span className="text-xs text-gray-400">
                              本组 {s.total} 项
                              {!isCustom && s.inPreset !== s.total ? ` · 预设内 ${s.inPreset}` : ""}
                            </span>
                          </span>
                          <span className="text-xs text-gray-400">{s.tools.length} 项显示</span>
                        </button>
                        {!isCollapsed && (
                          <div className="divide-y divide-gray-50">
                            {s.tools.map((t) => {
                              const inPreset = presetIds.has(t.id);
                              return (
                                <div key={t.id} className="flex items-start gap-3 px-3 py-2 hover:bg-gray-50/60">
                                  {isCustom && (
                                    <input
                                      type="checkbox"
                                      checked={allow.has(t.id)}
                                      onChange={() => toggleAllow(t.id)}
                                      className="mt-1"
                                    />
                                  )}
                                  <div className="min-w-0 flex-1">
                                    <div className="flex flex-wrap items-center gap-2">
                                      <span className="text-sm font-medium text-gray-800">{t.label || t.id}</span>
                                      <code className="rounded bg-gray-100 px-1.5 py-0.5 font-mono text-[11px] text-gray-500">{t.id}</code>
                                      {!isCustom && (
                                        <span
                                          className={`rounded px-1.5 py-0.5 text-[11px] ${
                                            inPreset ? "bg-emerald-50 text-emerald-600" : "bg-gray-100 text-gray-400"
                                          }`}
                                        >
                                          {inPreset ? "预设内" : "预设外"}
                                        </span>
                                      )}
                                    </div>
                                    {t.description ? (
                                      <p className="mt-0.5 text-xs leading-5 text-gray-500">{t.description}</p>
                                    ) : (
                                      <p className="mt-0.5 text-xs text-gray-300">（该工具未提供描述）</p>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                  {sections.length === 0 && (
                    <div className="rounded-lg bg-gray-50 px-3 py-6 text-center text-xs text-gray-400">
                      {q.trim() ? "没有匹配的工具（可取消「仅看当前预设内」再搜）" : "当前预设未包含工具"}
                    </div>
                  )}
                </div>
              )}
              <p className="mt-2 text-xs text-gray-400">
                清单与描述来自容器内置 tool-catalog（随镜像版本一致）；「预设外」工具可通过下方 alsoAllow 追加放行。
              </p>
            </div>
          </div>

          {/* 细粒度 + 联网 */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <div className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
              <label className="mb-1 block text-sm font-medium text-gray-700">额外放行 alsoAllow（预设外补充）</label>
              <input
                value={alsoAllow}
                onChange={(e) => setAlsoAllow(e.target.value)}
                placeholder="如 exec, process"
                className="mb-3 w-full rounded-lg border border-gray-200 px-3 py-2 font-mono text-xs"
              />
              <label className="mb-1 block text-sm font-medium text-gray-700">显式拒绝 deny（优先于预设/放行）</label>
              <input
                value={deny}
                onChange={(e) => setDeny(e.target.value)}
                placeholder="如 process"
                className="w-full rounded-lg border border-gray-200 px-3 py-2 font-mono text-xs"
              />
              <p className="mt-2 text-xs text-gray-400">逗号分隔；留空 = 不写对应字段。</p>
            </div>
            <div className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
              <label className="mb-1 block text-sm font-medium text-gray-700">联网搜索 web.search</label>
              <select value={webSearch} onChange={(e) => setWebSearch(e.target.value)} className="mb-3 w-full rounded-lg border border-gray-200 px-3 py-2 text-sm">
                <option value="unset">未设置（运行时默认）</option>
                <option value="on">启用</option>
                <option value="off">禁用</option>
              </select>
              <label className="mb-1 block text-sm font-medium text-gray-700">联网抓取 web.fetch</label>
              <select value={webFetch} onChange={(e) => setWebFetch(e.target.value)} className="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm">
                <option value="unset">未设置（运行时默认）</option>
                <option value="on">启用</option>
                <option value="off">禁用</option>
              </select>
            </div>
          </div>

          <div className="flex items-center justify-end gap-3">
            <span className="text-xs text-gray-400">{isAll ? "保存 = 写入统一模板（下发在「配置同步」页）" : "保存 = 仅当前租户"}</span>
            <button
              disabled={saving}
              onClick={save}
              className="rounded-lg bg-blue-600 px-5 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
            >
              {saving ? "保存中…" : isAll ? "保存为统一模板" : "保存工具策略"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
