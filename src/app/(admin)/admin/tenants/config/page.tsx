import { requirePermission } from "@/lib/auth/permission";
import { TenantConfigManager } from "@/components/tenant/TenantConfigManager";

export default async function TenantConfigPage() {
  await requirePermission("tenant:config:list");
  return <TenantConfigManager />;
}
