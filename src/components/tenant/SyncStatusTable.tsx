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
  lastSyncedTemplateName: string | null;
  lastSyncedAt: string | null;
  checkedAt: string;
  diffCount: number;
  diffs: ConfigDiff[];
}
interface StatusData {
  template: { name: string; updatedAt: string; filesHash: string } | null;
  tenants: TenantSyncStatus[];
}
interface TemplateNameRow {
  name: string;
  active: boolean;
  updatedAt: string;
}
/** 凭据注入状态（容器 env vs 凭据库/模型目录期望，2026-12-11）：只有变量名，没有值 */
interface EnvInjectRow {
  tenantId: string;
  label: string;
  container: "running" | "stopped" | "missing";
  status: "ok" | "pending" | "no-container";
  missing: string[];
  stale: string[];
}

const STATUS_BADGE: Record<string, { cls: string; text: string }> = {
  synced: { cls: "bg-emerald-50 text-emerald-600", text: "已同步" },
  drifted: { cls: "bg-amber-50 text-amber-600", text: "有差异" },
  failed: { cls: "bg-red-50 text-red-600", text: "失败" },
  pending: { cls: "bg-gray-100 text-gray-500", text: "待同步" },
};

const val = (v: unknown) => (v == null ? "(空)" : String(v));

/**
 * 配置同步（原「统一策略」重定位，2026-11-30 一期；2026-12-03 多模板：可选模板）
 * 拿模板 vs 各租户配置文件比较：显示谁没同步、为什么、差异在哪个文件/字段；
 * 可选模板对账与下发（缺省活跃模板）；可同步单租户 / 全部，失败可回滚。
 */
export function SyncStatusTable() {
  const [data, setData] = useState<StatusData | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [restartMode, setRestartMode] = useState<"never" | "if-running" | "always">("if-running");
  // 模板选择："" = 活跃模板
  const [names, setNames] = useState<TemplateNameRow[]>([]);
  const [activeName, setActiveName] = useState("");
  const [tplName, setTplName] = useState("");
  // 凭据注入对账（独立于文件 diff：凭据不进配置文件，只在容器 env 里）
  const [envRows, setEnvRows] = useState<Record<string, EnvInjectRow>>({});
  const [injecting, setInjecting] = useState<string | null>(null);

  useEffect(() => {
    adminFetch<{ names: TemplateNameRow[]; active: string }>("/api/admin/tenants/agent-template")
      .then((d) => {
        setNames(d.names ?? []);
        setActiveName(d.active ?? "");
      })
      .catch(() => undefined);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const qs = tplName ? `?templateName=${encodeURIComponent(tplName)}` : "";
      const d = await adminFetch<StatusData>(`/api/admin/tenants/agent-template/sync-status${qs}`);
      setData(d);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [tplName]);

  useEffect(() => {
    void load();
  }, [load]);

  const loadEnv = useCallback(async () => {
    try {
      const d = await adminFetch<{ tenants: EnvInjectRow[] }>("/api/admin/secrets/inject-status");
      setEnvRows(Object.fromEntries((d.tenants ?? []).map((r) => [r.tenantId, r])));
    } catch {
      setEnvRows({}); // 无权限/接口异常时不阻塞配置对账
    }
  }, []);

  useEffect(() => {
    void loadEnv();
  }, [loadEnv]);

  /** 单租户注入凭据：复用凭据库 apply（名+值不齐的容器重建注入） */
  const injectSecrets = async (tenantId: string) => {
    if (!confirm(`向租户 ${tenantId} 注入凭据？缺变量或值过期的容器会被重建（约 10–30 秒，期间服务短暂不可用），停止的容器保持停止。`)) return;
    setInjecting(tenantId);
    setError("");
    setMsg("");
    try {
      const d = await adminFetch<{ applied: string[]; skipped: string[]; failed: Array<{ id: string; error: string }> }>(
        "/api/admin/secrets",
        { body: { action: "apply", tenant: tenantId } },
      );
      setMsg(
        d.applied.includes(tenantId)
          ? `租户 ${tenantId} 凭据已注入（容器已重建）`
          : d.failed.length
            ? `租户 ${tenantId} 注入失败：${d.failed.map((f) => f.error).join("；")}`
            : `租户 ${tenantId} 凭据已是最新，无需重建`,
      );
      await loadEnv();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setInjecting(null);
    }
  };

  const sync = async (tenantIds: string[]) => {
    const target = tenantIds.length === 1 ? `租户 ${tenantIds[0]}` : `全部 ${data?.tenants.length ?? 0} 个租户`;
    const tplLabel = tplName || activeName || "default";
    if (!confirm(`将把模板 ${tplLabel} 同步到${target}（管控字段整体替换、人设文件覆盖，per-tenant 字段不动）？`)) return;
    setBusy(true);
    setError("");
    setMsg("");
    try {
      const d = await adminFetch<{ applied: string[]; failed: Array<{ id: string; error: string }> }>(
        "/api/admin/tenants/agent-template/sync",
        { body: { tenantIds, restart: restartMode, templateName: tplName || undefined } },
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
              ? `模板 ${data.template.name} · 最后修改 ${new Date(data.template.updatedAt).toLocaleString("zh-CN")} · hash ${data.template.filesHash.slice(0, 8)}`
              : tplName
                ? "选中的模板不存在"
                : "模板尚未建立（先到「智能体配置」页保存）"}
            {counts.map(({ s, n }) => n > 0 && (
              <span key={s} className={`ml-2 rounded-full px-2 py-0.5 text-xs ${STATUS_BADGE[s].cls}`}>{STATUS_BADGE[s].text} {n}</span>
            ))}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={tplName}
            onChange={(e) => setTplName(e.target.value)}
            title="对账/下发按选中模板（缺省活跃）；切换后需重新同步"
            className="rounded-lg border border-gray-200 px-2 py-1.5 text-xs"
          >
            <option value="">活跃模板（{activeName || "default"}）</option>
            {names.filter((n) => !n.active).map((n) => (
              <option key={n.name} value={n.name}>{n.name}</option>
            ))}
          </select>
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
              <th className="px-4 py-2 font-medium">凭据注入</th>
              <th className="px-4 py-2 text-right font-medium">操作</th>
            </tr>
          </thead>
          <tbody>
            {(data?.tenants ?? []).map((t) => {
              const badge = STATUS_BADGE[t.status];
              const isOpen = expanded === t.tenantId;
              const env = envRows[t.tenantId];
              const envParts = env
                ? [
                    env.missing.length ? `缺 ${env.missing.length} 个` : "",
                    env.stale.length ? `值过期 ${env.stale.length} 个` : "",
                  ].filter(Boolean)
                : [];
              const envTitle = env
                ? env.status === "no-container"
                  ? "容器尚未创建，下次开通/重建时自动注入"
                  : env.status === "ok"
                    ? `容器 env 与凭据库/模型目录期望一致${env.container === "stopped" ? "（容器休眠中，启动即生效）" : ""}`
                    : [
                        env.missing.length ? `缺失：${env.missing.join("、")}` : "",
                        env.stale.length ? `值过期：${env.stale.join("、")}` : "",
                      ].filter(Boolean).join("；")
                : "";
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
                        ? `${t.lastSyncedTemplateName ? `${t.lastSyncedTemplateName} · ` : ""}${new Date(t.lastSyncedAt).toLocaleString("zh-CN")}`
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
                    <td className="px-4 py-2.5">
                      {!env ? (
                        <span className="text-xs text-gray-300">…</span>
                      ) : env.status === "ok" ? (
                        <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-xs text-emerald-600" title={envTitle}>已注入</span>
                      ) : env.status === "no-container" ? (
                        <span className="rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-500" title={envTitle}>无容器</span>
                      ) : (
                        <span className="rounded-full bg-amber-50 px-2 py-0.5 text-xs text-amber-600" title={envTitle}>
                          {envParts.join(" · ")}
                        </span>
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
                        <button
                          disabled={busy || injecting !== null || !env || env.status !== "pending"}
                          onClick={() => injectSecrets(t.tenantId)}
                          title={env?.status === "pending" ? "重建容器注入最新凭据（缺变量或值过期）" : "凭据已注入或无容器"}
                          className="rounded-lg bg-indigo-50 px-3 py-1.5 text-xs font-medium text-indigo-600 hover:bg-indigo-100 disabled:opacity-50"
                        >
                          {injecting === t.tenantId ? "注入中…" : "注入凭据"}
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
                      <td colSpan={6} className="px-4 py-3">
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
              <tr><td colSpan={6} className="px-4 py-10 text-center text-sm text-gray-400">暂无租户</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <p className="text-xs text-gray-400">
        说明：对账以文件内容 diff 为准。管控字段整体替换、人设文件整体覆盖；
        per-tenant 字段（认证密钥 / 网段等）不参与对账也不会被覆盖；数据面（用户记忆/会话）严禁触碰。
        同步前自动在租户目录内留 .pre-edit 快照，失败可回滚。选中非活跃模板时，对账与下发均按选中项；
        切换活跃模板后租户不会自动同步，需在此页显式「同步全部租户」。
        「凭据注入」列单独对账容器 env（凭据不进配置文件）：缺变量或值过期需点「注入凭据」重建容器，文件同步不会带上它。
      </p>
    </div>
  );
}
