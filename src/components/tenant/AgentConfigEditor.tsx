"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { adminFetch, downloadAdminJson } from "@/lib/tenant/api-client";
import { TenantModelManager } from "./TenantModelManager";
import { TenantExtensionManager } from "./TenantExtensionManager";
import { TenantMcpManager } from "./TenantMcpManager";
import { TenantAgentManager } from "./TenantAgentManager";
import { TenantConfigManager } from "./TenantConfigManager";
import { ALL_TENANTS, TenantSelector, type TenantOpt } from "./TenantSelector";

type Tab = "models" | "extensions" | "mcp" | "agents" | "config";

const TABS: Array<{ k: Tab; label: string }> = [
  { k: "models", label: "模型配置" },
  { k: "extensions", label: "插件与技能" },
  { k: "mcp", label: "MCP 管理" },
  { k: "agents", label: "智能体设置" },
  { k: "config", label: "容器配置" },
];

interface TemplateRow {
  name: string;
  filesHash: string;
  note: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}
interface TemplateNameRow {
  name: string;
  active: boolean;
  updatedAt: string;
}
interface TemplateData {
  template: TemplateRow | null;
  names: TemplateNameRow[];
  active: string;
}

/**
 * 智能体配置（2026-11-30 定稿形态；2026-12-03 多模板，同日简化：一模板一配置）
 * 头部：模板信息栏（当前活跃 name/时间/创建人/hash）+ 模板管理区（新建/设为当前/
 * 导入导出/删除）+ 模式选择器（所有租户=模板修改模式 / 具体租户=个人配置模式）。
 * 表单始终编辑「当前活跃」模板，保存即覆盖（留旧配置 = 先「新建模板」复制留底）；
 * 编辑其它模板 = 先选中再「设为当前」。切换活跃不自动同步租户，到「配置同步」页下发。
 * Tab：原 模型/插件技能/MCP/智能体/容器配置 五个功能表单原样收编。
 */
export function AgentConfigEditor() {
  const [tab, setTab] = useState<Tab>("models");
  const [data, setData] = useState<TemplateData | null>(null);
  const [tplErr, setTplErr] = useState("");
  const [tenants, setTenants] = useState<TenantOpt[]>([]);
  // 模式选择（页头统一）：「所有租户」= 模板修改模式；具体租户 = 个人配置模式
  const [tenant, setTenant] = useState<string>(ALL_TENANTS);
  const isAll = tenant === ALL_TENANTS;
  // 模板管理区：选中模板（缺省活跃）、操作反馈、表单重挂载 key（切活跃后重读模板）
  const [selName, setSelName] = useState("");
  const [mgrBusy, setMgrBusy] = useState("");
  const [mgrMsg, setMgrMsg] = useState("");
  const [formKey, setFormKey] = useState(0);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    adminFetch<{ tenants: TenantOpt[] }>("/api/admin/tenants")
      .then((d) => setTenants(d.tenants))
      .catch((e) => setTplErr((e as Error).message));
  }, []);

  const loadTemplate = useCallback(async () => {
    setTplErr("");
    try {
      setData(await adminFetch<TemplateData>("/api/admin/tenants/agent-template"));
    } catch (e) {
      setTplErr((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void loadTemplate();
  }, [loadTemplate]);

  const t = data?.template;
  const active = data?.active ?? "";
  // 选中模板被删/不存在时自动回退活跃
  const sel = data?.names.some((n) => n.name === selName) ? selName : active;

  /** 管理操作公共骨架：成功后刷新模板信息；remount=true 时重挂载下方表单读新活跃模板 */
  const mgrAction = async (key: string, body: Record<string, unknown>, okMsg: string, remount: boolean) => {
    setMgrBusy(key);
    setTplErr("");
    setMgrMsg("");
    try {
      await adminFetch("/api/admin/tenants/agent-template", { body });
      await loadTemplate();
      if (remount) setFormKey((k) => k + 1);
      setMgrMsg(okMsg);
    } catch (e) {
      setTplErr((e as Error).message);
    } finally {
      setMgrBusy("");
    }
  };

  const setActiveTpl = () => {
    if (!sel || sel === active) return;
    if (!confirm(`将模板 ${sel} 设为当前活跃？\n表单将立即改为编辑该模板；租户不会自动同步，需到「配置同步」页点「同步全部租户」生效。`)) return;
    void mgrAction("active", { action: "set-active", name: sel }, `已切换活跃模板为 ${sel}（到「配置同步」页同步全部租户生效）`, true);
  };

  const createTpl = async () => {
    const name = prompt(`新模板名称（将从 ${sel || "活跃模板"} 复制一份配置；允许中英文/数字/_-.）：`);
    if (!name?.trim()) return;
    setMgrBusy("create");
    setTplErr("");
    setMgrMsg("");
    try {
      const d = await adminFetch<{ template: TemplateRow }>("/api/admin/tenants/agent-template", {
        body: { action: "create", name: name.trim(), fromName: sel || undefined },
      });
      await loadTemplate();
      setSelName(d.template.name);
      setMgrMsg(`已新建模板 ${d.template.name}（从源模板复制；点「设为当前」后表单即可编辑它）`);
    } catch (e) {
      setTplErr((e as Error).message);
    } finally {
      setMgrBusy("");
    }
  };

  const importTpl = async (file: File) => {
    setMgrBusy("import");
    setTplErr("");
    setMgrMsg("");
    try {
      const json = JSON.parse(await file.text());
      // 同名导入 = 覆盖现有模板，先确认（异名新建无需确认）
      const targetName = typeof json?.name === "string" ? json.name.trim() : "";
      if (targetName && (data?.names ?? []).some((n) => n.name === targetName)) {
        if (!confirm(`模板 ${targetName} 已存在，导入将覆盖其现有配置（不可恢复）。继续？`)) return;
      }
      const d = await adminFetch<{ template: TemplateRow }>("/api/admin/tenants/agent-template", {
        body: { action: "import", json },
      });
      await loadTemplate();
      setSelName(d.template.name);
      if (d.template.name === active) setFormKey((k) => k + 1);
      setMgrMsg(`已导入模板 ${d.template.name}（同名覆盖/异名新建；点「设为当前」生效）`);
    } catch (e) {
      setTplErr((e as Error).message);
    } finally {
      setMgrBusy("");
    }
  };

  const exportTpl = async () => {
    if (!sel) return;
    setMgrBusy("export");
    setTplErr("");
    try {
      await downloadAdminJson(
        `/api/admin/tenants/agent-template?export=1&name=${encodeURIComponent(sel)}`,
        `template-${sel}.json`,
      );
      setMgrMsg(`已导出模板 ${sel}（不含真实密钥，新服务器需另录 key）`);
    } catch (e) {
      setTplErr((e as Error).message);
    } finally {
      setMgrBusy("");
    }
  };

  const deleteTpl = () => {
    if (!sel || sel === active) return;
    if (!confirm(`删除模板 ${sel}？不可恢复（租户已同步的配置不受影响）。`)) return;
    void mgrAction("delete", { action: "delete", name: sel }, `已删除模板 ${sel}`, false);
  };

  return (
    <div className="space-y-4">
      {/* 头部：出厂模板信息栏 */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
        <div>
          <h2 className="text-base font-semibold text-gray-800">智能体配置（出厂模板）</h2>
          <p className="mt-0.5 text-xs text-gray-400">
            {tplErr
              ? `模板信息加载失败：${tplErr}`
              : t
                ? `当前活跃 ${t.name} · 最后修改 ${new Date(t.updatedAt).toLocaleString("zh-CN")} · ${t.createdBy} · hash ${t.filesHash.slice(0, 8)}${t.note ? ` · ${t.note}` : ""}`
                : "模板尚未建立（功能表单在「所有租户」模式下首次保存时自动播种基线）"}
          </p>
          <p className="mt-0.5 text-xs text-gray-400">
            {isAll
              ? "模板修改模式：下方各表单读出当前模板，保存即覆盖该模板（不碰容器；留旧配置请先「新建模板」复制），到「配置同步」页统一下发。"
              : `个人配置模式：${tenant}，下方各表单直改该租户自己的配置。`}
          </p>
        </div>
        <button
          onClick={loadTemplate}
          className="rounded-lg bg-gray-100 px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-200"
        >
          刷新模板信息
        </button>
      </div>

      {/* 模板管理：多模板新建/切换/导入导出/删除（表单始终编辑活跃模板） */}
      <div className="space-y-2 rounded-2xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-sm font-medium text-gray-700">模板管理</label>
          <select
            value={sel}
            onChange={(e) => setSelName(e.target.value)}
            className="rounded-lg border border-gray-200 px-2 py-1.5 text-sm"
          >
            {(data?.names ?? []).map((n) => (
              <option key={n.name} value={n.name}>
                {n.name}{n.active ? "（当前）" : ""}
              </option>
            ))}
            {!data?.names.length && <option value="">暂无模板</option>}
          </select>
          <button
            disabled={!sel || sel === active || !!mgrBusy}
            onClick={setActiveTpl}
            title="切换活跃指针；租户需到「配置同步」页显式同步生效"
            className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
          >
            {mgrBusy === "active" ? "切换中…" : "设为当前"}
          </button>
          <button
            disabled={!!mgrBusy}
            onClick={createTpl}
            title={`从选中模板复制一份配置建新模板（留旧配置就靠它）`}
            className="rounded-lg bg-gray-100 px-3 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-200 disabled:opacity-50"
          >
            {mgrBusy === "create" ? "新建中…" : "新建模板"}
          </button>
          <button
            disabled={!!mgrBusy}
            onClick={() => fileRef.current?.click()}
            title="导入模板 JSON（同名覆盖/异名新建）"
            className="rounded-lg bg-gray-100 px-3 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-200 disabled:opacity-50"
          >
            {mgrBusy === "import" ? "导入中…" : "导入 JSON"}
          </button>
          <button
            disabled={!sel || !!mgrBusy}
            onClick={exportTpl}
            title="导出选中模板 JSON（交付/备份；不含真实密钥）"
            className="rounded-lg bg-gray-100 px-3 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-200 disabled:opacity-50"
          >
            {mgrBusy === "export" ? "导出中…" : "导出 JSON"}
          </button>
          <button
            disabled={!sel || sel === active || !!mgrBusy}
            onClick={deleteTpl}
            title="删除选中模板（活跃模板不可删）"
            className="rounded-lg bg-red-50 px-3 py-1.5 text-xs font-medium text-red-600 hover:bg-red-100 disabled:opacity-40"
          >
            {mgrBusy === "delete" ? "删除中…" : "删除"}
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) void importTpl(f);
            }}
          />
        </div>
        <p className="text-xs text-gray-400">
          表单始终编辑「当前活跃」模板；编辑其它模板请先选中并「设为当前」。切换活跃不自动同步租户，到「配置同步」页点「同步全部租户」生效。
        </p>
        {mgrMsg && <p className="text-xs text-emerald-600">{mgrMsg}</p>}
      </div>

      {/* 模式选择器：对所有 Tab 生效 */}
      <div className="flex flex-wrap items-center gap-3 rounded-2xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
        <label className="text-sm font-medium text-gray-700">配置对象</label>
        <TenantSelector tenants={tenants} value={tenant} onChange={setTenant} />
        <span className="text-xs text-gray-400">切换后下方表单自动重新加载</span>
      </div>

      <div className="flex flex-wrap items-center gap-1 rounded-xl bg-gray-100 p-1 text-sm">
        {TABS.map(({ k, label }) => (
          <button
            key={k}
            onClick={() => setTab(k)}
            className={`rounded-lg px-3 py-2 font-medium transition ${
              tab === k ? "bg-white text-gray-800 shadow-sm" : "text-gray-500 hover:text-gray-700"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      <div key={formKey}>
        {tab === "models" && <TenantModelManager />}
        {tab === "extensions" && <TenantExtensionManager tenant={tenant} />}
        {tab === "mcp" && <TenantMcpManager tenant={tenant} />}
        {tab === "agents" && <TenantAgentManager tenant={tenant} />}
        {tab === "config" && <TenantConfigManager tenant={tenant} />}
      </div>

      <p className="text-xs text-gray-400">
        页头选择器决定下方所有表单的读写对象；模型配置页为平台目录（天然全局），不受选择器影响。
      </p>
    </div>
  );
}
