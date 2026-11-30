import { redirect } from "next/navigation";

// 2026-11-30 统一策略重定位为「配置同步」（模板 vs 租户对账），保留路由 302 兜底旧书签。
export default function RedirectPage() {
  redirect("/admin/tenants/sync");
}
