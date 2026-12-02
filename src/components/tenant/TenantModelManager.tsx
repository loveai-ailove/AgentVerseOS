"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Modal } from "@/components/ui/Modal";
import { adminFetch } from "@/lib/tenant/api-client";

type ModelType = "LLM" | "EMBEDDING" | "RERANK" | "STT";

const TYPE_LABEL: Record<ModelType, string> = {
  LLM: "语言模型",
  EMBEDDING: "嵌入模型",
  RERANK: "重排序模型",
  STT: "语音识别",
};

interface Model {
  id: string;
  code: string;
  type: ModelType;
  providerId: string;
  modelId: string;
  baseUrl: string;
  api: string;
  displayName: string;
  ctx: number | null;
  maxResponse: number | null;
  quoteMaxToken: number | null;
  maxTemperature: number | null;
  defaultSystemPrompt: string | null;
  defaultConfig: string | null;
  embeddingDimension: number | null;
  embeddingMaxToken: number | null;
  remark: string | null;
  sort: number;
  enabled: boolean;
  isDefault: boolean;
  apiKey: string;
}

interface FormState {
  id: string; // 编辑时的既有主键（provider/modelId）
  type: ModelType;
  displayName: string;
  code: string;
  providerId: string;
  modelName: string; // 请求模型名
  baseUrl: string;
  apiKey: string;
  api: string;
  ctx: string;
  maxResponse: string;
  quoteMaxToken: string;
  maxTemperature: string;
  defaultSystemPrompt: string;
  defaultConfig: string;
  embeddingDimension: string;
  embeddingMaxToken: string;
  remark: string;
  sort: string;
  enabled: boolean;
  isDefault: boolean;
  isNew: boolean;
}

const EMPTY: FormState = {
  id: "",
  type: "LLM",
  displayName: "",
  code: "",
  providerId: "",
  modelName: "",
  baseUrl: "",
  apiKey: "",
  api: "openai-completions",
  ctx: "",
  maxResponse: "",
  quoteMaxToken: "",
  maxTemperature: "",
  defaultSystemPrompt: "",
  defaultConfig: "",
  embeddingDimension: "",
  embeddingMaxToken: "",
  remark: "",
  sort: "0",
  enabled: true,
  isDefault: false,
  isNew: true,
};

const numOrNull = (v: string): number | null => (v.trim() === "" ? null : Number(v));
const strOrEmpty = (v: number | null) => (v === null || v === undefined ? "" : String(v));

export function TenantModelManager() {
  const [models, setModels] = useState<Model[]>([]);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState("");
  const [form, setForm] = useState<FormState | null>(null);
  const [testResult, setTestResult] = useState<"" | "ok" | "fail">("");
  const [testDetail, setTestDetail] = useState("");
  const [filter, setFilter] = useState<"ALL" | ModelType>("ALL");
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

  const openAdd = () => {
    setForm({ ...EMPTY });
    setError("");
  };

  const openEdit = (m: Model) =>
    setForm({
      id: m.id,
      type: (m.type || "LLM") as ModelType,
      displayName: m.displayName,
      code: m.code,
      providerId: m.providerId,
      modelName: m.modelId,
      baseUrl: m.baseUrl,
      apiKey: "", // 留空 = 不修改
      api: m.api,
      ctx: strOrEmpty(m.ctx),
      maxResponse: strOrEmpty(m.maxResponse),
      quoteMaxToken: strOrEmpty(m.quoteMaxToken),
      maxTemperature: strOrEmpty(m.maxTemperature),
      defaultSystemPrompt: m.defaultSystemPrompt || "",
      defaultConfig: m.defaultConfig || "",
      embeddingDimension: strOrEmpty(m.embeddingDimension),
      embeddingMaxToken: strOrEmpty(m.embeddingMaxToken),
      remark: m.remark || "",
      sort: String(m.sort ?? 0),
      enabled: m.enabled,
      isDefault: m.isDefault,
      isNew: false,
    });

  // 新增/编辑弹窗打开时重置测试状态
  useEffect(() => {
    setTestResult("");
    setTestDetail("");
  }, [form?.isNew, form?.id]);

  const save = async () => {
    if (!form) return;
    if (!form.baseUrl.trim()) {
      setError("请填写 Base URL，如 https://api.deepseek.com/v1");
      return;
    }
    if (!form.modelName.trim()) {
      setError("请填写请求模型名（接口文档里的 model 值，如 deepseek-chat）");
      return;
    }
    if (form.isNew && !form.apiKey.trim()) {
      setError("新增模型必须提供完整 api key");
      return;
    }
    if (form.defaultConfig.trim()) {
      try {
        JSON.parse(form.defaultConfig);
      } catch {
        setError("默认配置 JSON 格式不正确");
        return;
      }
    }
    setBusy("save");
    setError("");
    try {
      const d = await adminFetch<{ status: string; id?: string }>("/api/admin/tenants/models", {
        body: {
          action: "save",
          model: {
            ...(form.isNew ? {} : { id: form.id }),
            type: form.type,
            displayName: form.displayName.trim(),
            code: form.code.trim(),
            ...(form.providerId.trim() ? { providerId: form.providerId.trim() } : {}),
            modelId: form.modelName.trim(),
            baseUrl: form.baseUrl.trim(),
            apiKey: form.apiKey.trim(),
            api: form.api,
            ctx: numOrNull(form.ctx),
            maxResponse: numOrNull(form.maxResponse),
            quoteMaxToken: numOrNull(form.quoteMaxToken),
            maxTemperature: numOrNull(form.maxTemperature),
            defaultSystemPrompt: form.defaultSystemPrompt,
            defaultConfig: form.defaultConfig,
            embeddingDimension: numOrNull(form.embeddingDimension),
            embeddingMaxToken: numOrNull(form.embeddingMaxToken),
            remark: form.remark.trim(),
            sort: Number(form.sort) || 0,
            enabled: form.enabled,
            isDefault: form.isDefault,
          },
        },
      });
      setMsg(`已保存模型 ${d.id || form.modelName.trim()}`);
      setForm(null);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  };

  const del = async (m: Model) => {
    if (!confirm(`删除模型 ${m.displayName}（${m.code}）？\n删除后需重新下发才影响租户。`)) return;
    setBusy("delete");
    try {
      await adminFetch("/api/admin/tenants/models", { body: { action: "delete", id: m.id } });
      setMsg(`已删除 ${m.displayName}`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  };

  const test = async () => {
    if (!form) return;
    if (!form.modelName.trim() || !form.baseUrl.trim()) {
      setTestResult("fail");
      setTestDetail("请先填写请求模型名和 Base URL");
      return;
    }
    setBusy("test");
    setTestResult("");
    setTestDetail("");
    try {
      const d = await adminFetch<{ ok: boolean; latencyMs: number; error?: string; detail?: string }>(
        "/api/admin/tenants/models",
        {
          body: {
            action: "test",
            model: {
              ...(form.isNew ? {} : { id: form.id }),
              baseUrl: form.baseUrl.trim(),
              apiKey: form.apiKey.trim(),
              modelId: form.modelName.trim(),
              api: form.api,
            },
          },
        },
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
    if (!confirm(`将 ${m.displayName} 设为平台默认主模型？\n新供给租户与重新下发后，所有租户将用它作为主模型。`)) return;
    setBusy("default");
    try {
      await adminFetch("/api/admin/tenants/models", { body: { action: "setDefault", id: m.id } });
      setMsg(`已将 ${m.displayName} 设为默认主模型`);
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

  const f = (k: keyof FormState) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
    setForm((p) => (p ? { ...p, [k]: e.target.type === "checkbox" ? (e.target as HTMLInputElement).checked : e.target.value } : p));

  const filtered = useMemo(() => models.filter((m) => filter === "ALL" || m.type === filter), [filter, models]);
  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const curPage = Math.min(page, totalPages);
  const paged = filtered.slice((curPage - 1) * PAGE_SIZE, curPage * PAGE_SIZE);
  const isLlmLike = form ? form.type !== "EMBEDDING" : true;

  return (
    <div className="space-y-4">
      {error && <div className="rounded-lg bg-red-50 px-4 py-2 text-sm text-red-600">{error}</div>}
      {msg && <div className="rounded-lg bg-blue-50 px-4 py-2 text-sm text-blue-700">{msg}</div>}

      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-sm font-semibold text-gray-800">平台模型目录</h3>
          <p className="mt-1 text-xs text-gray-500">仅「语言模型」参与下发到租户；嵌入/重排序/语音识别仅登记备用。</p>
        </div>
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

      <div className="flex gap-2">
        {(["ALL", "LLM", "EMBEDDING", "RERANK", "STT"] as const).map((item) => (
          <button
            key={item}
            onClick={() => {
              setFilter(item);
              setPage(1);
            }}
            className={`rounded-lg px-3 py-1.5 text-sm ${
              filter === item ? "bg-blue-50 text-blue-600" : "bg-white text-gray-600 hover:bg-gray-50"
            }`}
          >
            {item === "ALL" ? "全部" : TYPE_LABEL[item]}
          </button>
        ))}
      </div>

      <div className="overflow-x-auto rounded-2xl bg-white shadow-sm ring-1 ring-gray-100">
        <table className="w-full min-w-[900px] text-sm">
          <thead>
            <tr className="border-b border-gray-100 bg-gray-50">
              <th className="px-4 py-3 text-left font-medium text-gray-500">名称</th>
              <th className="px-4 py-3 text-left font-medium text-gray-500">类型</th>
              <th className="px-4 py-3 text-left font-medium text-gray-500">模型编码</th>
              <th className="px-4 py-3 text-left font-medium text-gray-500">提供商</th>
              <th className="px-4 py-3 text-left font-medium text-gray-500">默认信息</th>
              <th className="px-4 py-3 text-left font-medium text-gray-500">状态</th>
              <th className="px-4 py-3 text-right font-medium text-gray-500">操作</th>
            </tr>
          </thead>
          <tbody>
            {paged.map((m) => (
              <tr key={m.id} className="border-b border-gray-50 last:border-0">
                <td className="px-4 py-3">
                  <div className="font-medium text-gray-900">{m.displayName}</div>
                  <div className="text-xs text-gray-400">{m.modelId}</div>
                </td>
                <td className="px-4 py-3 text-gray-600">{TYPE_LABEL[(m.type || "LLM") as ModelType]}</td>
                <td className="px-4 py-3 font-mono text-xs text-gray-600">{m.code}</td>
                <td className="px-4 py-3 text-gray-600">{m.providerId}</td>
                <td className="px-4 py-3 text-gray-600">
                  {m.type === "EMBEDDING"
                    ? `维度 ${m.embeddingDimension || "-"} / MaxToken ${m.embeddingMaxToken || "-"}`
                    : `上下文 ${m.ctx || "-"} / 回复 ${m.maxResponse || "-"}`}
                </td>
                <td className="px-4 py-3">
                  <div className="flex gap-2">
                    <span
                      className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                        m.enabled ? "bg-emerald-50 text-emerald-700" : "bg-gray-100 text-gray-500"
                      }`}
                    >
                      {m.enabled ? "启用" : "停用"}
                    </span>
                    {m.isDefault && (
                      <span className="rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-700">默认</span>
                    )}
                  </div>
                </td>
                <td className="px-4 py-3 text-right">
                  {!m.isDefault && m.enabled && m.type === "LLM" && (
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
            {filtered.length === 0 && (
              <tr>
                <td colSpan={7} className="px-4 py-10 text-center text-gray-400">
                  暂无模型（目录为空时租户不显示任何模型；添加后需「下发到全部租户」方可使用）
                </td>
              </tr>
            )}
          </tbody>
        </table>
        {filtered.length > PAGE_SIZE && (
          <div className="flex items-center justify-between border-t border-gray-100 px-4 py-2 text-sm text-gray-500">
            <span>
              共 {filtered.length} 个模型，第 {curPage} / {totalPages} 页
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

      <Modal open={!!form} onClose={() => setForm(null)} title={form?.isNew ? "新增模型" : "编辑模型"} maxWidth="max-w-3xl">
        {form && (
          <div className="space-y-4">
            <div className="grid gap-4 md:grid-cols-2">
              <div>
                <label className="mb-1 block text-sm font-medium text-gray-700">模型类型</label>
                <select
                  value={form.type}
                  onChange={(e) => setForm((p) => (p ? { ...p, type: e.target.value as ModelType } : p))}
                  className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
                >
                  <option value="LLM">语言模型</option>
                  <option value="EMBEDDING">嵌入模型</option>
                  <option value="RERANK">重排序模型</option>
                  <option value="STT">语音识别</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block text-sm font-medium text-gray-700">展示名称</label>
                <input
                  value={form.displayName}
                  onChange={f("displayName")}
                  placeholder="留空用请求模型名"
                  className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
                />
              </div>
            </div>

            <div className="grid gap-4 md:grid-cols-2">
              <div>
                <label className="mb-1 block text-sm font-medium text-gray-700">模型编码</label>
                <input
                  value={form.code}
                  onChange={f("code")}
                  placeholder="留空用请求模型名"
                  className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm font-mono"
                />
              </div>
              <div>
                <label className="mb-1 block text-sm font-medium text-gray-700">提供商</label>
                <input
                  value={form.providerId}
                  onChange={f("providerId")}
                  disabled={!form.isNew}
                  placeholder="留空按 Base URL 自动识别"
                  className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm font-mono disabled:bg-gray-50"
                />
              </div>
            </div>

            <div className="grid gap-4 md:grid-cols-2">
              <div>
                <label className="mb-1 block text-sm font-medium text-gray-700">
                  请求模型名 <span className="text-red-500">*</span>
                </label>
                <input
                  value={form.modelName}
                  onChange={f("modelName")}
                  disabled={!form.isNew}
                  placeholder="deepseek-chat"
                  className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm font-mono disabled:bg-gray-50"
                />
              </div>
              <div>
                <label className="mb-1 block text-sm font-medium text-gray-700">
                  Base URL <span className="text-red-500">*</span>
                </label>
                <input
                  value={form.baseUrl}
                  onChange={f("baseUrl")}
                  placeholder="https://api.deepseek.com/v1"
                  className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm font-mono"
                />
              </div>
            </div>

            <div>
              <label className="mb-1 block text-sm font-medium text-gray-700">
                API Key {form.isNew ? <span className="text-red-500">*</span> : <span className="text-gray-400">（留空则保持不变）</span>}
              </label>
              <input
                type="password"
                value={form.apiKey}
                onChange={f("apiKey")}
                placeholder={form.isNew ? "sk-..." : "不修改请留空"}
                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm font-mono"
              />
            </div>

            {isLlmLike ? (
              <div className="grid gap-4 md:grid-cols-2">
                <div>
                  <label className="mb-1 block text-sm font-medium text-gray-700">最大上下文</label>
                  <input
                    value={form.ctx}
                    onChange={f("ctx")}
                    placeholder="131072"
                    inputMode="numeric"
                    className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-sm font-medium text-gray-700">最大回复</label>
                  <input
                    value={form.maxResponse}
                    onChange={f("maxResponse")}
                    placeholder="32768"
                    inputMode="numeric"
                    className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-sm font-medium text-gray-700">最大引用 Token</label>
                  <input
                    value={form.quoteMaxToken}
                    onChange={f("quoteMaxToken")}
                    inputMode="numeric"
                    className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-sm font-medium text-gray-700">最大温度</label>
                  <input
                    value={form.maxTemperature}
                    onChange={f("maxTemperature")}
                    placeholder="1"
                    inputMode="decimal"
                    className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
                  />
                </div>
              </div>
            ) : (
              <div className="grid gap-4 md:grid-cols-2">
                <div>
                  <label className="mb-1 block text-sm font-medium text-gray-700">向量维度</label>
                  <input
                    value={form.embeddingDimension}
                    onChange={f("embeddingDimension")}
                    placeholder="1024"
                    inputMode="numeric"
                    className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-sm font-medium text-gray-700">最大 Token</label>
                  <input
                    value={form.embeddingMaxToken}
                    onChange={f("embeddingMaxToken")}
                    inputMode="numeric"
                    className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
                  />
                </div>
              </div>
            )}

            {isLlmLike && (
              <div>
                <label className="mb-1 block text-sm font-medium text-gray-700">默认系统提示词</label>
                <textarea
                  value={form.defaultSystemPrompt}
                  onChange={f("defaultSystemPrompt")}
                  rows={3}
                  className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
                />
              </div>
            )}

            <div>
              <label className="mb-1 block text-sm font-medium text-gray-700">默认配置 JSON</label>
              <textarea
                value={form.defaultConfig}
                onChange={f("defaultConfig")}
                rows={5}
                placeholder='{"top_p":0.8}'
                className="w-full rounded-lg border border-gray-300 px-3 py-2 font-mono text-sm"
              />
            </div>

            <div className="grid gap-4 md:grid-cols-3">
              <div>
                <label className="mb-1 block text-sm font-medium text-gray-700">协议</label>
                <select value={form.api} onChange={f("api")} className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm">
                  <option value="openai-completions">openai-completions</option>
                  <option value="openai-responses">openai-responses</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block text-sm font-medium text-gray-700">排序</label>
                <input
                  type="number"
                  value={form.sort}
                  onChange={f("sort")}
                  className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label className="mb-1 block text-sm font-medium text-gray-700">备注</label>
                <input
                  value={form.remark}
                  onChange={f("remark")}
                  className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
                />
              </div>
            </div>

            <div className="flex flex-wrap gap-4 text-sm text-gray-600">
              <label className="inline-flex items-center gap-2">
                <input type="checkbox" checked={form.enabled} onChange={f("enabled")} />
                启用
              </label>
              {isLlmLike && (
                <label className="inline-flex items-center gap-2">
                  <input type="checkbox" checked={form.isDefault} onChange={f("isDefault")} />
                  设为默认
                </label>
              )}
            </div>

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
                className="rounded-lg border border-blue-200 px-4 py-2 text-sm font-medium text-blue-600 hover:bg-blue-50 disabled:opacity-50"
              >
                {busy === "test" ? "测试中…" : "保存前连通性测试"}
              </button>
              <div className="flex gap-3">
                <button
                  onClick={() => setForm(null)}
                  className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-50"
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
