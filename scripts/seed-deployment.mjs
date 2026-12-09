#!/usr/bin/env node
/**
 * 部署包 seed（2026-12-03 二期）：导入 assets/deployment/template.json + packages.json。
 * 幂等可重复执行：模板已存在且内容一致则跳过；已存在但内容不同也跳过并提示
 * （不覆盖已有配置，需更新请在管理端「导入 JSON」）；清单按 kind+spec 查重跳过。
 *
 * 新服务器「两步部署」：install.sh 装完系统后跑本脚本写入模板与标准清单（并设活跃模板），
 * 再到管理端「配置同步 → 同步全部租户」+「标准清单 → 勾选下发」完成安装（容器需通网）。
 * API Key 不在部署包内（配置仅 ${NAME} 引用），需在凭据库/模型配置另行录入。
 * 自研技能不随部署包分发：新服务器就绪后到管理端「技能导入」上传技能包（zip/tar.gz）即可。
 *
 * 用法：node scripts/seed-deployment.mjs [deploymentDir]
 *   deploymentDir 缺省 assets/deployment；两份 JSON 都不存在时直接跳过。
 *   MySQL 容器自动探测（admin-system-mysql / ai-admin-mysql），可用 MYSQL_CONTAINER 覆盖。
 *
 * 注意：detectSource 副本需与 src/lib/tenant/clawhub.ts 保持同步。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const dir = process.argv[2] ?? "assets/deployment";

// .env 简单解析（与 seed-agent-template.mjs 同惯例）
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

function mysqlContainer() {
  if (process.env.MYSQL_CONTAINER) return process.env.MYSQL_CONTAINER;
  const r = spawnSync("docker", ["ps", "--format", "{{.Names}}"], { encoding: "utf8" });
  const names = (r.stdout || "").split("\n").map((s) => s.trim());
  for (const n of ["admin-system-mysql", "ai-admin-mysql"]) if (names.includes(n)) return n;
  throw new Error("未找到运行中的 MySQL 容器（admin-system-mysql / ai-admin-mysql），可用 MYSQL_CONTAINER 指定");
}

// 密码经 docker exec -e 注入（宿主机 env 不会自动进容器；SQL 由 stdin 管道送入）；-N -r 便于读回 JSON
const mysql = (sql) => {
  const args = ["exec", "-i", "-e", `MYSQL_PW=${mysqlRootPassword}`, mysqlContainer(), "sh", "-c",
    'mysql -uroot -p"$MYSQL_PW" -N -r --default-character-set=utf8mb4 admin_system'];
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

const sqlEscape = (s) => `'${String(s).replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
const queryNum = (sql) => Number((mysql(sql).match(/(\d+)\s*$/m) ?? [])[1] ?? 0);

// 递归排序对象键（与 agent-template.ts 的 stable/templateHash 同步维护：
// MySQL JSON 列读回键序与写入不同，hash/比对必须键序无关）
function stable(v) {
  if (Array.isArray(v)) return v.map(stable);
  if (v != null && typeof v === "object") {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = stable(v[k]);
    return o;
  }
  return v;
}
const stableJson = (v) => JSON.stringify(stable(v));
const stableHash = (v) => crypto.createHash("sha256").update(stableJson(v)).digest("hex");

// detectSource 副本（与 clawhub.ts 同步维护）
function detectSource(kind, spec) {
  const s = String(spec || "").trim();
  if (!s) return "clawhub";
  if (/^npm:/i.test(s)) return "npm";
  if (/^skills-sh:/i.test(s)) return "skills-sh";
  if (/^marketplace:/i.test(s)) return "marketplace";
  if (/^git[+:]|^git@/i.test(s)) return "git";
  if (/^https?:\/\//i.test(s)) return /(\.git|github\.com\/[^/]+\/[^/]+)$/i.test(s) ? "git" : kind === "skill" ? "git" : "path";
  if (/^(\/|\.\/|\.\.\/|~\/|file:)/.test(s)) return "path";
  if (/\.(tgz|tar\.gz|zip)$/i.test(s)) return "path";
  return "clawhub";
}

/** 模板导入：不存在则写入；已存在内容一致跳过，不一致也跳过（不覆盖已有配置）→ 设活跃指针 */
function seedTemplate() {
  const f = path.join(dir, "template.json");
  if (!fs.existsSync(f)) {
    console.log(`未找到 ${f}，跳过模板导入`);
    return;
  }
  const j = JSON.parse(fs.readFileSync(f, "utf8"));
  const files = j.files ?? j; // 兼容完整导出包（含 files）或直接 files
  const name = String(j.name ?? "default").trim() || "default";
  if (!/^[\w.\-\u4e00-\u9fa5]{1,64}$/u.test(name)) throw new Error(`模板名称不合法：${name}`);
  if (files == null || typeof files !== "object" || files.openclaw == null || typeof files.openclaw !== "object") {
    throw new Error("template.json 缺少 files.openclaw（管控字段集）");
  }
  const filesJson = JSON.stringify(files);
  const hash = stableHash(files);
  // 幂等：内容比对为准（键序无关）；已有模板不被 seed 覆盖，更新走管理端导入
  const existingRaw = mysql(`SELECT files FROM agent_template WHERE name=${sqlEscape(name)};`).trim();
  if (existingRaw && existingRaw !== "NULL") {
    if (stableJson(JSON.parse(existingRaw)) === stableJson(files)) {
      console.log(`模板 ${name} 内容与部署包一致（hash=${hash.slice(0, 8)}），跳过导入`);
    } else {
      console.warn(`模板 ${name} 已存在且内容与部署包不同，跳过（不覆盖已有配置；如需更新请在管理端「导入 JSON」）`);
    }
  } else {
    const note = typeof j.note === "string" && j.note.trim() ? j.note.trim().slice(0, 200) : "部署包导入（seed-deployment）";
    mysql(
      `INSERT INTO agent_template (name, files, files_hash, note, created_by, updated_at) VALUES ` +
      `(${sqlEscape(name)}, ${sqlEscape(filesJson)}, ${sqlEscape(hash)}, ${sqlEscape(note)}, 'seed', NOW(3));\n`,
    );
    console.log(`模板 ${name} 已写入（hash=${hash.slice(0, 8)}）`);
  }
  // 设活跃模板（oc_setting.updated_at 无 DB 默认值，显式 NOW(3)）
  mysql(
    `INSERT INTO oc_setting (\`key\`, \`value\`, updated_at) VALUES ('agent_template.active', ${sqlEscape(name)}, NOW(3)) ` +
    `ON DUPLICATE KEY UPDATE \`value\`=VALUES(\`value\`), updated_at=NOW(3);\n`,
  );
  console.log(`活跃模板已设为 ${name}（租户需到管理端「配置同步」显式同步全部租户生效）`);
}

/** 标准清单导入：kind+spec 查重跳过；不触发下发（安装到容器需管理端「下发」） */
function seedPackages() {
  const f = path.join(dir, "packages.json");
  if (!fs.existsSync(f)) {
    console.log(`未找到 ${f}，跳过清单导入`);
    return;
  }
  const j = JSON.parse(fs.readFileSync(f, "utf8"));
  const items = Array.isArray(j.items) ? j.items : [];
  let created = 0;
  let skipped = 0;
  for (const it of items) {
    const kind = it?.kind === "skill" ? "skill" : "plugin";
    const spec = String(it?.spec ?? "").trim();
    if (!spec || /\s/.test(spec) || spec.length > 255) {
      console.warn(`跳过非法清单条目：${JSON.stringify(it).slice(0, 120)}`);
      continue;
    }
    const dup = queryNum(`SELECT COUNT(*) FROM oc_package WHERE kind=${sqlEscape(kind)} AND spec=${sqlEscape(spec)};`);
    if (dup > 0) {
      skipped += 1;
      continue;
    }
    const sourceType = String(it.sourceType || "").trim() || detectSource(kind, spec);
    const enabled = it.enabled === false ? 0 : 1;
    mysql(
      `INSERT INTO oc_package (kind, spec, source_type, display_name, version, note, enabled, created_by, updated_at) VALUES ` +
      `(${sqlEscape(kind)}, ${sqlEscape(spec)}, ${sqlEscape(sourceType)}, ` +
      `${it.displayName ? sqlEscape(String(it.displayName).slice(0, 191)) : "NULL"}, ` +
      `${it.version ? sqlEscape(String(it.version).slice(0, 64)) : "NULL"}, ` +
      `${it.note ? sqlEscape(String(it.note).slice(0, 500)) : "NULL"}, ` +
      `${enabled}, 'seed', NOW(3));\n`,
    );
    created += 1;
  }
  console.log(`标准清单：新增 ${created}，查重跳过 ${skipped}（到管理端「标准清单」勾选条目下发安装）`);
}

function main() {
  if (!fs.existsSync(dir)) {
    console.log(`部署包目录 ${dir} 不存在，跳过（交付包 = template.json + packages.json，见 README.md §8.2）`);
    return;
  }
  seedTemplate();
  seedPackages();
  console.log("完成。后续两步：① 管理端「配置同步」→ 同步全部租户；② 「标准清单」→ 勾选下发全部。自研技能在管理端「技能导入」上传。API Key 另在凭据库/模型配置录入。");
}

try {
  main();
} catch (e) {
  console.error(`[seed-deployment] 失败：${e.message}`);
  process.exit(1);
}