import { requirePermission } from "@/lib/auth/permission";
import { TenantMcpManager } from "@/components/tenant/TenantMcpManager";

export default async function TenantMcpPage() {
  await requirePermission("tenant:mcp:list");
  return <TenantMcpManager />;
}
