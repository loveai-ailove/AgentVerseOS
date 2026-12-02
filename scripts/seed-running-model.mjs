/**
 * 幂等种子：把 .env 里的模型（TENANT_MODEL_*）显式灌进 oc_model 平台目录。
 * 注意（2026-12-02）：租户供给不再读 .env 兜底；目录为空时租户不显示任何模型，
 * 需要在此模型录入目录（或用管理后台「模型配置」新增）后再「下发到全部租户」。
 * 语义：
 *  - 不存在 → 插入（enabled=1）
 *  - 已存在 → 不覆盖既有字段（管理员在 UI 改过的值优先）
 *  - 目录中没有任何 is_default=1 且本模型启用 → 把本模型设为唯一默认
 * 可重复执行，第二次起应为 no-op。
 *
 * 运行：node scripts/seed-running-model.mjs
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

const providerId = process.env.TENANT_MODEL_PROVIDER || "szr";
const modelId = process.env.TENANT_MODEL_ID || "Qwen3.8";
const baseUrl = process.env.TENANT_MODEL_BASE_URL || "";
const apiKey = process.env.TENANT_MODEL_API_KEY || "";
const id = `${providerId}/${modelId}`;
if (!baseUrl || !apiKey) {
  console.error("缺少 TENANT_MODEL_BASE_URL / TENANT_MODEL_API_KEY，退出");
  process.exit(1);
}

const conn = await mysql.createConnection({
  host: process.env.DATABASE_HOST || "localhost",
  port: Number(process.env.DATABASE_PORT || 3306),
  user: process.env.DATABASE_USER || "root",
  password: process.env.DATABASE_PASSWORD || "",
  database: process.env.DATABASE_NAME || "admin_system",
  charset: "utf8mb4",
});

try {
  await conn.beginTransaction();
  // 已存在则 no-op（保留 UI 改过的值）
  await conn.execute(
    `INSERT INTO oc_model (id, provider_id, model_id, base_url, api_key, api, display_name, ctx, enabled, is_default, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'openai-completions', ?, 131072, 1, 0, NOW(3), NOW(3))
     ON DUPLICATE KEY UPDATE id = id`,
    [id, providerId, modelId, baseUrl, apiKey, modelId],
  );
  const [[row]] = await conn.execute(
    "SELECT id, enabled, is_default FROM oc_model WHERE id = ? FOR UPDATE",
    [id],
  );
  if (row.enabled === 0) {
    console.log(`${id} 已存在但处于停用状态，保持不动（如需默认请先在 UI 启用）`);
    await conn.commit();
    process.exit(0);
  }
  const [[def]] = await conn.execute(
    "SELECT COUNT(*) AS n FROM oc_model WHERE is_default = 1",
  );
  if (def.n === 0) {
    await conn.execute("UPDATE oc_model SET is_default = 1 WHERE id = ?", [id]);
    console.log(`${id}：目录中无默认模型，已将其设为默认`);
  } else {
    console.log(`${id}：已存在（is_default=${row.is_default}），目录默认未变动，no-op`);
  }
  await conn.commit();
  console.log("完成");
} catch (e) {
  await conn.rollback();
  throw e;
} finally {
  await conn.end();
}
