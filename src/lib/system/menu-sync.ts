/**
 * 菜单幂等同步（2026-11-26 P1）
 *
 * 存量库没有 P1 新增的租户子菜单（智能体配置/插件技能/MCP）。
 * 本模块在 server 启动时（instrumentation register）幂等处理：
 * - 只认「已存在租户管理根菜单」的库（全新安装走 bootstrap，不重复建）
 * - 菜单按 path 判重；按钮权限按 parentId+perms 判重
 * - 幂等改名：根目录 租户管理→容器管理；子页 容器管理→容器列表
 * - 删除废弃菜单：网关状态（服务器状态已并入工作台）
 * - 新建的菜单授予「已拥有任一租户子菜单」的角色（侧栏立即可见）
 */
import { MenuType, Status } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";

export const TENANT_ROOT_PATH = "/admin/tenants";

export const TENANT_FEATURE_MENUS = [
  {
    name: "智能体配置",
    path: "/admin/tenants/agents",
    component: "admin/tenants/agents/page",
    perms: "tenant:agent:list",
    orderNum: 6,
  },
  {
    name: "插件 & 技能",
    path: "/admin/tenants/extensions",
    component: "admin/tenants/extensions/page",
    perms: "tenant:ext:list",
    orderNum: 7,
  },
  {
    name: "MCP 管理",
    path: "/admin/tenants/mcp",
    component: "admin/tenants/mcp/page",
    perms: "tenant:mcp:list",
    orderNum: 8,
  },
  {
    name: "统一策略",
    path: "/admin/tenants/policy",
    component: "admin/tenants/policy/page",
    perms: "tenant:policy:list",
    orderNum: 9,
  },
] as const;

/** 存量菜单改名（path → 目标名；幂等）：父目录租户管理→容器管理；子页容器管理→容器列表 */
const MENU_RENAMES: Array<{ path: string; name: string; type: MenuType }> = [
  { path: "/admin/tenants", name: "容器管理", type: MenuType.DIRECTORY },
  { path: "/admin/tenants/containers", name: "容器列表", type: MenuType.MENU },
];

/** 需删除的存量菜单（2026-11-26 菜单收敛：网关状态与容器列表重复，服务器状态已并入工作台） */
const MENUS_TO_REMOVE = ["/admin/tenants/status"] as const;

export const TENANT_FEATURE_BUTTONS = [
  { path: "/admin/tenants/agents", name: "保存智能体配置", perms: "tenant:agent:manage" },
  { path: "/admin/tenants/extensions", name: "插件/技能开关", perms: "tenant:ext:manage" },
  { path: "/admin/tenants/mcp", name: "编辑 MCP", perms: "tenant:mcp:manage" },
  { path: "/admin/tenants/policy", name: "保存并下发统一策略", perms: "tenant:policy:manage" },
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

  // 2) 删除已废弃菜单（网关状态 + 其按钮子项 + 角色关联）
  for (const p of MENUS_TO_REMOVE) {
    const m = await prisma.sysMenu.findFirst({ where: { path: p } });
    if (!m) continue;
    const children = await prisma.sysMenu.findMany({ where: { parentId: m.id }, select: { id: true } });
    await prisma.sysRoleMenu.deleteMany({ where: { menuId: { in: [m.id, ...children.map((c) => c.id)] } } });
    await prisma.sysMenu.deleteMany({ where: { id: { in: [m.id, ...children.map((c) => c.id)] } } });
    console.log(`[menu-sync] 已删除废弃菜单 ${p}（id=${m.id}）`);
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
