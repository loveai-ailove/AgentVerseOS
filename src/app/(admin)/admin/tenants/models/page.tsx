import { requirePermission } from "@/lib/auth/permission";
import { TenantModelManager } from "@/components/tenant/TenantModelManager";

export default async function TenantModelsPage() {
  await requirePermission("tenant:model:list");
  return <TenantModelManager />;
}
