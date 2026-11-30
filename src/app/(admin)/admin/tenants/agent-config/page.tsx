import { requirePermission } from "@/lib/auth/permission";
import { AgentConfigEditor } from "@/components/tenant/AgentConfigEditor";

export default async function AgentConfigPage() {
  await requirePermission("tenant:agentconfig:list");
  return <AgentConfigEditor />;
}
