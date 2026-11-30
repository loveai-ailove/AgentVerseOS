"use client";

import { useCallback, useEffect, useState } from "react";
import { Modal } from "@/components/ui/Modal";
import { adminFetch } from "@/lib/tenant/api-client";

interface Model {
  id: string;
  providerId: string;
  modelId: string;
  baseUrl: string;
  api: string;
  displayName: string;
  ctx: number | null;
  enabled: boolean;
  isDefault: boolean;
  apiKey: string;
}

interface FormState {
  id: string;
  baseUrl: string;
  apiKey: string;
  api: string;
  displayName: string;
  ctx: string;
  enabled: boolean;
  isNew: boolean;
}

const EMPTY: FormState = {
  id: "",
  baseUrl: "",
  apiKey: "",
  api: "openai-completions",
  displayName: "",
  ctx: "",
  enabled: true,
  isNew: true,
};

export function TenantModelManager() {
  const [models, setModels] = useState<Model[]>([]);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState("");
  const [form, setForm] = useState<FormState | null>(null);
  const [testResult, setTestResult] = useState<"" | "ok" | "fail">("");
  const [testDetail, setTestDetail] = useState("");
  const [page, setPage] = useState(1);
  const PAGE_SIZE = 10;

  const load = useCallback(async () => {
    try {
      const d = await adminFetch<{ models: Model[] }>("/api/admin/tenants/models");
      setModels(d.models);
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const openAdd = () => setForm({ ...EMPTY, id: "", baseUrl: "", apiKey: "", displayName: "", ctx: "" });
  const openEdit = (m: Model) =>
    setForm({
      id: m.id,
      baseUrl: m.baseUrl,
      apiKey: m.apiKey, // 掩码值，后端识别后保留原值
      api: m.api,
      displayName: m.displayName,
      ctx: m.ctx ? String(m.ctx) : "",
      enabled: m.enabled,
      isNew: false,
    });
  // 新增/编辑弹窗打开时重置测试状态
  useEffect(() => {
    setTestResult("");
    setTestDetail("");
  }, [form?.isNew, form?.id]);

  const save = async () => {
    if (!form) return;
    if (!form.id.trim()) {
      setError("模型 id 必填，格式 provider/modelId，如 szr/Qwen3.8");
      return;
    }
    if (form.isNew && !form.apiKey.trim()) {
      setError("新增模型必须提供完整 api key");
      return;
    }
    setBusy("save");
    setError("");
    try {
      await adminFetch("/api/admin/tenants/models", {
        body: {
          action: "save",
          model: {
            id: form.id.trim(),
            baseUrl: form.baseUrl.trim(),
            apiKey: form.apiKey.trim(),
            api: form.api,
            displayName: form.displayName.trim(),
            ctx: form.ctx ? Number(form.ctx) : null,
            enabled: form.enabled,
          },
        },
      });
      setMsg(`已保存模型 ${form.id}`);
      setForm(null);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  };

  const del = async (m: Model) => {
    if (!confirm(`删除模型 ${m.id}？\n删除后需重新下发才影响租户。`)) return;
    setBusy("delete");
    try {
      await adminFetch("/api/admin/tenants/models", { body: { action: "delete", id: m.id } });
      setMsg(`已删除 ${m.id}`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  };

  const test = async () => {
    if (!form) return;
    const slash = form.id.indexOf("/");
    if (slash < 1 || !form.baseUrl.trim()) {
      setTestResult("fail");
      setTestDetail("请先填写完整的模型 id（provider/modelId）和 baseUrl");
      return;
    }
    setBusy("test");
    setTestResult("");
    setTestDetail("");
    try {
      const d = await adminFetch<{ ok: boolean; latencyMs: number; error?: string; detail?: string }>(
        "/api/admin/tenants/models",
        { body: { action: "test", model: { id: form.id.trim(), baseUrl: form.baseUrl.trim(), apiKey: form.apiKey.trim(), modelId: form.id.slice(slash + 1), api: form.api } } },
      );
      setTestResult(d.ok ? "ok" : "fail");
      setTestDetail(d.ok ? `连通成功（${d.latencyMs}ms）` : `连通失败：${d.error || "未知错误"}${d.detail ? " — " + d.detail : ""}`);
    } catch (e) {
      setTestResult("fail");
      setTestDetail(`测试请求失败：${(e as Error).message}`);
    } finally {
      setBusy("");
    }
  };

  const setDefault = async (m: Model) => {
    if (m.isDefault) return;
    if (!confirm(`将 ${m.id} 设为平台默认主模型？\n新供给租户与重新下发后，所有租户将用它作为主模型。`)) return;
    setBusy("default");
    try {
      await adminFetch("/api/admin/tenants/models", { body: { action: "setDefault", id: m.id } });
      setMsg(`已将 ${m.id} 设为默认主模型`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  };
  const apply = async () => {
    if (!confirm("将当前模型目录下发到全部租户？\n会逐个重启租户容器（分钟级），期间各租户聊天短暂断开。")) return;
    setBusy("apply");
    setError("");
    setMsg("正在下发模型目录到全部租户，可能耗时数分钟…");
    try {
      const d = await adminFetch<{ ok: number; failed: Array<{ tid: string; error: string }> }>(
        "/api/admin/tenants/models",
        { body: { action: "apply" } },
      );
      const failDetail = d.failed.length ? `，失败 ${d.failed.map((f) => `${f.tid}:${f.error}`).join("；")}` : "";
      setMsg(`下发完成：成功 ${d.ok} 个${failDetail}`);
    } catch (e) {
      setMsg(`下发失败：${(e as Error).message}`);
    } finally {
      setBusy("");
    }
  };

  const f = (k: keyof FormState) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setForm((p) => (p ? { ...p, [k]: e.target.type === "checkbox" ? (e.target as HTMLInputElement).checked : e.target.value } : p));

  const totalPages = Math.max(1, Math.ceil(models.length / PAGE_SIZE));
  const curPage = Math.min(page, totalPages);
  const paged = models.slice((curPage - 1) * PAGE_SIZE, curPage * PAGE_SIZE);

  return (
    <div className="space-y-4">
      {error && <div className="rounded-lg bg-red-50 px-4 py-2 text-sm text-red-600">{error}</div>}
      {msg && <div className="rounded-lg bg-blue-50 px-4 py-2 text-sm text-blue-700">{msg}</div>}

      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold text-gray-800">平台模型目录</h3>
        <div className="flex items-center gap-3">
          <button
            disabled={busy !== ""}
            onClick={apply}
            className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
          >
            下发到全部租户
          </button>
          <button
            disabled={busy !== ""}
            onClick={openAdd}
            className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
          >
            新增模型
          </button>
        </div>
      </div>

      <div className="overflow-x-auto rounded-2xl bg-white shadow-sm ring-1 ring-gray-100">
        <table className="w-full min-w-[860px] text-sm">
          <thead>
            <tr className="border-b border-gray-100">
              <th className="px-4 py-3 text-left font-medium text-gray-500">模型 id</th>
              <th className="px-4 py-3 text-left font-medium text-gray-500">显示名</th>
              <th className="px-4 py-3 text-left font-medium text-gray-500">baseUrl</th>
              <th className="px-4 py-3 text-left font-medium text-gray-500">api key</th>
              <th className="px-4 py-3 text-left font-medium text-gray-500">contextWindow</th>
              <th className="px-4 py-3 text-left font-medium text-gray-500">启用</th>
              <th className="px-4 py-3 text-right font-medium text-gray-500">操作</th>
            </tr>
          </thead>
          <tbody>
            {paged.map((m) => (
              <tr key={m.id} className="border-b border-gray-50 last:border-0">
                <td className="px-4 py-3 font-mono text-xs text-gray-700">
                  {m.id}
                  {m.isDefault && (
                    <span className="ml-2 rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-700">默认</span>
                  )}
                </td>
                <td className="px-4 py-3 text-gray-600">{m.displayName || "-"}</td>
                <td className="max-w-[260px] truncate px-4 py-3 font-mono text-xs text-gray-500" title={m.baseUrl}>
                  {m.baseUrl}
                </td>
                <td className="px-4 py-3 font-mono text-xs text-gray-500">{m.apiKey}</td>
                <td className="px-4 py-3 text-gray-600">{m.ctx ?? "-"}</td>
                <td className="px-4 py-3">
                  <span
                    className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                      m.enabled ? "bg-emerald-50 text-emerald-700" : "bg-gray-100 text-gray-500"
                    }`}
                  >
                    {m.enabled ? "启用" : "停用"}
                  </span>
                </td>
                <td className="px-4 py-3 text-right">
                  {!m.isDefault && m.enabled && (
                    <button
                      disabled={busy !== ""}
                      onClick={() => setDefault(m)}
                      className="rounded-lg bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-700 hover:bg-amber-100 disabled:opacity-50"
                    >
                      设为默认
                    </button>
                  )}
                  <button
                    disabled={busy !== ""}
                    onClick={() => openEdit(m)}
                    className="ml-2 rounded-lg bg-blue-50 px-3 py-1.5 text-xs font-medium text-blue-600 hover:bg-blue-100 disabled:opacity-50"
                  >
                    编辑
                  </button>
                  <button
                    disabled={busy !== ""}
                    onClick={() => del(m)}
                    className="ml-2 rounded-lg bg-red-50 px-3 py-1.5 text-xs font-medium text-red-600 hover:bg-red-100 disabled:opacity-50"
                  >
                    删除
                  </button>
                </td>
              </tr>
            ))}
            {models.length === 0 && (
              <tr>
                <td colSpan={7} className="px-4 py-10 text-center text-gray-400">
                  模型目录为空（租户供给时使用 env 兜底配置）
                </td>
              </tr>
            )}
          </tbody>
        </table>
        {models.length > PAGE_SIZE && (
          <div className="flex items-center justify-between border-t border-gray-100 px-4 py-2 text-sm text-gray-500">
            <span>
              共 {models.length} 个模型，第 {curPage} / {totalPages} 页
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

      <Modal open={!!form} onClose={() => setForm(null)} title={form?.isNew ? "新增模型" : "编辑模型"}>
        {form && (
          <div className="space-y-4">
            <div>
              <label className="mb-1 block text-sm font-medium text-gray-700">模型 id（provider/modelId）</label>
              <input
                value={form.id}
                onChange={f("id")}
                disabled={!form.isNew}
                placeholder="szr/Qwen3.8"
                className="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm font-mono disabled:bg-gray-50"
              />
              {!form.isNew && (
                <p className="mt-1 text-xs text-gray-400">id 创建后不可修改</p>
              )}
            </div>
            <div>
              <label className="mb-1 block text-sm font-medium text-gray-700">baseUrl</label>
              <input
                value={form.baseUrl}
                onChange={f("baseUrl")}
                placeholder="http://14.23.62.178:3017/v1"
                className="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm font-mono"
              />
            </div>
            <div>
              <label className="mb-1 block text-sm font-medium text-gray-700">api key</label>
              <input
                value={form.apiKey}
                onChange={f("apiKey")}
                placeholder={form.isNew ? "sk-..." : "留空保持不变（掩码值）"}
                className="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm font-mono"
              />
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="mb-1 block text-sm font-medium text-gray-700">api 类型</label>
                <select
                  value={form.api}
                  onChange={f("api")}
                  className="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm"
                >
                  <option value="openai-completions">openai-completions</option>
                  <option value="openai-responses">openai-responses</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block text-sm font-medium text-gray-700">contextWindow</label>
                <input
                  value={form.ctx}
                  onChange={f("ctx")}
                  placeholder="131072"
                  inputMode="numeric"
                  className="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm"
                />
              </div>
            </div>
            <div>
              <label className="mb-1 block text-sm font-medium text-gray-700">显示名</label>
              <input
                value={form.displayName}
                onChange={f("displayName")}
                placeholder="留空用 modelId"
                className="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm"
              />
            </div>
            <label className="flex items-center gap-2 text-sm text-gray-700">
              <input type="checkbox" checked={form.enabled} onChange={f("enabled")} />
              启用（参与下发）
            </label>
            {testResult !== "" && (
              <div
                className={`rounded-lg px-4 py-2 text-sm ${
                  testResult === "ok" ? "bg-emerald-50 text-emerald-700" : "bg-red-50 text-red-600"
                }`}
              >
                {testDetail}
              </div>
            )}
            <div className="flex justify-between gap-3 pt-2">
              <button
                disabled={busy !== ""}
                onClick={test}
                className="rounded-lg bg-gray-100 px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-200 disabled:opacity-50"
              >
                {busy === "test" ? "测试中…" : "测试连接"}
              </button>
              <div className="flex gap-3">
                <button
                  onClick={() => setForm(null)}
                  className="rounded-lg bg-gray-100 px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-200"
                >
                  取消
                </button>
                <button
                  disabled={busy !== ""}
                  onClick={save}
                  className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                >
                  {busy === "save" ? "保存中…" : "保存"}
                </button>
              </div>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
