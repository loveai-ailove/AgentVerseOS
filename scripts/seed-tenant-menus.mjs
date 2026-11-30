/**
 * 幂等菜单种子：给非空库补 "租户管理" 目录 + 菜单 + 按钮，并挂给超级管理员角色。
 * bootstrap.ts 只在空库跑，本脚本用于已在运行的库。可重复执行（已存在则跳过）。
 * 注意：server 启动时的 menu-sync.ts 会自动同步同样的菜单，本脚本主要用于离线修复。
 *
 * 2026-11-30 配置入口合并：模型/容器配置/插件技能/MCP/智能体/统一策略六页
 * 收敛为「智能体配置」+「配置同步」两页（旧页面 302 兕底）。
 *
 * 运行：node scripts/seed-tenant-menus.mjs
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

const require = createRequire(import.meta.url);
const mysql = require("mysql2/promise");

function loadEnv() {
  const p = path.join(process.cwd(), ".env");
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
}
loadEnv();

// "租户管理" 目录 + 5 菜单 + 5 按钮（与 bootstrap.ts / menu-sync.ts 保持一致）
const DIRECTORY = {
  name: "租户管理",
  type: "DIRECTORY",
  path: "/admin/tenants",
  component: "admin/tenants",
  icon: "server",
  orderNum: 3,
};
const MENUS = [
  { name: "容器管理", path: "/admin/tenants/containers", component: "admin/tenants/containers/page", perms: "tenant:ops:list", orderNum: 1 },
  { name: "镜像升级", path: "/admin/tenants/image", component: "admin/tenants/image/page", perms: "tenant:image:list", orderNum: 2 },
  { name: "容器日志", path: "/admin/tenants/logs", component: "admin/tenants/logs/page", perms: "tenant:logs:list", orderNum: 4 },
  { name: "智能体配置", path: "/admin/tenants/agent-config", component: "admin/tenants/agent-config/page", perms: "tenant:agentconfig:list", orderNum: 6 },
  { name: "配置同步", path: "/admin/tenants/sync", component: "admin/tenants/sync/page", perms: "tenant:agentconfig:list", orderNum: 7 },
];
const BUTTONS = [
  { menuPath: "/admin/tenants/containers", name: "容器操作", perms: "tenant:ops:manage" },
  { menuPath: "/admin/tenants/image", name: "镜像升级", perms: "tenant:image:manage" },
  { menuPath: "/admin/tenants/agent-config", name: "保存配置模板", perms: "tenant:agentconfig:manage" },
  { menuPath: "/admin/tenants/sync", name: "执行同步", perms: "tenant:agentconfig:sync" },
  { menuPath: "/admin/tenants/sync", name: "配置回滚", perms: "tenant:agentconfig:rollback" },
];

const conn = await mysql.createConnection({
  host: process.env.DATABASE_HOST || "localhost",
  port: Number(process.env.DATABASE_PORT) || 3306,
  user: process.env.DATABASE_USER || "root",
  password: process.env.DATABASE_PASSWORD || "",
  database: process.env.DATABASE_NAME || "admin_system",
  allowPublicKeyRetrieval: true,
});

try {
  const [[role]] = await conn.query("SELECT id FROM sys_role WHERE code='admin' LIMIT 1");
  if (!role) throw new Error("未找到 admin 角色");

  // 目录
  const [[dir]] = await conn.query("SELECT id FROM sys_menu WHERE path=? AND type='DIRECTORY' LIMIT 1", [DIRECTORY.path]);
  let dirId = dir?.id;
  if (!dirId) {
    const [r] = await conn.query(
      "INSERT INTO sys_menu (parent_id, name, type, path, component, icon, order_num, visible, status, updated_at) VALUES (NULL, ?, 'DIRECTORY', ?, ?, ?, ?, 1, 'ACTIVE', NOW(3))",
      [DIRECTORY.name, DIRECTORY.path, DIRECTORY.component, DIRECTORY.icon, DIRECTORY.orderNum],
    );
    dirId = r.insertId;
    console.log(`+ 目录 ${DIRECTORY.name} (#${dirId})`);
  } else {
    console.log(`= 目录 ${DIRECTORY.name} 已存在 (#${dirId})`);
  }

  // 5 菜单
  const menuIdByPath = {};
  for (const m of MENUS) {
    const [[row]] = await conn.query("SELECT id FROM sys_menu WHERE path=? AND type='MENU' LIMIT 1", [m.path]);
    let id = row?.id;
    if (!id) {
      const [r] = await conn.query(
        "INSERT INTO sys_menu (parent_id, name, type, path, component, perms, order_num, visible, status, updated_at) VALUES (?, ?, 'MENU', ?, ?, ?, ?, 1, 'ACTIVE', NOW(3))",
        [dirId, m.name, m.path, m.component, m.perms, m.orderNum],
      );
      id = r.insertId;
      console.log(`+ 菜单 ${m.name} (#${id})`);
    } else {
      console.log(`= 菜单 ${m.name} 已存在 (#${id})`);
    }
    menuIdByPath[m.path] = id;
  }

  // 4 按钮
  const buttonIds = [];
  for (const b of BUTTONS) {
    const parentId = menuIdByPath[b.menuPath];
    const [[row]] = await conn.query(
      "SELECT id FROM sys_menu WHERE parent_id=? AND perms=? AND type='BUTTON' LIMIT 1",
      [parentId, b.perms],
    );
    let id = row?.id;
    if (!id) {
      const [r] = await conn.query(
        "INSERT INTO sys_menu (parent_id, name, type, perms, order_num, visible, status, updated_at) VALUES (?,?, 'BUTTON',?,?,0,'ACTIVE', NOW(3))",
        [parentId, b.name, b.perms, 99],
      );
      id = r.insertId;
      console.log(`+ 按钮 ${b.name} (#${id})`);
    } else {
      console.log(`= 按钮 ${b.name} 已存在 (#${id})`);
    }
    buttonIds.push(id);
  }

  // 确保所有相关菜单都挂给 admin 角色（含已存在的）
  const allIds = new Set([dirId, ...Object.values(menuIdByPath), ...buttonIds]);
  for (const id of allIds) {
    const [[exists]] = await conn.query("SELECT 1 FROM sys_role_menu WHERE roleId=? AND menuId=?", [role.id, id]);
    if (!exists) {
      await conn.query("INSERT INTO sys_role_menu (roleId, menuId) VALUES (?,?)", [role.id, id]);
    }
  }
  console.log(`✓ 已完成，共涉及 ${allIds.size} 个菜单项，均已挂给 admin 角色`);
} finally {
  await conn.end();
}
