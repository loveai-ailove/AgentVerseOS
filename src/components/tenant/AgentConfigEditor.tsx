"use client";

import { useCallback, useEffect, useState } from "react";
import { adminFetch } from "@/lib/tenant/api-client";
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
  version: number;
  filesHash: string;
  note: string | null;
  createdBy: string;
  createdAt: string;
}
interface TemplateData {
  template: TemplateRow | null;
  history: Array<{ version: number; note: string | null; createdBy: string; createdAt: string }>;
}

/**
 * 智能体配置（2026-11-30 定稿形态）
 * 头部：出厂模板信息栏（当前版本/时间/创建人/hash）+ 模式选择器（所有租户=模板修改模式 /
 * 具体租户=个人配置模式），选择器统一放在页头，对下方所有 Tab 生效。
 * Tab：原 模型/插件技能/MCP/智能体/容器配置 五个功能表单原样收编——
 * 选「所有租户」= 模板修改模式（表单读写直接映射出厂模板，保存落库新版本，
 * 不碰容器）；选具体租户 = 直改该租户个人配置（原功能不变）。
 * 模板下发/对账/回滚在「配置同步」页。
 */
export function AgentConfigEditor() {
  const [tab, setTab] = useState<Tab>("models");
  const [data, setData] = useState<TemplateData | null>(null);
  const [tplErr, setTplErr] = useState("");
  const [tenants, setTenants] = useState<TenantOpt[]>([]);
  // 模式选择（页头统一）：「所有租户」= 模板修改模式；具体租户 = 个人配置模式
  const [tenant, setTenant] = useState<string>(ALL_TENANTS);
  const isAll = tenant === ALL_TENANTS;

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
                ? `当前 v${t.version} · ${new Date(t.createdAt).toLocaleString("zh-CN")} · ${t.createdBy} · hash ${t.filesHash.slice(0, 8)}${t.note ? ` · ${t.note}` : ""}`
                : "模板尚未建立（功能表单在「所有租户」模式下首次保存时自动播种基线）"}
          </p>
          <p className="mt-0.5 text-xs text-gray-400">
            {isAll
              ? "模板修改模式：下方各表单读写出厂模板，保存写入模板新版本（不碰容器），到「配置同步」页统一下发。"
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

      {tab === "models" && <TenantModelManager />}
      {tab === "extensions" && <TenantExtensionManager tenant={tenant} />}
      {tab === "mcp" && <TenantMcpManager tenant={tenant} />}
      {tab === "agents" && <TenantAgentManager tenant={tenant} />}
      {tab === "config" && <TenantConfigManager tenant={tenant} />}

      <p className="text-xs text-gray-400">
        页头选择器决定下方所有表单的读写对象；模型配置页为平台目录（天然全局），不受选择器影响。
      </p>
    </div>
  );
}
