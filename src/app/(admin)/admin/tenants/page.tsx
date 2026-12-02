import { redirect } from "next/navigation";

/**
 * 容器管理是目录型菜单（sys_menu.type = DIRECTORY），本身没有概览页。
 * 与 /admin/system、/admin/logs 保持一致：落到第一个子菜单，避免直链 404。
 */
export default function AdminTenantsPage() {
  redirect("/admin/tenants/containers");
}
