import { requirePermission } from "@/lib/auth/permission";
import { TenantAgentManager } from "@/components/tenant/TenantAgentManager";

export default async function TenantAgentPage() {
  await requirePermission("tenant:agent:list");
  return <TenantAgentManager />;
}
