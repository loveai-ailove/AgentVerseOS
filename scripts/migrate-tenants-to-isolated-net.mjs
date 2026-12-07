#!/usr/bin/env node
/**
 * 存量租户 → 专属网络分段（跨租户隔离安全修复，2026-11-25）。一次性迁移，幂等。
 *
 * 对 poc/tenants.json 中每个租户执行：
 *   1. 备份容器内 /tmp/oc-*.json（跨租户读取物证，如有）→ poc-evidence/
 *   2. 建专属网络 oc-net-<tid>（10.44.<idx>.0/24，idx = gatewayPort - 18789）
 *   3. nginx 容器以固定 IP 10.44.<idx>.2 挂入该网络
 *   4. 合并改写 openclaw.json：gateway.trustedProxies = [10.44.<idx>.2/32]
 *      （注意：在 gateway 顶层，不在 auth.trustedProxy 下；
 *       兼容两种 state 布局：<tid>/openclaw.json 或 <tid>/state/openclaw.json）
 *   5. 重建容器：--network oc-net-<tid> --ip 10.44.<idx>.10，不再发布宿主端口
 *      （新容器 /tmp 干净，泄露物证随旧容器销毁；证据已先留档 poc-evidence/）
 *   6. 等容器健康（10.44.<idx>.10:18789/healthz）
 * 全部租户完成后：
 *   7. 补丁 nginx 生成文件：proxy_pass 172.17.0.1:<port> → 10.44.<idx>.10:18789
 *   8. nginx -t + reload
 *
 * 用法：
 *   node scripts/migrate-tenants-to-isolated-net.mjs --dry-run
 *   node scripts/migrate-tenants-to-isolated-net.mjs --tenant t1
 *   node scripts/migrate-tenants-to-isolated-net.mjs            # 全部
 */
import { execFileSync, execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TENANT_ROOT = "/home/ming/openclaw-tenants";
const NGINX_CONF = path.join(ROOT, "nginx", "agentportal.conf");
const EVIDENCE_DIR = path.join(ROOT, "poc-evidence");
const NGINX_CONTAINER = process.env.NGINX_CONTAINER || "agentportal-nginx";
const PORT_BASE = 18789;

const args = new Set(
  process.argv.slice(2).filter((a) => a.startsWith("--")).map((a) => a.slice(2)),
);
const dryRun = args.has("dry-run");
const onlyIdx = process.argv.indexOf("--tenant");
const only = onlyIdx >= 0 ? process.argv[onlyIdx + 1] || null : null;

function sh(cmd, cmdArgs, { timeout = 60_000, ignoreFail = false } = {}) {
  try {
    const out = execFileSync(cmd, cmdArgs, { encoding: "utf8", timeout });
    return { code: 0, out };
  } catch (e) {
    const out = `${e.stdout || ""}${e.stderr || ""}`.trim();
    if (ignoreFail) return { code: e.status ?? 1, out };
    throw new Error(`${cmd} ${cmdArgs.join(" ")} failed: ${out.slice(-400)}`);
  }
}
function shAsync(cmd, cmdArgs, timeout = 180_000) {
  return new Promise((resolve) => {
    execFile(cmd, cmdArgs, { timeout }, (e, stdout, stderr) => {
      resolve({ code: e ? e.code ?? 1 : 0, out: `${stdout || ""}${stderr || ""}`.trim() });
    });
  });
}
async function waitHealth(ip, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://${ip}:18789/healthz`, { signal: AbortSignal.timeout(3000) });
      if (r.ok) return;
    } catch {
      /* 重试 */
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`healthz timeout: ${ip}:18789`);
}

async function firstReadable(...paths) {
  for (const p of paths) {
    try {
      await fs.access(p);
      return p;
    } catch {
      /* 尝试下一个 */
    }
  }
  throw new Error("找不到 poc/tenants.json（AgentVerseOS/poc 或 AI-Admin-System/poc 或 AgentPortal/poc）");
}
const registryPath = await firstReadable(
  path.join(ROOT, "AgentVerseOS", "poc", "tenants.json"),
  path.join(ROOT, "AI-Admin-System", "poc", "tenants.json"),
  path.join(ROOT, "poc", "tenants.json"),
);
const registry = JSON.parse(await fs.readFile(registryPath, "utf8"));
const tenants = Object.entries(registry)
  .filter(([tid]) => !only || tid === only)
  .map(([tid, e]) => {
    const idx = e.gatewayPort - PORT_BASE;
    if (!(idx >= 1 && idx <= 254)) throw new Error(`${tid}: gatewayPort ${e.gatewayPort} 超出分段范围`);
    return {
      id: tid,
      port: e.gatewayPort,
      idx,
      net: `oc-net-${tid}`,
      subnet: `10.44.${idx}.0/24`,
      nginxIp: `10.44.${idx}.2`,
      containerIp: `10.44.${idx}.10`,
    };
  });

if (dryRun) {
  for (const t of tenants) {
    console.log(`[dry-run] ${t.id}: net=${t.net}(${t.subnet}) nginx=${t.nginxIp} container=${t.containerIp}`);
  }
  console.log("[dry-run] 完成，未做任何变更");
  process.exit(0);
}

await fs.mkdir(EVIDENCE_DIR, { recursive: true });

for (const t of tenants) {
  const name = `oc-${t.id}`;
  console.log(`\n===== 迁移 ${t.id} → ${t.net} (${t.subnet}) =====`);

  // 1) 证据留档：容器内 /tmp/oc-*.json（跨租户读取物证），如有则先拷出
  const tmpList = sh("docker", ["exec", name, "sh", "-c", "ls /tmp/oc-*.json 2>/dev/null || true"], { ignoreFail: true });
  const evFiles = (tmpList.out || "").trim().split("\n").filter((f) => f.endsWith(".json"));
  for (const f of evFiles) {
    const data = sh("docker", ["exec", name, "cat", f]).out;
    const dest = path.join(EVIDENCE_DIR, `leak-${t.id}-${path.basename(f)}`);
    await fs.writeFile(dest, data);
    console.log(`  证据留档: ${f} → ${dest} (${data.length}B)`);
  }

  // 2+3) 网络 + nginx 挂载（connect 参数顺序：network 在前、container 在后）
  sh("docker", ["network", "create", "--subnet", t.subnet, t.net], { ignoreFail: true });
  sh("docker", ["network", "connect", "--ip", t.nginxIp, t.net, NGINX_CONTAINER], { ignoreFail: true });
  console.log(`  网络 ${t.net} 就绪，nginx@${t.nginxIp}`);

  // 4) 定位 state 目录（兼容两种布局）+ 合并改写 trustedProxies
  const base = path.join(TENANT_ROOT, t.id);
  const nested = path.join(base, "state");
  let stateDir;
  try {
    await fs.access(path.join(nested, "openclaw.json"));
    stateDir = nested;
  } catch {
    stateDir = base;
  }
  const cfgPath = path.join(stateDir, "openclaw.json");
  const cfg = JSON.parse(await fs.readFile(cfgPath, "utf8"));
  await fs.copyFile(cfgPath, `${cfgPath}.pre-migrate-${Date.now()}`);
  // 注意：trustedProxies 在 gateway 顶层，不在 gateway.auth.trustedProxy 下
  if (!cfg?.gateway) throw new Error(`${t.id}: 未找到 gateway 块，中止（人工检查）`);
  const oldTrusted = JSON.stringify(cfg.gateway.trustedProxies);
  cfg.gateway.trustedProxies = [`${t.nginxIp}/32`];
  delete cfg?.gateway?.auth?.trustedProxy?.trustedProxies; // 清理误写位置（如有）
  await fs.writeFile(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
  console.log(`  trustedProxies: ${oldTrusted} → ["${t.nginxIp}/32"]（config: ${cfgPath}）`);

  // 5) 重建容器（专属网络 + 固定 IP，不再发布宿主端口）
  const insp = sh("docker", ["inspect", "--format", "{{.Config.Image}}", name], { ignoreFail: true });
  const imageFinal = (insp.code === 0 && insp.out.trim()) || "ghcr.io/openclaw/openclaw:2026.11.5";
  await shAsync("docker", ["rm", "-f", name], 60_000);
  const up = await shAsync(
    "docker",
    [
      "run", "-d",
      "--name", name,
      "--restart", "unless-stopped",
      "--network", t.net,
      "--ip", t.containerIp,
      "-v", `${stateDir}:/home/node/.openclaw`,
      imageFinal,
    ],
    180_000,
  );
  if (up.code !== 0) throw new Error(`${t.id}: docker run failed: ${up.out.slice(-400)}`);
  console.log(`  容器已重建（${imageFinal}，无宿主端口发布）`);

  // 6) 状态锁恢复：旧容器被强杀后 gateway 状态锁仍指向旧 pid-ns，
  //    新容器 doctor 会卡在“等待旧 Gateway 释放状态”循环。老容器已确认死亡（rm -f）。
  //    全新租户无锁 → 输出无 --confirm hash → 跳过。
  await new Promise((r) => setTimeout(r, 5000));
  const rl = await shAsync("docker", ["exec", name, "openclaw", "gateway", "recover-lock"], 90_000);
  const m = (rl.out || "").match(/--confirm ([a-f0-9]{64})/);
  if (m) {
    const rc = await shAsync("docker", ["exec", name, "openclaw", "gateway", "recover-lock", "--confirm", m[1]], 90_000);
    console.log(`  状态锁已恢复（旧容器强杀残留）: ${rc.out.split("\n").pop()?.slice(0, 80) || ""}`);
  }

  // 6) 健康检查
  await waitHealth(t.containerIp);
  console.log(`  healthz OK @ ${t.containerIp}:18789`);
}

// 7+8) nginx 配置补丁 + 平滑 reload
let conf = await fs.readFile(NGINX_CONF, "utf8");
await fs.copyFile(NGINX_CONF, `${NGINX_CONF}.pre-migrate-${Date.now()}`);
for (const t of tenants) {
  const from = `http://172.17.0.1:${t.port}/`;
  const to = `http://${t.containerIp}:18789/`;
  if (!conf.includes(from)) {
    if (conf.includes(to)) { console.log(`  nginx: ${t.id} 已是新地址，跳过`); continue; }
    throw new Error(`nginx 配置中找不到 ${from}，中止（人工检查）`);
  }
  conf = conf.replaceAll(from, to);
  console.log(`  nginx: ${t.id} ${from} → ${to}`);
}
await fs.writeFile(NGINX_CONF, conf, "utf8");
const test = sh("docker", ["exec", NGINX_CONTAINER, "nginx", "-t"], { ignoreFail: true });
if (test.code !== 0) throw new Error(`nginx -t failed: ${test.out.slice(-300)}`);
sh("docker", ["exec", NGINX_CONTAINER, "nginx", "-s", "reload"]);
console.log(`\n迁移完成：${tenants.length} 个租户 → 专属网络，nginx 已平滑 reload。`);
console.log(`剩余（需 root，见 README/对话记录）：宿主防火墙 10.44.0.0/16 → 宿主 IP DROP。`);
