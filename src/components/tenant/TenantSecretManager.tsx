"use client";

import { useCallback, useEffect, useState } from "react";
import { Modal } from "@/components/ui/Modal";
import { adminFetch } from "@/lib/tenant/api-client";

/**
 * 统一凭据库（2026-12-01）
 * - 技能/插件/MCP 需要的 API Key 等环境变量统一在这里维护（值 AES-256-GCM 加密，接口只回掩码）
 * - 容器创建/重建时经 docker run -e 注入；配置文件只写 "${NAME}" 引用
 * - 「注入全部租户容器」会重建缺 env 的运行中容器（停止的保持停止）
 */
interface SecretRow {
  id: number;
  name: string;
  category: string;
  note: string | null;
  enabled: boolean;
  updatedAt: string;
  masked: string;
}

/** 凭据注入汇总（容器 env vs 期望，2026-12-11）：只统计数量，不含值 */
interface InjectSummary {
  total: number;
  missing: number;
  stale: number;
  noContainer: number;
}

const CATEGORIES = [
  { v: "skill", label: "技能" },
  { v: "plugin", label: "插件" },
  { v: "mcp", label: "MCP" },
  { v: "custom", label: "其他" },
];

export function TenantSecretManager() {
  const [rows, setRows] = useState<SecretRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [applying, setApplying] = useState(false);
  const [inject, setInject] = useState<InjectSummary | null>(null);

  const [editing, setEditing] = useState<SecretRow | "new" | null>(null);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [category, setCategory] = useState("custom");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [formErr, setFormErr] = useState("");
  const [showValue, setShowValue] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const d = await adminFetch<{ secrets: SecretRow[] }>("/api/admin/secrets");
      setRows(d.secrets);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
    // 注入状态汇总（独立接口，无权限/异常时静默降级，不阻塞凭据列表）
    try {
      const s = await adminFetch<{ tenants: Array<{ status: string; missing: string[]; stale: string[] }> }>(
        "/api/admin/secrets/inject-status",
      );
      const rs = s.tenants ?? [];
      setInject({
        total: rs.length,
        missing: rs.filter((r) => r.missing.length > 0).length,
        stale: rs.filter((r) => r.stale.length > 0).length,
        noContainer: rs.filter((r) => r.status === "no-container").length,
      });
    } catch {
      setInject(null);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const openNew = () => {
    setEditing("new");
    setName("");
    setValue("");
    setCategory("custom");
    setNote("");
    setFormErr("");
    setShowValue(false);
  };

  const openEdit = (r: SecretRow) => {
    setEditing(r);
    setName(r.name);
    setValue("");
    setCategory(r.category);
    setNote(r.note || "");
    setFormErr("");
    setShowValue(false);
  };

  const save = async () => {
    setSaving(true);
    setFormErr("");
    try {
      await adminFetch("/api/admin/secrets", {
        body: {
          id: editing === "new" ? undefined : (editing as SecretRow)?.id,
          name,
          value,
          category,
          note,
          enabled: editing === "new" ? true : (editing as SecretRow)?.enabled,
        },
      });
      setEditing(null);
      setMsg(
        editing === "new"
          ? "凭据已保存（加密）。点「注入全部租户容器」后生效。"
          : "凭据已更新（加密）。点「注入全部租户容器」后生效。",
      );
      await load();
    } catch (e) {
      setFormErr((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const toggleEnabled = async (r: SecretRow) => {
    setError("");
    try {
      await adminFetch("/api/admin/secrets", { body: { id: r.id, name: r.name, enabled: !r.enabled, category: r.category } });
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const del = async (r: SecretRow) => {
    if (!confirm(`删除凭据 ${r.name}？已注入容器的 env 会在下次重建时消失。`)) return;
    setError("");
    try {
      await adminFetch("/api/admin/secrets", { body: { action: "delete", id: r.id } });
      setMsg(`凭据 ${r.name} 已删除`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const applyAll = async () => {
    if (
      !confirm(
        "将把凭据库（启用项）注入全部租户容器：缺环境变量或值过期的运行中容器会被重建（约 10–30 秒/个，期间服务短暂不可用），停止的容器保持停止。继续？",
      )
    )
      return;
    setApplying(true);
    setError("");
    setMsg("正在注入，请稍候…");
    try {
      const d = await adminFetch<{ applied: string[]; skipped: string[]; failed: Array<{ id: string; error: string }> }>(
        "/api/admin/secrets",
        { body: { action: "apply" } },
      );
      setMsg(
        `注入完成：重建 ${d.applied.length} 个${d.applied.length ? `（${d.applied.join("、")}）` : ""}，跳过 ${d.skipped.length} 个` +
          (d.failed.length ? `，失败 ${d.failed.length} 个（${d.failed.map((f) => `${f.id}: ${f.error}`).join("；")}）` : ""),
      );
      await load(); // 刷新注入状态汇总
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setApplying(false);
    }
  };

  return (
    <div className="space-y-3">
      {error && <div className="rounded-lg bg-red-50 px-4 py-2 text-sm text-red-600">{error}</div>}
      {msg && <div className="rounded-lg bg-emerald-50 px-4 py-2 text-sm text-emerald-700">{msg}</div>}

      <div className="rounded-xl border border-blue-100 bg-blue-50/60 px-4 py-2.5 text-xs text-blue-800">
        技能 / 插件 / MCP 的 API Key 统一存这里（AES-256-GCM 加密，接口只回掩码）。容器创建或重建时经
        <code className="mx-1 rounded bg-white/70 px-1">docker run -e</code>
        注入；openclaw.json 里只写
        <code className="mx-1 rounded bg-white/70 px-1">{"${NAME}"}</code>
        引用，绝不落明文（这些配置段会随模板同步下发，写真实值既不安全也会被覆盖）。
      </div>

      {inject && (inject.missing > 0 || inject.stale > 0) && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-800">
          凭据注入：{inject.missing > 0 && `${inject.missing} 个租户缺变量`}
          {inject.missing > 0 && inject.stale > 0 && "、"}
          {inject.stale > 0 && `${inject.stale} 个租户值过期`}
          ——新建/改值/启用凭据不会自动更新已有容器。点上方「注入全部租户容器」，或到「配置同步」页按租户「注入凭据」（需重建容器）。
        </div>
      )}
      {inject && inject.missing === 0 && inject.stale === 0 && (
        <div className="rounded-xl border border-emerald-100 bg-emerald-50/60 px-4 py-2.5 text-xs text-emerald-700">
          全部 {inject.total} 个租户的凭据均已注入且与凭据库一致
          {inject.noContainer > 0 && `（另有 ${inject.noContainer} 个租户尚无容器，下次开通时自动注入）`}。
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button onClick={openNew} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700">
          新建凭据
        </button>
        <button
          onClick={applyAll}
          disabled={applying}
          className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
        >
          {applying ? "注入中…" : "注入全部租户容器"}
        </button>
        <button onClick={load} disabled={loading} className="rounded-lg bg-gray-100 px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-200 disabled:opacity-50">
          刷新
        </button>
        <span className="text-xs text-gray-400">共 {rows.length} 项（启用 {rows.filter((r) => r.enabled).length}）</span>
      </div>

      <div className="overflow-x-auto rounded-2xl bg-white shadow-sm ring-1 ring-gray-100">
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b border-gray-100 text-xs text-gray-400">
              <th className="px-4 py-2 font-medium">环境变量名</th>
              <th className="px-4 py-2 font-medium">值</th>
              <th className="hidden px-4 py-2 font-medium md:table-cell">类别</th>
              <th className="hidden px-4 py-2 font-medium lg:table-cell">备注</th>
              <th className="px-4 py-2 text-right font-medium">状态</th>
              <th className="px-4 py-2 text-right font-medium">操作</th>
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr>
                <td colSpan={6} className="px-4 py-10 text-center text-sm text-gray-400">加载中…</td>
              </tr>
            )}
            {!loading && rows.length === 0 && (
              <tr>
                <td colSpan={6} className="px-4 py-10 text-center text-sm text-gray-400">
                  还没有凭据。点「新建凭据」添加，或在下方的技能/插件条目里直接绑定。
                </td>
              </tr>
            )}
            {rows.map((r) => (
              <tr key={r.id} className="border-b border-gray-50 hover:bg-gray-50/50">
                <td className="px-4 py-2.5 font-mono text-xs text-gray-700">{r.name}</td>
                <td className="px-4 py-2.5 font-mono text-xs text-gray-400">{r.masked}</td>
                <td className="hidden px-4 py-2.5 text-xs text-gray-500 md:table-cell">
                  {CATEGORIES.find((c) => c.v === r.category)?.label || r.category}
                </td>
                <td className="hidden max-w-xs px-4 py-2.5 text-xs text-gray-500 lg:table-cell">{r.note || ""}</td>
                <td className="px-4 py-2.5 text-right">
                  <button
                    onClick={() => toggleEnabled(r)}
                    className={`relative h-5 w-9 rounded-full transition-colors ${r.enabled ? "bg-emerald-500" : "bg-gray-300"}`}
                    title={r.enabled ? "点击停用（下次重建不再注入）" : "点击启用"}
                  >
                    <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-all ${r.enabled ? "left-[18px]" : "left-0.5"}`} />
                  </button>
                </td>
                <td className="px-4 py-2.5 text-right">
                  <div className="flex items-center justify-end gap-2">
                    <button onClick={() => openEdit(r)} className="text-xs text-indigo-600 hover:underline">编辑</button>
                    <button onClick={() => del(r)} className="text-xs text-red-600 hover:underline">删除</button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <Modal
        open={!!editing}
        onClose={() => setEditing(null)}
        title={editing === "new" ? "新建凭据" : `编辑凭据：${name}`}
        maxWidth="max-w-xl"
      >
        <div className="space-y-3">
          {formErr && <div className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{formErr}</div>}
          <div>
            <label className="mb-1 block text-xs font-medium text-gray-600">环境变量名（全大写，字母开头）</label>
            <input
              value={name}
              onChange={(e) => setName(e.target.value.toUpperCase())}
              placeholder="如 OPENAI_API_KEY / GEMINI_API_KEY"
              className="w-full rounded-lg border border-gray-200 px-3 py-2 font-mono text-sm"
            />
            <p className="mt-1 text-xs text-gray-400">
              技能/插件会按这个名字读取；配置里写成 <code className="rounded bg-gray-100 px-1">{"${" + (name || "NAME") + "}"}</code>
            </p>
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-gray-600">
              密钥值{editing !== "new" ? "（留空 = 不修改）" : ""}
            </label>
            <div className="flex gap-2">
              <input
                value={value}
                onChange={(e) => setValue(e.target.value)}
                type={showValue ? "text" : "password"}
                placeholder={editing === "new" ? "粘贴完整密钥" : "••••••（不修改请留空）"}
                className="w-full rounded-lg border border-gray-200 px-3 py-2 font-mono text-sm"
              />
              <button
                type="button"
                onClick={() => setShowValue((v) => !v)}
                className="whitespace-nowrap rounded-lg bg-gray-100 px-3 text-xs text-gray-600 hover:bg-gray-200"
              >
                {showValue ? "隐藏" : "显示"}
              </button>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-gray-600">类别</label>
              <select value={category} onChange={(e) => setCategory(e.target.value)} className="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm">
                {CATEGORIES.map((c) => (
                  <option key={c.v} value={c.v}>{c.label}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-gray-600">备注（可选）</label>
              <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="用途说明" className="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm" />
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <button onClick={() => setEditing(null)} className="rounded-lg bg-gray-100 px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-200">
              取消
            </button>
            <button disabled={saving} onClick={save} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50">
              {saving ? "保存中…" : "保存"}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
