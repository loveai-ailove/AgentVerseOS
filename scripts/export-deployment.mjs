#!/usr/bin/env node
/**
 * 部署包导出（2026-12-03 二期，seed-deployment.mjs 的逆向配套）：
 * 从当前库导出模板最新版 + 标准清单到 assets/deployment/template.json + packages.json。
 * 交付/备份载体，可进 git；不含真实密钥（模板配置仅 ${NAME} 引用），不含安装状态
 * （oc_package_install 由新服务器下发时重建）。
 *
 * 用法：node scripts/export-deployment.mjs [deploymentDir] [templateName]
 *   deploymentDir 缺省 assets/deployment；templateName 缺省 = 活跃模板（oc_setting）。
 *   MySQL 容器自动探测（admin-system-mysql / ai-admin-mysql），可用 MYSQL_CONTAINER 覆盖。
 * 管理端 UI 也有等价入口：「智能体配置 → 导出 JSON」「标准清单 → 导出清单」。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const dir = process.argv[2] ?? "assets/deployment";
const wantName = process.argv[3] ?? "";

function envOf(key, fallback) {
  if (process.env[key]) return process.env[key];
  try {
    const txt = fs.readFileSync(".env", "utf8");
    const m = txt.match(new RegExp(`^${key}=["']?([^"'\n]+)["']?`, "m"));
    if (m) return m[1];
  } catch { /* .env 不存在 */ }
  return fallback;
}
const mysqlRootPassword = envOf("MYSQL_ROOT_PASSWORD", "");

// 递归排序对象键（与 agent-template.ts 的 stable/templateHash 同步维护）：
// MySQL JSON 读回键序与写入不同，历史行的 files_hash 是旧键序产物，导出时按内容重算才自洽
function stable(v) {
  if (Array.isArray(v)) return v.map(stable);
  if (v != null && typeof v === "object") {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = stable(v[k]);
    return o;
  }
  return v;
}

function mysqlContainer() {
  if (process.env.MYSQL_CONTAINER) return process.env.MYSQL_CONTAINER;
  const r = spawnSync("docker", ["ps", "--format", "{{.Names}}"], { encoding: "utf8" });
  const names = (r.stdout || "").split("\n").map((s) => s.trim());
  for (const n of ["admin-system-mysql", "ai-admin-mysql"]) if (names.includes(n)) return n;
  throw new Error("未找到运行中的 MySQL 容器（admin-system-mysql / ai-admin-mysql），可用 MYSQL_CONTAINER 指定");
}

// -N -r：去表头、原始输出（JSON 不被客户端二次转义）；密码经 docker exec -e 注入
const mysqlRaw = (sql) => {
  const args = ["exec", "-i", "-e", `MYSQL_PW=${mysqlRootPassword}`, mysqlContainer(), "sh", "-c",
    'mysql -uroot -p"$MYSQL_PW" -N -r --default-character-set=utf8mb4 admin_system'];
  const r = spawnSync("docker", args, {
    input: `SET NAMES utf8mb4;\n${sql}`,
    env: process.env,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) {
    throw new Error(`mysql 执行失败：${(r.stderr || r.stdout || "").slice(-400)}`);
  }
  return r.stdout.trim();
};

function main() {
  const active = wantName || mysqlRaw(`SELECT \`value\` FROM oc_setting WHERE \`key\`='agent_template.active';`) || "default";
  const tplRaw = mysqlRaw(
    `SELECT JSON_OBJECT('name',name,'version',version,'note',note,'files',files,'filesHash',files_hash) ` +
    `FROM agent_template WHERE name='${active.replace(/'/g, "''")}' ORDER BY version DESC LIMIT 1;`,
  );
  if (!tplRaw || tplRaw === "NULL") throw new Error(`模板 ${active} 不存在，无法导出`);
  const tpl = JSON.parse(tplRaw);
  tpl.filesHash = crypto.createHash("sha256").update(JSON.stringify(stable(tpl.files))).digest("hex");
  tpl.exportedAt = new Date().toISOString();

  const pkgRaw = mysqlRaw(
    `SELECT JSON_ARRAYAGG(JSON_OBJECT('kind',kind,'spec',spec,'sourceType',source_type,` +
    `'displayName',display_name,'version',version,'note',note,'enabled',enabled=1)) FROM oc_package;`,
  );
  const items = (!pkgRaw || pkgRaw === "NULL" ? [] : JSON.parse(pkgRaw))
    .map((it) => ({ ...it, enabled: !!it.enabled }))
    .sort((a, b) => (a.kind === b.kind ? a.spec.localeCompare(b.spec) : a.kind.localeCompare(b.kind)));

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "template.json"), JSON.stringify(tpl, null, 2) + "\n", "utf8");
  fs.writeFileSync(path.join(dir, "packages.json"), JSON.stringify({ items, exportedAt: new Date().toISOString() }, null, 2) + "\n", "utf8");
  console.log(`已导出 ${dir}/template.json（${tpl.name} v${tpl.version}，hash=${String(tpl.filesHash).slice(0, 8)}）`);
  console.log(`已导出 ${dir}/packages.json（${items.length} 条；不含安装状态与真实密钥）`);
}

try {
  main();
} catch (e) {
  console.error(`[export-deployment] 失败：${e.message}`);
  process.exit(1);
}