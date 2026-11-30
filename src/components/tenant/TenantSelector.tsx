"use client";

/**
 * 租户选择器（2026-11-27）：第一项固定「所有租户」，各配置页默认选中。
 * 选「所有租户」时，保存 = 同步所有容器（走统一策略 / 各页批量接口）。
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
        所有租户（{tenants.length}）· 保存同步全部容器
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
