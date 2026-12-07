#!/usr/bin/env node
/**
 * （重新）应用租户网络分段的宿主防火墙规则。幂等，需 root，可独立随时执行。
 *
 * 规则设计（v2 有状态，2026-11-25 修正；v1 无状态规则会误杀租户自己外连的回程包）：
 *  A. 跨租户隔离（DOCKER-USER）：
 *     `-d S ! -s S -m conntrack --ctstate NEW -j DROP`
 *     只拦"从外部发起、进入租户网段 S"的 NEW 连接（跨租户尝试）。
 *     必须限定 NEW：租户自己外连的回程包（如公网 SYN-ACK）形态正是
 *     "外部 → S"，不限定会被误杀 → 所有租户容器的公网/模型出口全断
 *     （抓包实证：SYN 出去 NAT 正常、SYN-ACK 2.5ms 回到宿主即被 DROP）。
 *  B. 租户 → 宿主服务（INPUT 链，不是 FORWARD！）：
 *     `-s 10.44.0.0/16 -m conntrack --ctstate NEW -j DROP`
 *     租户容器发往宿主本地 IP（Next 3001 / MySQL 3306 / MinIO 9000...）的包
 *     走 INPUT 链；v1 把 B 放在 DOCKER-USER(FORWARD) 里，实际一条都匹配不到。
 *     限定 NEW 后，宿主→租户健康检查的回包（ESTABLISHED）不会被误杀。
 *
 * 执行方式：-F DOCKER-USER 清空该链（连同 v1 遗留的无状态 A/B 与 Docker 的 RETURN），
 * 重放有状态 A + RETURN；B 幂等追加到 INPUT。
 *
 * 用法：sudo node <应用目录>/scripts/apply-tenant-net-rules.mjs
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TENANT_SPACE = "10.44.0.0/16";
const PORT_BASE = 18789;

if (typeof process.getuid === "function" && process.getuid() !== 0) {
  console.error("需要 root 运行：sudo node <this-script>");
  process.exit(1);
}

const sh = (args) => execFileSync("iptables", args, { stdio: "ignore" });
const has = (args) => {
  try {
    execFileSync("iptables", ["-C", ...args], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};
const chainExists = (chain) => {
  try {
    execFileSync("iptables", ["-nL", chain], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

if (!chainExists("DOCKER-USER")) {
  console.error("DOCKER-USER 链不存在（docker 未启动？），放弃修改规则");
  process.exit(1);
}

// 租户网段来自 provisioner 维护的注册表镜像（sys_tenant 的 JSON 快照）
const subnets = [];
for (const p of [
  path.join(ROOT, "AgentVerseOS", "poc", "tenants.json"),
  path.join(ROOT, "AI-Admin-System", "poc", "tenants.json"),
  path.join(ROOT, "poc", "tenants.json"),
]) {
  try {
    const raw = JSON.parse(readFileSync(p, "utf8"));
    for (const e of Object.values(raw)) {
      if (!Number.isFinite(e?.gatewayPort)) continue;
      // 自定义容器 IP → 取其 /24（可能不在 10.44/16 内，A/B2 规则同样适用）
      const m = typeof e?.containerIp === "string" ? e.containerIp.trim().match(/^(\d+\.\d+\.\d+)\.\d+$/) : null;
      subnets.push(m ? `${m[1]}.0/24` : `10.44.${e.gatewayPort - PORT_BASE}.0/24`);
    }
    break;
  } catch {
    // 尝试下一个路径
  }
}

if (subnets.length === 0) {
  console.error("未找到任何租户网段（tenants.json 缺失/为空？），放弃修改规则");
  process.exit(1);
}

// 1) A：清空 DOCKER-USER（顺带清掉 v1 遗留规则），重放有状态跨租户隔离
sh(["-F", "DOCKER-USER"]);
for (const sub of subnets) {
  sh([
    "-I", "DOCKER-USER",
    "-d", sub, "!", "-s", sub,
    "-m", "conntrack", "--ctstate", "NEW",
    "-j", "DROP",
  ]);
}
sh(["-A", "DOCKER-USER", "-j", "RETURN"]);

// 2) B：INPUT 链封宿主（一条规则覆盖 10.44/16 标准空间；自定义网段逐段补）
const B = ["INPUT", "-s", TENANT_SPACE, "-m", "conntrack", "--ctstate", "NEW", "-j", "DROP"];
if (!has(B)) sh(["-A", ...B]);
for (const sub of subnets) {
  if (sub.startsWith("10.44.")) continue;
  const b2 = ["INPUT", "-s", sub, "-m", "conntrack", "--ctstate", "NEW", "-j", "DROP"];
  if (!has(b2)) sh(["-A", ...b2]);
}

console.log(`done: ${subnets.length} 条 A 规则(有状态, DOCKER-USER) + 1 条 B 规则(有状态, INPUT, 10.44/16) + 自定义网段 B2 规则`);
console.log(`  A 跨租户隔离: 仅拦「外部 → 租户网段」的 NEW 连接（自身外连的回程包放行）`);
console.log(`  B 宿主封禁  : 拦 10.44.0.0/16 发起的 NEW 连接；B2 逐段封自定义网段（宿主健康检查的回包放行）`);
