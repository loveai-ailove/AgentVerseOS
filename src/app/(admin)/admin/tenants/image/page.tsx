import { requirePermission } from "@/lib/auth/permission";
import { TenantImageManager } from "@/components/tenant/TenantImageManager";

export default async function TenantImagePage() {
  await requirePermission("tenant:image:list");
  return <TenantImageManager />;
}
