"use client";

import { Fragment, useCallback, useEffect, useState } from "react";
import { adminFetch } from "@/lib/tenant/api-client";

interface ConfigDiff {
  file: string;
  path?: string;
  label: string;
  template: unknown;
  tenant: unknown;
}
interface TenantSyncStatus {
  tenantId: string;
  label: string;
  status: "synced" | "drifted" | "failed" | "pending";
  reason: string | null;
  lastSyncedVersion: number | null;
  lastSyncedAt: string | null;
  checkedAt: string;
  diffCount: number;
  diffs: ConfigDiff[];
}
interface StatusData {
  template: { version: number; createdAt: string; filesHash: string } | null;
  tenants: TenantSyncStatus[];
}

const STATUS_BADGE: Record<string, { cls: string; text: string }> = {
  synced: { cls: "bg-emerald-50 text-emerald-600", text: "已同步" },
  drifted: { cls: "bg-amber-50 text-amber-600", text: "有差异" },
  failed: { cls: "bg-red-50 text-red-600", text: "失败" },
  pending: { cls: "bg-gray-100 text-gray-500", text: "待同步" },
};

const val = (v: unknown) => (v == null ? "(空)" : String(v));

/**
 * 配置同步（原「统一策略」重定位，2026-11-30 一期）
 * 拿模板 vs 各租户配置文件比较：显示谁没同步、为什么、差异在哪个文件/字段；
 * 可同步单租户 / 全部，失败可回滚。将来的个性化配置也在此页扩展差异视图。
 */
export function SyncStatusTable() {
  const [data, setData] = useState<StatusData | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [restartMode, setRestartMode] = useState<"never" | "if-running" | "always">("if-running");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const d = await adminFetch<StatusData>("/api/admin/tenants/agent-template/sync-status");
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

  const sync = async (tenantIds: string[]) => {
    const target = tenantIds.length === 1 ? `租户 ${tenantIds[0]}` : `全部 ${data?.tenants.length ?? 0} 个租户`;
    if (!confirm(`将把当前模板同步到${target}（管控字段整体替换、人设文件覆盖，per-tenant 字段不动）？`)) return;
    setBusy(true);
    setError("");
    setMsg("");
    try {
      const d = await adminFetch<{ applied: string[]; failed: Array<{ id: string; error: string }> }>(
        "/api/admin/tenants/agent-template/sync",
        { body: { tenantIds, restart: restartMode } },
      );
      setMsg(
        `同步完成：成功 ${d.applied.length}，失败 ${d.failed.length}` +
          (d.failed.length ? `（${d.failed.map((f) => `${f.id}: ${f.error}`).join("；")}）` : ""),
      );
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const rollback = async (tenantId: string) => {
    if (!confirm(`回滚租户 ${tenantId} 到最近一次配置写入前的状态（恢复 .pre-edit 备份并重启探活）？`)) return;
    setBusy(true);
    setError("");
    setMsg("");
    try {
      const d = await adminFetch<{ restored: string[]; status: string }>(
        "/api/admin/tenants/agent-template/rollback",
        { body: { tenantId } },
      );
      setMsg(`租户 ${tenantId} 已回滚（${d.restored.join(", ")}，${d.status}）`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (loading && !data) {
    return <div className="rounded-2xl bg-white p-10 text-center text-sm text-gray-400 shadow-sm ring-1 ring-gray-100">对账中…</div>;
  }

  const counts = (["synced", "drifted", "failed", "pending"] as const).map((s) => ({
    s,
    n: data?.tenants.filter((t) => t.status === s).length ?? 0,
  }));

  return (
    <div className="space-y-4">
      {error && <div className="rounded-lg bg-red-50 px-4 py-2 text-sm text-red-600">{error}</div>}
      {msg && <div className="rounded-lg bg-emerald-50 px-4 py-2 text-sm text-emerald-700">{msg}</div>}

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
        <div>
          <h2 className="text-base font-semibold text-gray-800">配置同步（对账）</h2>
          <p className="mt-0.5 text-xs text-gray-400">
            {data?.template
              ? `模板 v${data.template.version} · ${new Date(data.template.createdAt).toLocaleString("zh-CN")} · hash ${data.template.filesHash.slice(0, 8)}`
              : "模板尚未建立（先到「智能体配置」页保存）"}
            {counts.map(({ s, n }) => n > 0 && (
              <span key={s} className={`ml-2 rounded-full px-2 py-0.5 text-xs ${STATUS_BADGE[s].cls}`}>{STATUS_BADGE[s].text} {n}</span>
            ))}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <select
            value={restartMode}
            onChange={(e) => setRestartMode(e.target.value as typeof restartMode)}
            className="rounded-lg border border-gray-200 px-2 py-1.5 text-xs"
          >
            <option value="if-running">仅运行中重启</option>
            <option value="always">强制重启</option>
            <option value="never">不重启</option>
          </select>
          <button
            disabled={loading || busy || !data?.template}
            onClick={load}
            className="rounded-lg bg-gray-100 px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-200 disabled:opacity-50"
          >
            重新对账
          </button>
          <button
            disabled={busy || !data?.template || !data?.tenants.length}
            onClick={() => sync([])}
            className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
          >
            {busy ? "同步中…" : "同步全部租户"}
          </button>
        </div>
      </div>

      <div className="overflow-hidden rounded-2xl bg-white shadow-sm ring-1 ring-gray-100">
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b border-gray-100 text-xs text-gray-400">
              <th className="px-4 py-2 font-medium">租户</th>
              <th className="px-4 py-2 font-medium">状态 / 原因</th>
              <th className="px-4 py-2 font-medium">最近同步</th>
              <th className="px-4 py-2 font-medium">差异</th>
              <th className="px-4 py-2 text-right font-medium">操作</th>
            </tr>
          </thead>
          <tbody>
            {(data?.tenants ?? []).map((t) => {
              const badge = STATUS_BADGE[t.status];
              const isOpen = expanded === t.tenantId;
              return (
                <Fragment key={t.tenantId}>
                  <tr className="border-b border-gray-50 hover:bg-gray-50/50">
                    <td className="px-4 py-2.5">
                      <span className="font-medium text-gray-800">{t.label || t.tenantId}</span>
                      <span className="ml-2 font-mono text-xs text-gray-400">{t.tenantId}</span>
                    </td>
                    <td className="px-4 py-2.5">
                      <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs ${badge.cls}`}>{badge.text}</span>
                      {t.reason && <span className="ml-2 text-xs text-gray-400">{t.reason}</span>}
                    </td>
                    <td className="px-4 py-2.5 text-xs text-gray-500">
                      {t.lastSyncedAt
                        ? `v${t.lastSyncedVersion} · ${new Date(t.lastSyncedAt).toLocaleString("zh-CN")}`
                        : "从未同步"}
                    </td>
                    <td className="px-4 py-2.5">
                      {t.diffCount > 0 ? (
                        <button
                          onClick={() => setExpanded(isOpen ? null : t.tenantId)}
                          className="rounded-full bg-amber-50 px-2 py-0.5 text-xs text-amber-600 hover:bg-amber-100"
                        >
                          {t.diffCount} 处 {isOpen ? "收起" : "展开"}
                        </button>
                      ) : (
                        <span className="text-xs text-gray-400">-</span>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      <div className="flex justify-end gap-1.5">
                        <button
                          disabled={busy || !data?.template}
                          onClick={() => sync([t.tenantId])}
                          className="rounded-lg bg-blue-50 px-3 py-1.5 text-xs font-medium text-blue-600 hover:bg-blue-100 disabled:opacity-50"
                        >
                          同步此租户
                        </button>
                        {t.status === "failed" && (
                          <button
                            disabled={busy}
                            onClick={() => rollback(t.tenantId)}
                            className="rounded-lg bg-red-50 px-3 py-1.5 text-xs font-medium text-red-600 hover:bg-red-100 disabled:opacity-50"
                          >
                            回滚
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                  {isOpen && (
                    <tr className="border-b border-gray-50 bg-gray-50/60">
                      <td colSpan={5} className="px-4 py-3">
                        <div className="space-y-2">
                          <div className="text-xs text-gray-400">
                            差异明细（模板 vs 租户当前文件；同步 = 以模板为准整体替换）：
                          </div>
                          <table className="w-full text-left text-xs">
                            <thead>
                              <tr className="border-b border-gray-200 text-gray-400">
                                <th className="px-2 py-1.5 font-medium">文件</th>
                                <th className="px-2 py-1.5 font-medium">字段 / 说明</th>
                                <th className="px-2 py-1.5 font-medium">模板值</th>
                                <th className="px-2 py-1.5 font-medium">租户当前值</th>
                              </tr>
                            </thead>
                            <tbody>
                              {t.diffs.map((d, i) => (
                                <tr key={i} className="border-b border-gray-100">
                                  <td className="px-2 py-1.5 font-mono">{d.file}</td>
                                  <td className="px-2 py-1.5">{d.path ? <span className="font-mono">{d.path}</span> : d.label}{d.path && <span className="ml-1 text-gray-400">（{d.label}）</span>}</td>
                                  <td className="max-w-64 truncate px-2 py-1.5 text-gray-600" title={val(d.template)}>{val(d.template)}</td>
                                  <td className="max-w-64 truncate px-2 py-1.5 text-amber-700" title={val(d.tenant)}>{val(d.tenant)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
            {data && data.tenants.length === 0 && (
              <tr><td colSpan={5} className="px-4 py-10 text-center text-sm text-gray-400">暂无租户</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <p className="text-xs text-gray-400">
        说明：对账以文件内容 diff 为准（版本号仅展示）。管控字段整体替换、人设文件整体覆盖；
        per-tenant 字段（认证密钥 / 网段等）不参与对账也不会被覆盖；数据面（用户记忆/会话）严禁触碰。
        同步前自动在租户目录内留 .pre-edit 快照，失败可回滚。
      </p>
    </div>
  );
}
