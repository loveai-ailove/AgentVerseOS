"use client";

import { useCallback, useEffect, useState } from "react";
import { Modal } from "@/components/ui/Modal";
import { adminFetch } from "@/lib/tenant/api-client";
import { ALL_TENANTS, TenantSelector, templateTenant, type TenantOpt } from "./TenantSelector";
import { TenantToolsPanel } from "./TenantToolsPanel";

interface Item {
  id?: string;
  name: string;
  description: string;
  version?: string;
  source?: string;
  trust?: string;
  emoji?: string;
  bundled?: boolean;
  eligible?: boolean;
  enabled: boolean;
  hasConfig?: boolean;
}
interface HubItem {
  name: string;
  displayName: string;
  summary: string;
  version: string;
  owner: string;
  kind: "plugin" | "skill";
  spec: string;
}

const PAGE_SIZE = 10;
type Kind = "tools" | "plugins" | "skills";
type View = "installed" | "hub";

export function TenantExtensionManager() {
  const [tenants, setTenants] = useState<TenantOpt[]>([]);
  // 2026-11-27：默认「所有租户」（保存 = 统一策略同步全部容器）
  const [tenant, setTenant] = useState<string>(ALL_TENANTS);
  const [kind, setKind] = useState<Kind>("tools");
  const [view, setView] = useState<View>("installed");
  const [policyBase, setPolicyBase] = useState<Record<string, any> | null>(null); // 已有统一策略（保存时其余段保持不变）
  const [policyMap, setPolicyMap] = useState<Record<string, boolean>>({}); // 「所有租户」模式：当前 kind 的开关状态
  const [policyDirty, setPolicyDirty] = useState(false);
  const [policySaving, setPolicySaving] = useState(false);

  const [items, setItems] = useState<Item[]>([]);
  const [running, setRunning] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(false);
  const [starting, setStarting] = useState(false);
  const [q, setQ] = useState("");
  const [onlyDisabled, setOnlyDisabled] = useState(false);
  const [page, setPage] = useState(1);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState<string | null>(null);

  // 广场
  const [hubQ, setHubQ] = useState("");
  const [hubItems, setHubItems] = useState<HubItem[]>([]);
  const [hubLoading, setHubLoading] = useState(false);
  const [hubSearched, setHubSearched] = useState(false);
  const [hubErr, setHubErr] = useState("");

  // 配置编辑
  const [configItem, setConfigItem] = useState<Item | null>(null);
  const [configText, setConfigText] = useState("{}");
  const [configLoading, setConfigLoading] = useState(false);
  const [configSaving, setConfigSaving] = useState(false);
  const [configErr, setConfigErr] = useState("");

  useEffect(() => {
    (async () => {
      try {
        const d = await adminFetch<{ tenants: TenantOpt[] }>("/api/admin/tenants");
        setTenants(d.tenants);
        // 默认保持「所有租户」（ALL_TENANTS）
      } catch (e) {
        setError((e as Error).message);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const isAll = tenant === ALL_TENANTS;
  const tpl = templateTenant(tenants);
  const effTenant = isAll ? tpl?.id ?? "" : tenant;

  const load = useCallback(async (id: string, k: Kind) => {
    if (!id || k === "tools") return;
    setLoading(true);
    setError("");
    setMsg("");
    try {
      const d = await adminFetch<{ running: boolean; items: Item[] }>(
        `/api/admin/tenants/extensions?tenant=${encodeURIComponent(id)}&kind=${k}`,
      );
      setRunning(d.running);
      setItems(d.items);
    } catch (e) {
      setError((e as Error).message);
      setRunning(null);
      setItems([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (view === "installed" && kind !== "tools") {
      void load(effTenant, kind);
    }
  }, [effTenant, kind, view, load]);

  // 「所有租户」模式：加载已有统一策略（保存时合并，不动其余段）
  useEffect(() => {
    if (!isAll || kind === "tools") return;
    let cancelled = false;
    (async () => {
      try {
        const d = await adminFetch<{ policy: Record<string, any> | null }>("/api/admin/tenants/policy");
        if (!cancelled) {
          setPolicyBase(d.policy);
          setPolicyDirty(false);
        }
      } catch {
        if (!cancelled) setPolicyBase(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isAll, kind]);

  // 「所有租户」模式：开关图 = 已有策略 ∪ 模板租户清单（未入策略的条目用模板值）
  useEffect(() => {
    if (!isAll || kind === "tools") return;
    const base = (policyBase ? (kind === "plugins" ? policyBase.plugins : policyBase.skills) : {}) as Record<string, boolean>;
    const map: Record<string, boolean> = { ...base };
    for (const it of items) {
      const id = kind === "skills" ? it.name : it.id || it.name;
      if (!(id in map)) map[id] = it.enabled;
    }
    setPolicyMap(map);
  }, [isAll, kind, items, policyBase]);

  // 切换租户/类型时清空广场结果
  useEffect(() => {
    setHubItems([]);
    setHubSearched(false);
    setHubErr("");
  }, [tenant, kind]);

  const toggle = async (item: Item) => {
    const id = kind === "skills" ? item.name : item.id || item.name;
    if (isAll) {
      // 「所有租户」模式：只改本地策略图，点「保存并同步所有租户」统一下发
      const cur = policyMap[id] ?? item.enabled;
      setPolicyMap((prev) => ({ ...prev, [id]: !cur }));
      setPolicyDirty(true);
      setMsg(`「${item.name}」已${cur ? "设为禁用" : "设为启用"}（本地待下发），点「保存并同步所有租户」生效`);
      return;
    }
    setBusy(id);
    setError("");
    setMsg("");
    try {
      const d = await adminFetch<{ status?: string; failed?: Array<{ error: string }> }>(
        "/api/admin/tenants/extensions",
        { body: { tenant, kind, id, enabled: !item.enabled, restart: "if-running" } },
      );
      if (d.failed && d.failed.length) throw new Error(d.failed[0].error);
      setItems((prev) =>
        prev.map((x) => (kind === "skills" ? x.name : x.id || x.name) === id ? { ...x, enabled: !item.enabled } : x),
      );
      setMsg(`${kind === "skills" ? "技能" : "插件"} ${id} 已${item.enabled ? "禁用" : "启用"}，已保存`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const startContainer = async () => {
    setStarting(true);
    setError("");
    setMsg("启动容器中（首次可能需 1-2 分钟）…");
    try {
      const d = await adminFetch<{ status: string }>("/api/admin/tenants", {
        body: { tenantId: effTenant, action: "start" },
      });
      setMsg(`容器操作结果：${d.status}，重新加载清单…`);
      await load(effTenant, kind);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setStarting(false);
    }
  };

  const bulkApply = async (item: Item) => {
    if (!confirm(`将 ${kind === "skills" ? "技能" : "插件"} ${item.name} 设为「${item.enabled ? "禁用" : "启用"}」并应用到全部 ${tenants.length} 个租户？`)) return;
    const id = kind === "skills" ? item.name : item.id || item.name;
    setBusy(id);
    setError("");
    setMsg("");
    try {
      // 走统一策略（与「所有租户」模式同源，保持各租户与策略 hash 一致）
      const base = (policyBase ? (kind === "plugins" ? policyBase.plugins : policyBase.skills) : {}) as Record<string, boolean>;
      const map: Record<string, boolean> = { ...base };
      for (const it of items) {
        const iid = kind === "skills" ? it.name : it.id || it.name;
        if (!(iid in map)) map[iid] = it.enabled;
      }
      map[id] = !item.enabled;
      const d = await doPostPolicy(map);
      setPolicyDirty(false);
      setMsg(
        `批量完成：成功 ${d.applied.length}，失败 ${d.failed.length}` +
          (d.failed.length ? `（${d.failed.map((f) => `${f.id}: ${f.error}`).join("；")}` : ""),
      );
      setItems((prev) =>
        prev.map((x) => (kind === "skills" ? x.name : x.id || x.name) === id ? { ...x, enabled: !item.enabled } : x),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  // 把当前 kind 的完整开关图（已有策略 ∪ 清单）下发为统一策略
  const doPostPolicy = async (map: Record<string, boolean>): Promise<{ applied: string[]; failed: Array<{ id: string; error: string }> }> => {
    const ex = policyBase ?? {};
    const policy = {
      toolPolicy: ex.toolPolicy ?? { profile: null, alsoAllow: [], deny: [], allow: [] },
      webSearchEnabled: ex.webSearchEnabled ?? null,
      webFetchEnabled: ex.webFetchEnabled ?? null,
      plugins: kind === "plugins" ? map : ((ex.plugins ?? {}) as Record<string, boolean>),
      skills: kind === "skills" ? map : ((ex.skills ?? {}) as Record<string, boolean>),
      mcp: (ex.mcp ?? {}) as Record<string, any>,
    };
    const d = await adminFetch<{ applied: string[]; failed: Array<{ id: string; error: string }> }>(
      "/api/admin/tenants/policy",
      {
        body: { policy, seedFrom: effTenant, tenantIds: [], restart: "if-running" },
      },
    );
    setPolicyBase(policy);
    return d;
  };

  // 「所有租户」模式：统一策略下发（只改当前 kind 段，其余段保留现有策略；无策略则从模板租户播种）
  const savePolicy = async () => {
    if (!effTenant) return;
    if (
      !confirm(
        `将把${kind === "plugins" ? "插件" : "技能"}开关（${Object.keys(policyMap).length} 项）写入统一策略，并同步到全部 ${tenants.length} 个容器？`,
      )
    )
      return;
    setPolicySaving(true);
    setError("");
    setMsg("");
    try {
      const d = await doPostPolicy(policyMap);
      setPolicyDirty(false);
      setMsg(
        `统一策略已同步：成功 ${d.applied.length}，失败 ${d.failed.length}` +
          (d.failed.length ? `（${d.failed.map((f) => `${f.id}: ${f.error}`).join("；")}` : ""),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPolicySaving(false);
    }
  };

  // ---------- 广场 ----------
  const searchHub = async (qq?: string) => {
    const query = (qq ?? hubQ).trim();
    setHubLoading(true);
    setHubErr("");
    setHubSearched(true);
    try {
      const d = await adminFetch<{ items: HubItem[]; running?: boolean; error?: string }>(
        `/api/admin/tenants/hub?tenant=${encodeURIComponent(effTenant)}&kind=${kind === "skills" ? "skills" : "plugins"}${query ? `&q=${encodeURIComponent(query)}` : ""}`,
      );
      if (d.running === false) throw new Error("CONTAINER_NOT_RUNNING");
      if (d.error) throw new Error(d.error);
      setHubItems(d.items || []);
    } catch (e) {
      const m = (e as Error).message;
      if (m === "CONTAINER_NOT_RUNNING") {
        setHubErr("容器当前休眠，广场搜索需要容器在线。请先在「容器列表」启动该容器。");
      } else {
        setHubErr(m);
      }
      setHubItems([]);
    } finally {
      setHubLoading(false);
    }
  };

  const installFromHub = async (item: HubItem) => {
    if (!confirm(`从 ClawHub 安装${kind === "skills" ? "技能" : "插件"} ${item.displayName}（${item.spec}）到 ${effTenant}？\n${kind === "skills" ? "技能安装后即时生效。" : "插件安装后会重启容器生效。"}`)) return;
    setBusy("hub:" + item.spec);
    setError("");
    setMsg(`正在安装 ${item.displayName} …（安装+校验可能需要 1-2 分钟）`);
    try {
      await adminFetch("/api/admin/tenants/hub", {
        body: { tenant: effTenant, action: "install", kind: kind === "skills" ? "skills" : "plugins", spec: item.spec },
      });
      setMsg(`${kind === "skills" ? "技能" : "插件"} ${item.displayName} 安装完成`);
      await load(effTenant, kind);
    } catch (e) {
      setMsg("");
      setError(`安装失败：${(e as Error).message}`);
    } finally {
      setBusy(null);
    }
  };

  const uninstall = async (item: Item) => {
    const id = kind === "skills" ? item.name : item.id || item.name;
    if (!confirm(`从 ${tenant} 卸载${kind === "skills" ? "技能" : "插件"} ${item.name}（${id}）？\n${kind === "skills" ? "将删除容器内的技能目录（不可恢复）。" : "插件卸载后会重启容器。"}`)) return;
    setBusy("un:" + id);
    setError("");
    setMsg(`正在卸载 ${item.name} …`);
    try {
      await adminFetch("/api/admin/tenants/hub", {
        body: { tenant: effTenant, action: "uninstall", kind: kind === "skills" ? "skills" : "plugins", id },
      });
      setMsg(`${kind === "skills" ? "技能" : "插件"} ${item.name} 已卸载`);
      setItems((prev) => prev.filter((x) => (kind === "skills" ? x.name : x.id || x.name) !== id));
    } catch (e) {
      setMsg("");
      setError(`卸载失败：${(e as Error).message}`);
    } finally {
      setBusy(null);
    }
  };

  // ---------- 配置编辑 ----------
  const openConfig = async (item: Item) => {
    const id = kind === "skills" ? item.name : item.id || item.name;
    setConfigItem(item);
    setConfigLoading(true);
    setConfigErr("");
    setConfigText("{}");
    try {
      const d = await adminFetch<{ config: Record<string, unknown> }>(
        `/api/admin/tenants/extensions?tenant=${encodeURIComponent(effTenant)}&kind=${kind === "skills" ? "skills" : "plugins"}&id=${encodeURIComponent(id)}&what=config`,
      );
      setConfigText(JSON.stringify(d.config ?? {}, null, 2));
    } catch (e) {
      setConfigErr((e as Error).message);
    } finally {
      setConfigLoading(false);
    }
  };

  const saveConfig = async () => {
    if (!configItem) return;
    let obj: unknown;
    try {
      obj = configText.trim() ? JSON.parse(configText) : null;
    } catch {
      setConfigErr("JSON 格式错误，请检查");
      return;
    }
    const id = kind === "skills" ? configItem.name : configItem.id || configItem.name;
    setConfigSaving(true);
    setConfigErr("");
    try {
      const d = await adminFetch<{ status: string }>("/api/admin/tenants/extensions", {
        body: { tenant: effTenant, kind, id, config: obj, restart: "if-running" },
      });
      setMsg(`配置已保存：${d.status}`);
      setConfigItem(null);
    } catch (e) {
      setConfigErr((e as Error).message);
    } finally {
      setConfigSaving(false);
    }
  };

  const filtered = items.filter((x) => {
    if (onlyDisabled && x.enabled) return false;
    if (!q) return true;
    const s = q.toLowerCase();
    return (
      x.name.toLowerCase().includes(s) ||
      (x.id || "").toLowerCase().includes(s) ||
      x.description.toLowerCase().includes(s)
    );
  });
  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const curPage = Math.min(page, totalPages);
  const paged = filtered.slice((curPage - 1) * PAGE_SIZE, curPage * PAGE_SIZE);

  const kindLabel = kind === "skills" ? "技能" : kind === "plugins" ? "插件" : "工具";

  return (
    <div className="space-y-4">
      {error && <div className="rounded-lg bg-red-50 px-4 py-2 text-sm text-red-600">{error}</div>}
      {msg && <div className="rounded-lg bg-emerald-50 px-4 py-2 text-sm text-emerald-700">{msg}</div>}

      <div className="flex flex-wrap items-center gap-3">
        <label className="text-sm font-medium text-gray-700">租户</label>
        <TenantSelector tenants={tenants} value={tenant} onChange={setTenant} />
        <div className="flex overflow-hidden rounded-lg border border-gray-200">
          {(["tools", "plugins", "skills"] as const).map((k) => (
            <button
              key={k}
              onClick={() => setKind(k)}
              className={`px-4 py-2 text-sm font-medium ${
                kind === k ? "bg-blue-600 text-white" : "bg-white text-gray-600 hover:bg-gray-50"
              }`}
            >
              {k === "plugins" ? "插件" : k === "skills" ? "技能" : "工具"}
            </button>
          ))}
        </div>
        {kind !== "tools" && (
          <div className="flex overflow-hidden rounded-lg border border-gray-200">
            {(["installed", "hub"] as const).map((v) => (
              <button
                key={v}
                disabled={v === "hub" && isAll}
                title={v === "hub" && isAll ? "广场安装/卸载需选择具体租户" : undefined}
                onClick={() => setView(v)}
                className={`px-4 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-40 ${
                  view === v ? "bg-indigo-600 text-white" : "bg-white text-gray-600 hover:bg-gray-50"
                }`}
              >
                {v === "installed" ? "已安装" : "广场"}
              </button>
            ))}
          </div>
        )}
        {view === "installed" && kind !== "tools" && (
          <>
            <input
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
                setPage(1);
              }}
              placeholder="搜索名称 / 描述"
              className="w-48 rounded-lg border border-gray-200 px-3 py-2 text-sm"
            />
            <label className="flex items-center gap-1.5 text-xs text-gray-600">
              <input type="checkbox" checked={onlyDisabled} onChange={(e) => setOnlyDisabled(e.target.checked)} />
              只看已禁用
            </label>
            <button
              disabled={loading || !effTenant}
              onClick={() => load(effTenant, kind)}
              className="rounded-lg bg-gray-100 px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-200 disabled:opacity-50"
            >
              刷新
            </button>
          </>
        )}
      </div>

      {isAll && kind !== "tools" && (
        <div className="rounded-xl border border-blue-100 bg-blue-50/60 px-4 py-2.5 text-xs text-blue-800">
          「所有租户」模式：开关变更先记录在本地，点「保存并同步所有租户」写入统一策略并下发全部 {tenants.length} 个容器。
          {tpl ? `清单展示 ${tpl.id} 作为模板参考。` : "暂无租户。"}广场安装/卸载、单条配置编辑需选择具体租户。
        </div>
      )}
      {isAll && kind !== "tools" && (
        <div className="flex items-center justify-between rounded-xl border border-gray-200 bg-white px-4 py-2.5 shadow-sm">
          <span className="text-xs text-gray-500">
            {policyDirty ? "有未下发的开关变更" : "开关状态与统一策略一致（无未下发变更）"}
            {policyBase ? " · 统一策略已存在" : " · 统一策略尚未建立（首次保存将从模板租户播种基线）"}
          </span>
          <button
            disabled={policySaving || !effTenant || !policyDirty}
            onClick={savePolicy}
            className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
          >
            {policySaving ? "同步中…" : "保存并同步所有租户"}
          </button>
        </div>
      )}

      {/* ---------- 工具（并入本页统一管理） ---------- */}
      {kind === "tools" && (
        <TenantToolsPanel tenantId={effTenant} isAll={isAll} templateId={effTenant} restart="if-running" />
      )}

      {running === false && view === "installed" && kind !== "tools" && (
        <div className="flex items-center justify-between rounded-xl border border-amber-200 bg-amber-50 px-4 py-3">
          <span className="text-sm text-amber-800">
            容器当前未运行（休眠中），清单需要容器在线才能获取。配置类开关对休眠租户仍可保存（下次启动生效）。
          </span>
          <button
            onClick={startContainer}
            disabled={starting}
            className="rounded-lg bg-amber-500 px-4 py-2 text-sm font-medium text-white hover:bg-amber-600 disabled:opacity-50"
          >
            {starting ? "启动中…" : "启动容器"}
          </button>
        </div>
      )}

      {/* ---------- 已安装 ---------- */}
      {view === "installed" && kind !== "tools" && (
        <div className="rounded-2xl bg-white shadow-sm ring-1 ring-gray-100">
          <div className="border-b border-gray-100 px-4 py-3 text-xs text-gray-400">
            {loading
              ? "加载清单中…"
              : `共 ${items.length} 项，显示 ${filtered.length} 项（已启用 ${items.filter((x) => x.enabled).length}）`}
          </div>
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-gray-100 text-xs text-gray-400">
                <th className="px-4 py-2 font-medium">名称</th>
                <th className="hidden px-4 py-2 font-medium lg:table-cell">描述</th>
                <th className="hidden px-4 py-2 font-medium md:table-cell">来源</th>
                <th className="px-4 py-2 text-right font-medium">状态</th>
                <th className="px-4 py-2 text-right font-medium">操作</th>
              </tr>
            </thead>
            <tbody>
              {paged.map((x) => {
                const id = kind === "skills" ? x.name : x.id || x.name;
                const enabled = isAll ? (policyMap[id] ?? x.enabled) : x.enabled;
                return (
                  <tr key={id} className="border-b border-gray-50 hover:bg-gray-50/50">
                    <td className="px-4 py-2.5">
                      <div className="flex items-center gap-2">
                        {x.emoji && <span>{x.emoji}</span>}
                        <div>
                          <div className="font-medium text-gray-800">{x.name}</div>
                          <div className="font-mono text-xs text-gray-400">
                            {x.id && x.id !== x.name ? x.id : ""} {x.version ? `· v${x.version}` : ""}
                          </div>
                        </div>
                        {kind === "skills" && x.eligible === false && (
                          <span className="rounded bg-gray-100 px-1.5 py-0.5 text-xs text-gray-500" title="依赖缺失（缺 CLI/API Key 等），暂不可用">
                            依赖未就绪
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="hidden max-w-md px-4 py-2.5 lg:table-cell">
                      <span className="line-clamp-2 text-xs text-gray-500">{x.description}</span>
                    </td>
                    <td className="hidden px-4 py-2.5 md:table-cell">
                      <span className="font-mono text-xs text-gray-400">
                        {x.trust || (x.bundled ? "bundled" : "") || (x.source || "").split("/").slice(-2).join("/")}
                      </span>
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      <button
                        disabled={busy === id}
                        onClick={() => toggle(x)}
                        className={`relative h-5 w-9 rounded-full transition-colors ${
                          enabled ? "bg-emerald-500" : "bg-gray-300"
                        } disabled:opacity-50`}
                        title={isAll ? "修改后点「保存并同步所有租户」下发" : enabled ? "点击禁用" : "点击启用"}
                      >
                        <span
                          className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-all ${
                            enabled ? "left-[18px]" : "left-0.5"
                          }`}
                        />
                      </button>
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      <div className="flex items-center justify-end gap-2 whitespace-nowrap">
                        {!isAll && (
                          <button
                            disabled={busy === id}
                            onClick={() => openConfig(x)}
                            className="text-xs text-indigo-600 hover:underline disabled:opacity-50"
                            title={kind === "skills" ? "编辑技能条目（skills.entries）" : "编辑插件配置段（plugins.entries.config）"}
                          >
                            配置
                          </button>
                        )}
                        {!isAll && (
                          <button
                            disabled={busy === id}
                            onClick={() => bulkApply(x)}
                            className="text-xs text-blue-600 hover:underline disabled:opacity-50"
                          >
                            全部应用
                          </button>
                        )}
                        {!isAll && (
                          <button
                            disabled={busy === id}
                            onClick={() => uninstall(x)}
                            className="text-xs text-red-600 hover:underline disabled:opacity-50"
                          >
                            卸载
                          </button>
                        )}
                        {isAll && <span className="text-xs text-gray-300">选具体租户可配置/卸载</span>}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {!loading && filtered.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-4 py-10 text-center text-sm text-gray-400">
                    没有匹配的{kindLabel}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          {filtered.length > PAGE_SIZE && (
            <div className="flex items-center justify-between border-t border-gray-100 px-4 py-2 text-sm text-gray-500">
              <span>
                第 {curPage} / {totalPages} 页
              </span>
              <div className="flex gap-2">
                <button
                  disabled={curPage <= 1}
                  onClick={() => setPage(curPage - 1)}
                  className="rounded-lg bg-white px-3 py-1 ring-1 ring-gray-200 hover:bg-gray-50 disabled:opacity-40"
                >
                  上一页
                </button>
                <button
                  disabled={curPage >= totalPages}
                  onClick={() => setPage(curPage + 1)}
                  className="rounded-lg bg-white px-3 py-1 ring-1 ring-gray-200 hover:bg-gray-50 disabled:opacity-40"
                >
                  下一页
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ---------- 广场 ---------- */}
      {view === "hub" && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <input
              value={hubQ}
              onChange={(e) => setHubQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void searchHub();
              }}
              placeholder={`搜索 ${kindLabel}（留空 = 热门列表）`}
              className="w-72 rounded-lg border border-gray-200 px-3 py-2 text-sm"
            />
            <button
              disabled={hubLoading || !effTenant}
              onClick={() => searchHub()}
              className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {hubLoading ? "搜索中…" : "搜索"}
            </button>
            <span className="text-xs text-gray-400">
              数据源 ClawHub（容器内 openclaw CLI），安装到当前租户容器
            </span>
          </div>

          {hubErr && <div className="rounded-lg bg-amber-50 px-4 py-2 text-sm text-amber-700">{hubErr}</div>}

          <div className="overflow-x-auto rounded-2xl bg-white shadow-sm ring-1 ring-gray-100">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-gray-100 text-xs text-gray-400">
                  <th className="px-4 py-2 font-medium">名称</th>
                  <th className="hidden px-4 py-2 font-medium lg:table-cell">简介</th>
                  <th className="hidden px-4 py-2 font-medium md:table-cell">作者</th>
                  <th className="px-4 py-2 font-medium">版本</th>
                  <th className="px-4 py-2 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody>
                {hubLoading && (
                  <tr>
                    <td colSpan={5} className="px-4 py-10 text-center text-gray-400">
                      搜索中…
                    </td>
                  </tr>
                )}
                {!hubLoading && hubSearched && hubItems.length === 0 && !hubErr && (
                  <tr>
                    <td colSpan={5} className="px-4 py-10 text-center text-sm text-gray-400">
                      没有匹配的{kindLabel}
                    </td>
                  </tr>
                )}
                {!hubLoading &&
                  !hubSearched &&
                  !hubErr && (
                    <tr>
                      <td colSpan={5} className="px-4 py-10 text-center text-sm text-gray-400">
                        输入关键词搜索，或留空查看热门{kindLabel}
                      </td>
                    </tr>
                  )}
                {hubItems.map((x) => (
                  <tr key={x.spec} className="border-b border-gray-50 hover:bg-gray-50/50">
                    <td className="px-4 py-2.5">
                      <div className="font-medium text-gray-800">{x.displayName}</div>
                      <div className="font-mono text-xs text-gray-400">{x.spec}</div>
                    </td>
                    <td className="hidden max-w-md px-4 py-2.5 lg:table-cell">
                      <span className="line-clamp-2 text-xs text-gray-500">{x.summary}</span>
                    </td>
                    <td className="hidden px-4 py-2.5 font-mono text-xs text-gray-400 md:table-cell">{x.owner}</td>
                    <td className="px-4 py-2.5 text-xs text-gray-500">{x.version}</td>
                    <td className="px-4 py-2.5 text-right">
                      <button
                        disabled={busy === "hub:" + x.spec}
                        onClick={() => installFromHub(x)}
                        className="rounded-lg bg-emerald-50 px-3 py-1.5 text-xs font-medium text-emerald-600 hover:bg-emerald-100 disabled:opacity-50"
                      >
                        {busy === "hub:" + x.spec ? "安装中…" : "安装"}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <p className="text-xs text-gray-400">
        开关/配置写入租户 openclaw.json 的 plugins.entries / skills.entries（留 .pre-edit 备份）；「全部应用」串行下发到所有租户；
        广场安装走 ClawHub（容器内需在线）；{kindLabel === "插件" ? "插件安装/卸载后自动重启容器" : "技能卸载 = 删除容器内技能目录（不可恢复）"}。
      </p>

      {/* ---------- 配置编辑弹窗 ---------- */}
      <Modal
        open={!!configItem}
        onClose={() => setConfigItem(null)}
        title={`配置：${configItem?.name ?? ""}（${kind === "skills" ? "skills.entries" : "plugins.entries.config"}）`}
        maxWidth="max-w-3xl"
      >
        <div className="space-y-3">
          {configErr && <div className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{configErr}</div>}
          {configLoading ? (
            <div className="py-10 text-center text-sm text-gray-400">加载配置中…</div>
          ) : (
            <>
              <textarea
                value={configText}
                onChange={(e) => setConfigText(e.target.value)}
                spellCheck={false}
                className="block min-h-[280px] w-full resize-y rounded-lg border border-gray-200 bg-gray-50 p-3 font-mono text-xs leading-5 text-gray-800 focus:border-blue-400 focus:outline-none"
              />
              <p className="text-xs text-gray-400">
                JSON 格式；整体替换该段配置。留空对象 {} 或保存 null 表示删除配置段。
              </p>
              <div className="flex justify-end gap-2">
                <button
                  onClick={() => setConfigItem(null)}
                  className="rounded-lg bg-gray-100 px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-200"
                >
                  取消
                </button>
                <button
                  disabled={configSaving}
                  onClick={saveConfig}
                  className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                >
                  {configSaving ? "保存中…" : "保存配置"}
                </button>
              </div>
            </>
          )}
        </div>
      </Modal>
    </div>
  );
}
