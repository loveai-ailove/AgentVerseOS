#!/usr/bin/env node
/**
 * 智能体配置模板初始 seed（一次性，可重复执行——已存在模板则跳过）。
 *
 * 从指定租户（默认 t1）的 state 提取管控字段 + 人设文件，作为 agent_template 的 default 模板。
 * 用法：node scripts/seed-agent-template.mjs [tenantId] [stateDir]
 *   stateDir 缺省 = <TENANT_STATE_ROOT>/<tenantId>/state（双布局自动兼容）
 *
 * 注意：MANAGED_PATHS 副本需与 src/lib/tenant/agent-template.ts 保持同步。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";

const tenantId = process.argv[2] ?? "t1";

// .env 简单解析（缺省值退回运行时派生规则）
function envOf(key, fallback) {
  if (process.env[key]) return process.env[key];
  try {
    const txt = fs.readFileSync(".env", "utf8");
    const m = txt.match(new RegExp(`^${key}=["']?([^"'\n]+)["']?`, "m"));
    if (m) return m[1];
  } catch { /* .env 不存在 */ }
  return fallback;
}
const stateRoot = envOf("TENANT_STATE_ROOT", path.resolve("tenants"));
const mysqlRootPassword = envOf("MYSQL_ROOT_PASSWORD", "");

// —— MANAGED_PATHS 副本（与 agent-template.ts 同步维护）——
const MANAGED_PATHS = [
  "agents.defaults.model.primary",
  "agents.entries.main.identity",
  "agents.defaults.compaction",
  "models.providers",
  "tools.profile",
  "tools.allow",
  "tools.alsoAllow",
  "tools.deny",
  "tools.web.search.enabled",
  "tools.web.fetch.enabled",
  "plugins.entries",
  "skills.entries",
  "mcp.servers",
  "memory.search",
  "ui.prefs",
  "gateway.auth.trustedProxy",
];
const PERSONA_FILES = ["AGENTS.md", "IDENTITY.md", "SOUL.md"];

function getPath(obj, p) {
  let cur = obj;
  for (const k of p.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = cur[k];
  }
  return cur;
}
function setPath(obj, p, value) {
  const keys = p.split(".");
  let cur = obj;
  for (const k of keys.slice(0, -1)) {
    if (cur[k] == null || typeof cur[k] !== "object" || Array.isArray(cur[k])) cur[k] = {};
    cur = cur[k];
  }
  cur[keys[keys.length - 1]] = value;
}

async function resolveStateDir() {
  if (process.argv[3]) return process.argv[3];
  const base = path.join(stateRoot, tenantId);
  try {
    const st = await fsp.stat(path.join(base, "openclaw.json"));
    if (st.isFile()) return base; // <tid>/ 直布局
  } catch { /* fallthrough */ }
  return path.join(base, "state"); // <tid>/state 布局
}

// 密码经 docker exec -e 注入（宿主机 env 不会自动进容器；SQL 由 stdin 管道送入）
const mysql = (sql) => {
  const args = ["exec", "-i", "-e", `MYSQL_PW=${mysqlRootPassword}`, "ai-admin-mysql", "sh", "-c",
    'mysql -uroot -p"$MYSQL_PW" --default-character-set=utf8mb4 admin_system'];
  const r = spawnSync("docker", args, {
    input: `SET NAMES utf8mb4;\n${sql}`,
    env: process.env,
    encoding: "utf8",
    timeout: 30_000,
  });
  if (r.status !== 0) {
    throw new Error(`mysql 执行失败：${(r.stderr || r.stdout || "").slice(-400)}`);
  }
  return r.stdout;
};

const sqlEscape = (s) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;

async function main() {
  // 已有模板则跳过
  const existing = mysql("SELECT COUNT(*) AS n FROM agent_template;");
  const n = Number((existing.match(/(\d+)\s*$/m) ?? [])[1] ?? 0);
  if (n > 0) {
    console.log(`agent_template 已有 ${n} 个模板，跳过 seed。`);
    return;
  }

  const stateDir = await resolveStateDir();
  const cfgRaw = await fsp.readFile(path.join(stateDir, "openclaw.json"), "utf8");
  const cfg = JSON.parse(cfgRaw);

  const openclaw = {};
  for (const p of MANAGED_PATHS) {
    const v = getPath(cfg, p);
    if (v !== undefined) setPath(openclaw, p, v);
  }
  const personas = {};
  for (const name of PERSONA_FILES) {
    try {
      personas[name] = await fsp.readFile(path.join(stateDir, "workspace", name), "utf8");
    } catch {
      personas[name] = "";
    }
  }
  const files = { openclaw, personas };
  const filesJson = JSON.stringify(files);
  const hash = crypto.createHash("sha256").update(filesJson).digest("hex");

  mysql(
    `INSERT INTO agent_template (name, files, files_hash, note, created_by, updated_at) VALUES ` +
    `('default', ${sqlEscape(filesJson)}, ${sqlEscape(hash)}, ${sqlEscape(`初始模板：从租户 ${tenantId} 提取（seed 脚本）`)}, ${sqlEscape("seed")}, NOW(3));\n`,
  );
  console.log(`模板 default 已写入（来源租户 ${tenantId}，hash=${hash.slice(0, 8)}，管控键 ${Object.keys(openclaw).length} 个顶层 / 人设 ${Object.keys(personas).length} 个文件）`);
}

main().catch((e) => {
  console.error(`[seed-agent-template] 失败：${e.message}`);
  process.exit(1);
});
