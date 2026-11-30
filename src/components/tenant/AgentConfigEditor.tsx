"use client";

import { useState } from "react";
import { TenantModelManager } from "./TenantModelManager";
import { TenantExtensionManager } from "./TenantExtensionManager";
import { TenantMcpManager } from "./TenantMcpManager";
import { TenantAgentManager } from "./TenantAgentManager";
import { TenantConfigManager } from "./TenantConfigManager";

type Tab = "models" | "extensions" | "mcp" | "agents" | "config";

const TABS: Array<{ k: Tab; label: string }> = [
  { k: "models", label: "模型配置" },
  { k: "extensions", label: "插件与技能" },
  { k: "mcp", label: "MCP 管理" },
  { k: "agents", label: "智能体设置" },
  { k: "config", label: "容器配置" },
];

/**
 * 智能体配置（2026-11-30：原配置页收编为单页 Tab 入口）
 * 原 模型/插件技能/MCP/智能体/容器配置 五页的表单原样收编（组件未改，
 * 选租户直改或「所有租户」模式照旧）；模板对账与统一下发在「配置同步」页。
 */
export function AgentConfigEditor() {
  const [tab, setTab] = useState<Tab>("models");

  return (
    <div className="space-y-4">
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
      {tab === "extensions" && <TenantExtensionManager />}
      {tab === "mcp" && <TenantMcpManager />}
      {tab === "agents" && <TenantAgentManager />}
      {tab === "config" && <TenantConfigManager />}

      <p className="text-xs text-gray-400">
        说明：各页签可选租户直改或「所有租户」模式统一下发（原功能不变）；模板对账与全量同步在「配置同步」页。
      </p>
    </div>
  );
}
