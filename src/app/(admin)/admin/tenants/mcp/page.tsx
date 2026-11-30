import { redirect } from "next/navigation";

// 2026-11-30 配置入口合并：本页并入「智能体配置」（出厂模板编辑），保留路由 302 兜底旧书签。
export default function RedirectPage() {
  redirect("/admin/tenants/agent-config");
}
