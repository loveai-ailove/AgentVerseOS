import { requirePermission } from "@/lib/auth/permission";
import { TenantLogViewer } from "@/components/tenant/TenantLogViewer";

export default async function TenantLogsPage() {
  await requirePermission("tenant:logs:list");
  return <TenantLogViewer />;
}
