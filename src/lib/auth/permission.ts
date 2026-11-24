import { redirect } from "next/navigation";
import { requireLogin } from "@/lib/auth/current-user";
import { buildSidebarTree } from "@/lib/system/tree";
import type { CurrentUser } from "@/types/auth";
import type { SidebarMenuItem } from "@/types/system";

export function hasPermission(user: CurrentUser, permission: string) {
  return user.isAdmin || user.permissions.includes(permission);
}

export async function requirePermission(permission: string) {
  const user = await requireLogin();

  if (!hasPermission(user, permission)) {
    // hasPermission 对管理员恒真，走到这里必为普通用户。
    // 不能 redirect("/admin")：/admin 工作台本身要求 system:dashboard:view，
    // 普通用户会陷入 /admin → /admin 的 307 无限循环（ERR_TOO_MANY_REDIRECTS）。
    // 普通用户没有管理面 → 分流到自己的聊天实例（无实例时 handoff 返回友好页面）。
    redirect(`/api/chat-handoff?tenant=${encodeURIComponent(user.username)}`);
  }

  return user;
}

export function assertPermission(user: CurrentUser, permission: string) {
  if (!hasPermission(user, permission)) {
    throw new Error("FORBIDDEN");
  }
}

export function getSidebarMenus(user: CurrentUser) {
  const menus: Array<Omit<SidebarMenuItem, "children">> = user.menus
    .filter((menu) => menu.type !== "BUTTON" && menu.visible && menu.path)
    .map((menu) => ({
      id: menu.id,
      parentId: menu.parentId,
      name: menu.name,
      path: menu.path,
      type: menu.type === "DIRECTORY" ? "DIRECTORY" : "MENU",
      icon: menu.icon,
      orderNum: menu.orderNum,
    }));

  return buildSidebarTree(menus);
}
