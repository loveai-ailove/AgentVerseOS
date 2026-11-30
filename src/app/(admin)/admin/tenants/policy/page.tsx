import { requirePermission } from "@/lib/auth/permission";
import { TenantPolicyManager } from "@/components/tenant/TenantPolicyManager";

export default async function TenantPolicyPage() {
  await requirePermission("tenant:policy:list");
  return <TenantPolicyManager />;
}
