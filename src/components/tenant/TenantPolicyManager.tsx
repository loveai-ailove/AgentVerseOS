"use client";

import { useCallback, useEffect, useState } from "react";
import { adminFetch } from "@/lib/tenant/api-client";

interface TenantSync {
  id: string;
  label: string;
  status: string;
  synced: boolean;
  syncedAt: string | null;
}
interface PolicyData {
  policy: {
    toolPolicy: { profile: string | null; alsoAllow: string[]; deny: string[]; allow: string[] };
    webSearchEnabled: boolean | null;
    webFetchEnabled: boolean | null;
    plugins: Record<string, boolean>;
    skills: Record<string, boolean>;
    mcp: Record<string, unknown>;
  } | null;
  hash: string | null;
  updatedAt: string | null;
  tenants: TenantSync[];
}

const PROFILE_LABEL: Record<string, string> = {
  minimal: "Minimal 最小",
  coding: "Coding 编码",
  messaging: "Messaging 消息",
  full: "Full 完整",
};

/**
 * 统一策略（2026-11-27）
 * 管理端"所有租户"保存的唯一真相源：
 * - 各配置页（工具/插件/技能/MCP/容器配置）在「所有租户」模式下写入并同步到这里
 * - 本页展示全局策略摘要 + 各租户同步状态，可一键重新下发
 */
export function TenantPolicyManager() {
  const [data, setData] = useState<PolicyData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [restarting, setRestarting] = useState(false);
  const [restartMode, setRestartMode] = useState<"if-running" | "always">("if-running");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const d = await adminFetch<PolicyData>("/api/admin/tenants/policy");
      setData(d);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const reapply = async () => {
    if (!data?.policy) return;
    if (!confirm(`将把当前统一策略重新下发到全部 ${data.tenants.length} 个租户（MCP 为整体替换）？`)) return;
    setRestarting(true);
    setError("");
    setMsg("");
    try {
      const d = await adminFetch<{ applied: string[]; failed: Array<{ id: string; error: string }> }>(
        "/api/admin/tenants/policy",
        {
          body: { policy: data.policy, tenantIds: [], restart: restartMode },
        },
      );
      setMsg(`重新下发完成：成功 ${d.applied.length}，失败 ${d.failed.length}${d.failed.length ? `（${d.failed.map((f) => `${f.id}: ${f.error}`).join("；")}` : ""}`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRestarting(false);
    }
  };

  if (loading && !data) {
    return <div className="rounded-2xl bg-white p-10 text-center text-sm text-gray-400 shadow-sm ring-1 ring-gray-100">加载中…</div>;
  }
  const p = data?.policy ?? null;
  const syncedCount = data?.tenants.filter((t) => t.synced).length ?? 0;

  return (
    <div className="space-y-4">
      {error && <div className="rounded-lg bg-red-50 px-4 py-2 text-sm text-red-600">{error}</div>}
      {msg && <div className="rounded-lg bg-emerald-50 px-4 py-2 text-sm text-emerald-700">{msg}</div>}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-gray-800">统一策略</h2>
          <p className="mt-0.5 text-xs text-gray-400">
            「所有租户」模式保存的唯一真相源。各配置页（工具 / 插件 / 技能 / MCP / 容器配置）在「所有租户」模式下写入这里并同步到全部容器。
          </p>
        </div>
        <button
          disabled={loading || restarting}
          onClick={() => load()}
          className="rounded-lg bg-gray-100 px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-200 disabled:opacity-50"
        >
          刷新
        </button>
      </div>

      {/* 策略摘要 */}
      <div className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
        {!p ? (
          <div className="py-6 text-center text-sm text-gray-400">
            统一策略尚未建立。到任一配置页选择「所有租户」并保存，即自动从模板租户播种基线。
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex flex-wrap gap-x-6 gap-y-2 text-xs text-gray-600">
              <span>
                工具预设：
                <b>{p.toolPolicy.profile ? PROFILE_LABEL[p.toolPolicy.profile] ?? p.toolPolicy.profile : p.toolPolicy.allow.length ? `自定义白名单（${p.toolPolicy.allow.length} 项）` : "默认（不限制）"}</b>
                {p.toolPolicy.alsoAllow.length > 0 && <span className="text-gray-400"> +alsoAllow {p.toolPolicy.alsoAllow.join(",")}</span>}
                {p.toolPolicy.deny.length > 0 && <span className="text-red-400"> deny {p.toolPolicy.deny.join(",")}</span>}
              </span>
              <span>
                联网搜索：<b>{p.webSearchEnabled === null ? "未设置" : p.webSearchEnabled ? "启用" : "禁用"}</b>
              </span>
              <span>
                联网抓取：<b>{p.webFetchEnabled === null ? "未设置" : p.webFetchEnabled ? "启用" : "禁用"}</b>
              </span>
              <span>
                插件开关：<b>{Object.keys(p.plugins).length}</b> 项（启用 {Object.values(p.plugins).filter(Boolean).length}）
              </span>
              <span>
                技能开关：<b>{Object.keys(p.skills).length}</b> 项（启用 {Object.values(p.skills).filter(Boolean).length}）
              </span>
              <span>
                MCP server：<b>{Object.keys(p.mcp).length}</b> 个
              </span>
            </div>
            <div className="flex items-center justify-between border-t border-gray-100 pt-3 text-xs text-gray-400">
              <span className="font-mono" title={data?.hash ?? ""}>
                hash: {(data?.hash ?? "").slice(0, 16)}… · 更新 {data?.updatedAt ? new Date(data.updatedAt).toLocaleString("zh-CN") : "-"}
              </span>
              <span>
                同步状态：<b className={syncedCount === (data?.tenants.length ?? 0) ? "text-emerald-600" : "text-amber-600"}>
                  {syncedCount}/{data?.tenants.length ?? 0}
                </b>
              </span>
            </div>
          </div>
        )}
      </div>

      {/* 各租户同步状态 */}
      <div className="rounded-2xl bg-white shadow-sm ring-1 ring-gray-100">
        <div className="flex items-center justify-between border-b border-gray-100 px-4 py-3">
          <span className="text-xs text-gray-400">各租户同步状态（hash 一致 = 已同步当前策略）</span>
          <div className="flex items-center gap-2">
            <select
              value={restartMode}
              onChange={(e) => setRestartMode(e.target.value as "if-running" | "always")}
              className="rounded-lg border border-gray-200 px-2 py-1.5 text-xs"
            >
              <option value="if-running">仅运行中重启</option>
              <option value="always">强制重启</option>
            </select>
            <button
              disabled={!p || restarting}
              onClick={reapply}
              className="rounded-lg bg-blue-600 px-4 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
            >
              {restarting ? "下发中…" : "重新下发到全部租户"}
            </button>
          </div>
        </div>
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b border-gray-100 text-xs text-gray-400">
              <th className="px-4 py-2 font-medium">租户</th>
              <th className="px-4 py-2 font-medium">状态</th>
              <th className="px-4 py-2 text-right font-medium">策略同步</th>
            </tr>
          </thead>
          <tbody>
            {(data?.tenants ?? []).map((t) => (
              <tr key={t.id} className="border-b border-gray-50 hover:bg-gray-50/50">
                <td className="px-4 py-2.5">
                  <span className="font-medium text-gray-800">{t.label || t.id}</span>
                  <span className="ml-2 font-mono text-xs text-gray-400">{t.id}</span>
                </td>
                <td className="px-4 py-2.5 text-xs text-gray-500">{t.status}</td>
                <td className="px-4 py-2.5 text-right">
                  {t.synced ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-xs text-emerald-600">
                      已同步{t.syncedAt ? ` · ${new Date(t.syncedAt).toLocaleString("zh-CN")}` : ""}
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-xs text-amber-600">
                      不一致（点右上「重新下发」修复）
                    </span>
                  )}
                </td>
              </tr>
            ))}
            {data && data.tenants.length === 0 && (
              <tr>
                <td colSpan={3} className="px-4 py-10 text-center text-sm text-gray-400">
                  暂无租户
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <p className="text-xs text-gray-400">
        说明：统一策略覆盖工具预设/alsoAllow/deny、联网搜索/抓取开关、插件与技能开关、MCP server 列表；
        人设、身份、主模型属于单租户个性化配置，不在统一策略内。MCP 下发为整体替换（各租户 MCP 会被对齐为策略中的列表）。
      </p>
    </div>
  );
}
