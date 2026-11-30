/**
 * 菜单幂等同步（2026-11-26 P1；2026-11-30 菜单收敛：配置入口合并）
 *
 * 存量库没有新增的租户子菜单。本模块在 server 启动时（instrumentation register）幂等处理：
 * - 只认「已存在租户管理根菜单」的库（全新安装走 bootstrap，不重复建）
 * - 菜单按 path 判重；按钮权限按 parentId+perms 判重
 * - 幂等改名：根目录 租户管理→容器管理；子页 容器管理→容器列表
 * - 删除废弃菜单：网关状态（2026-11-26）+ 配置入口拆散的 6 页（2026-11-30 并入智能体配置/配置同步）
 * - 新建的菜单授予「已拥有任一租户子菜单」的角色（侧栏立即可见）
 */
import { MenuType, Status } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";

export const TENANT_ROOT_PATH = "/admin/tenants";

export const TENANT_FEATURE_MENUS = [
  {
    name: "智能体配置",
    path: "/admin/tenants/agent-config",
    component: "admin/tenants/agent-config/page",
    perms: "tenant:agentconfig:list",
    orderNum: 6,
  },
  {
    name: "配置同步",
    path: "/admin/tenants/sync",
    component: "admin/tenants/sync/page",
    perms: "tenant:agentconfig:list",
    orderNum: 7,
  },
] as const;

/** 存量菜单改名（path → 目标名；幂等）：父目录租户管理→容器管理；子页容器管理→容器列表 */
const MENU_RENAMES: Array<{ path: string; name: string; type: MenuType }> = [
  { path: "/admin/tenants", name: "容器管理", type: MenuType.DIRECTORY },
  { path: "/admin/tenants/containers", name: "容器列表", type: MenuType.MENU },
];

/** 需删除的存量菜单（2026-11-30 配置入口合并：agents/extensions/mcp/policy/models/config 六页并入新两页，旧页面 302 兜底） */
const MENUS_TO_REMOVE = [
  "/admin/tenants/status",
  "/admin/tenants/agents",
  "/admin/tenants/extensions",
  "/admin/tenants/mcp",
  "/admin/tenants/policy",
  "/admin/tenants/models",
  "/admin/tenants/config",
] as const;

export const TENANT_FEATURE_BUTTONS = [
  { path: "/admin/tenants/agent-config", name: "保存配置模板", perms: "tenant:agentconfig:manage" },
  { path: "/admin/tenants/sync", name: "执行同步", perms: "tenant:agentconfig:sync" },
  { path: "/admin/tenants/sync", name: "配置回滚", perms: "tenant:agentconfig:rollback" },
] as const;

let running: Promise<void> | null = null;

/** 幂等入口（可重复调用，并发只跑一次） */
export function ensureTenantFeatureMenus(): Promise<void> {
  if (!running) {
    running = doSync()
      .then(() => {
        running = null;
      })
      .catch((e) => {
        running = null;
        console.warn("[menu-sync] 菜单同步失败（可忽略，稍后重试）:", e);
      });
  }
  return running;
}

async function doSync() {
  const root = await prisma.sysMenu.findFirst({
    where: { path: TENANT_ROOT_PATH, type: MenuType.DIRECTORY },
  });
  if (!root) return; // 全新库：bootstrap 会完整创建

  // 1) 幂等改名（父目录 / 容器页）
  for (const r of MENU_RENAMES) {
    if (r.path === TENANT_ROOT_PATH) {
      if (root.name !== r.name) {
        await prisma.sysMenu.update({ where: { id: root.id }, data: { name: r.name } });
        console.log(`[menu-sync] 菜单改名 ${r.path}: ${root.name} → ${r.name}`);
      }
    } else {
      const m = await prisma.sysMenu.findFirst({ where: { path: r.path } });
      if (m && m.name !== r.name) {
        await prisma.sysMenu.update({ where: { id: m.id }, data: { name: r.name } });
        console.log(`[menu-sync] 菜单改名 ${r.path}: ${m.name} → ${r.name}`);
      }
    }
  }

  // 2) 删除已废弃菜单（含其按钮子项 + 角色关联；先删子项再删父项，避 sys_menu 自引用 FK）
  for (const p of MENUS_TO_REMOVE) {
    const m = await prisma.sysMenu.findFirst({ where: { path: p } });
    if (!m) continue;
    const children = await prisma.sysMenu.findMany({ where: { parentId: m.id }, select: { id: true } });
    const childIds = children.map((c) => c.id);
    await prisma.sysRoleMenu.deleteMany({ where: { menuId: { in: [m.id, ...childIds] } } });
    if (childIds.length) await prisma.sysMenu.deleteMany({ where: { id: { in: childIds } } });
    await prisma.sysMenu.deleteMany({ where: { id: m.id } });
    console.log(`[menu-sync] 已删除废弃菜单 ${p}（id=${m.id}，含 ${childIds.length} 个按钮子项）`);
  }

  const childMenus = await prisma.sysMenu.findMany({
    where: { parentId: root.id },
    select: { id: true },
  });
  const roleRows = await prisma.sysRoleMenu.findMany({
    where: { menuId: { in: childMenus.map((m) => m.id) } },
    select: { roleId: true },
  });
  const roleIds = [...new Set(roleRows.map((r) => r.roleId))];

  const createdIds: number[] = [];

  for (const m of TENANT_FEATURE_MENUS) {
    let menu = await prisma.sysMenu.findFirst({ where: { path: m.path } });
    if (!menu) {
      menu = await prisma.sysMenu.create({
        data: {
          parentId: root.id,
          name: m.name,
          type: MenuType.MENU,
          path: m.path,
          component: m.component,
          perms: m.perms,
          orderNum: m.orderNum,
          status: Status.ACTIVE,
        },
      });
      createdIds.push(menu.id);
    }
    for (const b of TENANT_FEATURE_BUTTONS.filter((x) => x.path === m.path)) {
      const btn = await prisma.sysMenu.findFirst({
        where: { parentId: menu.id, perms: b.perms },
      });
      if (!btn) {
        const created = await prisma.sysMenu.create({
          data: {
            parentId: menu.id,
            name: b.name,
            type: MenuType.BUTTON,
            perms: b.perms,
            orderNum: 99,
            visible: false,
            status: Status.ACTIVE,
          },
        });
        createdIds.push(created.id);
      }
    }
  }

  if (createdIds.length && roleIds.length) {
    await prisma.sysRoleMenu.createMany({
      data: roleIds.flatMap((roleId) =>
        createdIds.map((menuId) => ({ roleId, menuId })),
      ),
      skipDuplicates: true,
    });
    console.log(`[menu-sync] 新增 ${createdIds.length} 个菜单项，授权 ${roleIds.length} 个角色`);
  }
}
