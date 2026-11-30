import { requirePermission } from "@/lib/auth/permission";
import { SyncStatusTable } from "@/components/tenant/SyncStatusTable";

export default async function TenantSyncPage() {
  await requirePermission("tenant:agentconfig:list");
  return <SyncStatusTable />;
}
