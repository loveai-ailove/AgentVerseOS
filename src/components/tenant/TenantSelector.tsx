"use client";

/**
 * 租户选择器（2026-11-27；2026-11-30 语义更新）：第一项固定「所有租户」，各配置页默认选中。
 * 选「所有租户」= 模板修改模式：保存写入出厂模板（AgentTemplate 新版本，不碰容器），
 * 下发在「配置同步」页执行；选具体租户 = 直改该租户的个人配置。
 */
export const ALL_TENANTS = "__all__";

export interface TenantOpt {
  id: string;
  gatewayPort: number;
  containerState: string;
}

export function TenantSelector({
  tenants,
  value,
  onChange,
}: {
  tenants: TenantOpt[];
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="rounded-lg border border-gray-200 px-3 py-2 text-sm"
    >
      <option value={ALL_TENANTS}>
        所有租户（统一模板 · {tenants.length} 个租户）
      </option>
      {tenants.map((t) => (
        <option key={t.id} value={t.id}>
          {t.id}（:{t.gatewayPort} · {t.containerState}）
        </option>
      ))}
    </select>
  );
}

/** 「所有租户」模式下的模板租户：优先取第一个运行中的容器（清单类需在线），否则第一个 */
export function templateTenant(tenants: TenantOpt[]): TenantOpt | null {
  if (!tenants.length) return null;
  return tenants.find((t) => t.containerState === "running") ?? tenants[0];
}
