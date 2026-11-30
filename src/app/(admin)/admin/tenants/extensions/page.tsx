import { requirePermission } from "@/lib/auth/permission";
import { TenantExtensionManager } from "@/components/tenant/TenantExtensionManager";

export default async function TenantExtensionsPage() {
  await requirePermission("tenant:ext:list");
  return <TenantExtensionManager />;
}
