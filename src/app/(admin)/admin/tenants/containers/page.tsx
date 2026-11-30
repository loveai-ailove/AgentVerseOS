import { requirePermission } from "@/lib/auth/permission";
import { TenantContainerManager } from "@/components/tenant/TenantContainerManager";

export default async function TenantContainersPage() {
  await requirePermission("tenant:ops:list");
  return <TenantContainerManager />;
}
