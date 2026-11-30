#!/usr/bin/env node
/**
 * 给租户容器的 openclaw.json 写入产品 origin（合并，不覆盖已有），然后重启容器。
 * 用法:
 *   node set-allowed-origins.mjs --tenant t1 --container oc-t1 --origin http://192.168.10.129:3001
 *   node set-allowed-origins.mjs --all --origin http://192.168.10.129:3001   # 扫 /home/ming/openclaw-tenants/*
 *
 * 幂等：origin 已存在则只重启；openclaw.json 写前自动备份 .bak-<ts>。
 * 新租户供给（AI-Admin-System tenant 模块）落地后，此脚本仅作存量迁移/应急用。
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const TENANT_ROOT = "/home/ming/openclaw-tenants";
const args = process.argv.slice(2);
function getArg(name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

const origin = getArg("--origin");
if (!origin) {
  console.error("missing --origin <scheme://host:port>");
  process.exit(2);
}
const tenant = getArg("--tenant");
const container = getArg("--container");
const restart = args.includes("--no-restart") ? false : true;

let targets = [];
if (tenant) {
  if (!container) {
    console.error("missing --container for single-tenant mode");
    process.exit(2);
  }
  targets.push({ tenant, container });
} else if (args.includes("--all")) {
  const entries = await fs.readdir(TENANT_ROOT, { withFileTypes: true });
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const cfg = path.join(TENANT_ROOT, e.name, "state", "openclaw.json");
    try {
      await fs.access(cfg);
    } catch {
      continue;
    }
    // 容器名约定 oc-<tid>（与 qchat 供给约定一致）
    const name = `oc-${e.name}`;
    let exists = true;
    try {
      execFileSync("docker", ["inspect", name], { stdio: "ignore" });
    } catch {
      exists = false;
    }
    targets.push({ tenant: e.name, container: exists ? name : null });
  }
} else {
  console.error("pass --tenant <tid> --container <name>, or --all");
  process.exit(2);
}

for (const { tenant, container } of targets) {
  const cfgPath = path.join(TENANT_ROOT, tenant, "state", "openclaw.json");
  const cfg = JSON.parse(await fs.readFile(cfgPath, "utf8"));
  const cu = (cfg.gateway ??= {}).controlUi ?? (cfg.gateway.controlUi = {});
  const origins = new Set(cu.allowedOrigins ?? []);
  const before = [...origins];
  origins.add(origin);
  const changed = origins.size !== before.length;
  cu.allowedOrigins = [...origins];

  if (changed) {
    const bak = `${cfgPath}.bak-${Date.now()}`;
    await fs.copyFile(cfgPath, bak);
    await fs.writeFile(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
    console.log(`[${tenant}] allowedOrigins += ${origin} (backup: ${path.basename(bak)})`);
  } else {
    console.log(`[${tenant}] ${origin} already present, config unchanged`);
  }

  if (restart && container) {
    try {
      execFileSync("docker", ["restart", container], { stdio: "ignore" });
      console.log(`[${tenant}] container ${container} restarted`);
    } catch (err) {
      console.warn(`[${tenant}] restart failed: ${err.message}`);
    }
  }
}
console.log("done");
