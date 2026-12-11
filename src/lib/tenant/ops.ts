/**
 * 租户管理操作：容器列表/启停/重启/销毁、docker 日志、openclaw.json 读写、主机资源
 * （qchat-next 管理后台功能搬迁 2026-11-25）
 *
 * 新架构适配点（相对 qchat）：
 * - 租户注册表 = sys_tenant（Prisma/MySQL），不再有独立 users 表关联
 * - 容器不发布宿主端口：健康检查走容器 IP（10.44.<idx>.10:18789）
 * - "启动/重启"复用 provision.ensureTenantFor：stopped → docker start；
 *   missing → 按注册表重建容器 + nginx 自愈（与登录快路径同一套逻辑）
 * - destroy 语义：docker rm -f（state 卷与 sys_tenant 记录保留，下次登录自动重建，
 *   同端口同网段）；用户彻底删除走系统用户管理
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { prisma } from "@/lib/prisma";
import {
  run,
  errMsg,
  env,
  containerState,
  resolveContainerName,
  resolveContainerIp,
  waitForGateway,
  waitForGatewayResilient,
  resolveStateDir,
  stateRootDir,
  tenantNetName,
} from "./docker";
import { ensureTenantFor, syncNginx } from "./provision";

const log = (...a: unknown[]) => console.log("[ops]", ...a);

export interface TenantRow {
  id: string;
  label: string;
  gatewayPort: number;
  status: string;
  createdAt: Date;
  container: string;
  containerState: "running" | "stopped" | "missing";
  image: string;
  containerIp: string;
}

// ---------- 容器列表 ----------

/** 全部租户 + 容器实际状态/运行镜像（单次 docker ps -a 批量取，秒开） */
export async function listTenants(): Promise<TenantRow[]> {
  const tenants = await prisma.tenant.findMany({ orderBy: { createdAt: "asc" } });
  // 一次 docker ps -a 取全部容器状态/镜像（容器名可自定义，不做 oc- 前缀过滤）
  const containerMap = new Map<string, { state: TenantRow["containerState"]; image: string }>();
  try {
    const { stdout } = await run(
      "docker",
      ["ps", "-a", "--format", "{{.Names}}|{{.State}}|{{.Image}}"],
      10_000,
    );
    for (const line of stdout.split("\n")) {
      if (!line) continue;
      const [name, st, img] = line.split("|");
      if (!name) continue;
      containerMap.set(name, { state: st === "running" ? "running" : "stopped", image: img || "" });
    }
  } catch (e) {
    log("docker ps 批量查询失败（降级为逐容器 inspect）", errMsg(e));
    for (const t of tenants) {
      const name = resolveContainerName(t);
      try {
        const { code, stdout } = await run("docker", [
          "inspect", "-f", "{{.State.Status}}|{{.Config.Image}}", name,
        ], 5_000);
        if (code === 0) {
          const [st, img] = stdout.split("|");
          containerMap.set(name, { state: st === "running" ? "running" : "stopped", image: img || "" });
        }
      } catch {
        /* 容器不存在 */
      }
    }
  }
  const out: TenantRow[] = [];
  for (const t of tenants) {
    const name = resolveContainerName(t);
    const c = containerMap.get(name);
    out.push({
      id: t.id,
      label: t.label,
      gatewayPort: t.gatewayPort,
      status: t.status,
      createdAt: t.createdAt,
      container: name,
      containerState: c?.state ?? "missing",
      image: c?.image ?? "",
      containerIp: resolveContainerIp(t),
    });
  }
  return out;
}

/** docker stats（name/内存/CPU，全部容器；租户容器以 oc- 开头） */
export async function containerStats(): Promise<Array<{ name: string; mem: string; cpu: string }>> {
  try {
    const { stdout } = await run(
      "docker",
      ["stats", "--no-stream", "--format", "{{.Name}}\t{{.MemUsage}}\t{{.CPUPerc}}"],
      15_000,
    );
    return stdout.split("\n").filter(Boolean).map((l) => {
      const [name, mem, cpu] = l.split("\t");
      return { name, mem, cpu };
    });
  } catch (e) {
    log("docker stats 失败", errMsg(e));
    return [];
  }
}

/** CPU 采样：/proc/stat 两次差分（intervalMs）+ loadavg + 核心数 */
function readCpuTimes(): { idle: number; total: number } | null {
  try {
    const line = fs
      .readFileSync("/proc/stat", "utf8")
      .split("\n")[0]; // cpu  user nice system idle iowait irq softirq steal
    const parts = (line || "").trim().split(/\s+/).slice(1).map(Number);
    const total = parts.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
    const idle = (parts[3] || 0) + (parts[4] || 0); // idle + iowait
    return { idle, total };
  } catch {
    return null;
  }
}

export interface HostResources {
  memTotal: number;
  memUsed: number;
  diskTotal: number;
  diskFree: number;
  cpuPct: number | null;
  loadAvg: string;
  cores: number;
}

/** 宿主资源（内存/磁盘/CPU）；cpuPct 需采样（sampleMs，默认 250ms） */
export async function hostResources(sampleMs = 250): Promise<HostResources> {
  let nproc = 0;
  try {
    nproc = fs.readFileSync("/proc/cpuinfo", "utf8").split("\n").filter((l) => l.startsWith("processor")).length;
  } catch {
    /* ignore */
  }
  let loadAvg = "";
  try {
    loadAvg = fs.readFileSync("/proc/loadavg", "utf8").trim().split(/\s+/).slice(0, 3).join(" ");
  } catch {
    /* ignore */
  }

  const a = readCpuTimes();
  if (sampleMs > 0) await new Promise((r) => setTimeout(r, sampleMs));
  const b = readCpuTimes();
  let cpuPct: number | null = null;
  if (a && b) {
    const dt = b.total - a.total;
    const di = b.idle - a.idle;
    if (dt > 0) cpuPct = Math.max(0, Math.min(100, Math.round(((dt - di) / dt) * 1000) / 10));
  }

  let out: Omit<HostResources, "cpuPct" | "loadAvg" | "cores"> = {
    memTotal: 0,
    memUsed: 0,
    diskTotal: 0,
    diskFree: 0,
  };
  try {
    const mi = fs.readFileSync("/proc/meminfo", "utf8");
    const kb = (k: string) => Number(mi.match(new RegExp(k + ":\\s+(\\d+)"))?.[1] || 0);
    out.memTotal = kb("MemTotal") * 1024;
    out.memUsed = kb("MemTotal") * 1024 - kb("MemAvailable") * 1024;
    const st = fs.statfsSync("/");
    out.diskTotal = st.blocks * st.bsize;
    out.diskFree = st.bavail * st.bsize;
  } catch (e) {
    log("读取主机资源失败", errMsg(e));
  }
  return { ...out, cpuPct, loadAvg, cores: nproc };
}

// ---------- 容器操作 ----------

export type TenantAction = "stop" | "start" | "restart" | "destroy";

export async function tenantAction(tenantId: string, action: TenantAction): Promise<string> {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) throw new Error(`租户 ${tenantId} 不存在`);
  const name = resolveContainerName(tenant);

  if (action === "stop") {
    const { code, stderr } = await run("docker", ["stop", name], 60_000);
    if (code !== 0) throw new Error(`docker stop failed: ${stderr.slice(-300)}`);
    log(`租户 ${tenantId} 已停止`);
    return "stopped";
  }

  if (action === "start" || action === "restart") {
    const state = await run("docker", ["inspect", "-f", "{{.State.Running}}", name]);
    if (state.code !== 0 || state.stdout !== "true") {
      // stopped / missing：复用供给链路（docker start 或按注册表重建 + nginx 自愈 + 健康检查）
      const r = await ensureTenantFor(tenantId);
      if (r.status === "failed") throw new Error(r.error);
      if (r.status === "provisioning") throw new Error("容器启动中，请稍后刷新查看状态");
      return action === "start" ? "started" : "restarted";
    }
    // running → 直接重启
    const { code, stderr } = await run("docker", ["restart", name], 90_000);
    if (code !== 0) throw new Error(`docker restart failed: ${stderr.slice(-300)}`);
    await waitForGatewayResilient(name, resolveContainerIp(tenant), 18789, 180_000);
    log(`租户 ${tenantId} 已重启`);
    return "restarted";
  }

  // destroy 已废弃（2026-12-02 用户定案）：原语义「只删容器、保留 state/注册表」与
  // 「彻底清理」两个入口语义冲突，现在只保留一个「销毁」= 彻底清理（purge，需输入
  // 租户 id 二次确认）。这里显式报错，防止旧前端/脚本绕过 API 的 confirm 造成不可逆删除。
  if (action === "destroy") {
    throw new Error(
      "销毁已合并到彻底清理：请使用 action=purge 并携带 confirm=<tenantId>（删除容器/网络/state/注册表，不可恢复）",
    );
  }
  throw new Error(`未知操作 ${String(action)}`);
}

// ---------- 删除用户联动 / 彻底清理 / 孤儿租户（2026-12-02 用户定案 B 方案）----------

/**
 * 禁用租户（删系统用户时联动）：停容器 + status=DISABLED，**保留** state 卷与注册表。
 * - DISABLED 的租户不在 nginx 配置里（syncNginx 只生成 ACTIVE），gateway 入口直接 404；
 * - ensureTenantFor 也会因 status !== "ACTIVE" 拒绝重建（登录侧再兜一道）；
 * - 数据完整留档：以后在容器管理里「启用」即可恢复（同名用户重建后自动启用）。
 * docker stop 失败不回滚 status（宁可禁用不放行）。
 */
export async function disableTenant(tenantId: string): Promise<{ status: string; stopped: boolean; container: string }> {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) return { status: "absent", stopped: false, container: "" };
  const name = resolveContainerName(tenant);
  let stopped = false;
  try {
    const st = await containerState(name);
    if (st === "running") {
      const { code, stderr } = await run("docker", ["stop", name], 60_000);
      if (code !== 0) throw new Error(`docker stop failed: ${stderr.slice(-300)}`);
      stopped = true;
      log(`租户 ${tenantId} 容器已停止（删除用户联动）`);
    }
  } finally {
    await prisma.tenant.update({ where: { id: tenantId }, data: { status: "DISABLED" } });
    await syncNginx().catch((e) => log("syncNginx 失败（禁用）", errMsg(e)));
  }
  return { status: "disabled", stopped, container: name };
}

/** 启用被禁用的租户（status → ACTIVE + 重建 nginx 入口）；容器按需由下次登录/启动拉起 */
export async function enableTenant(tenantId: string): Promise<string> {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) throw new Error(`租户 ${tenantId} 不存在`);
  await prisma.tenant.update({ where: { id: tenantId }, data: { status: "ACTIVE" } });
  await syncNginx();
  log(`租户 ${tenantId} 已启用`);
  return "enabled";
}

export interface PurgeResult {
  container: string;
  stateDir: string;
  stateRemoved: boolean;
  /** 同名登录账号是否已删除（false = 没有同名账号，或同名账号是管理员） */
  userRemoved: boolean;
}

/**
 * 彻底清理（不可逆）：删容器 + 删专属网络 + 删 state 目录 + 删同名登录账号 + 删 sys_tenant 注册表 + 重生成 nginx。
 * 只能由显式二次确认的入口调用（API 侧要求 confirm 与 tenantId 一致）。
 * 安全阀：state 目录必须位于 stateRootDir() 之下，且不允许等于根目录本身。
 */
export async function purgeTenant(tenantId: string): Promise<PurgeResult> {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) throw new Error(`租户 ${tenantId} 不存在`);
  const name = resolveContainerName(tenant);

  const rm = await run("docker", ["rm", "-f", name], 30_000);
  if (rm.code !== 0 && !/no such container/i.test(rm.stderr)) {
    throw new Error(`docker rm failed: ${rm.stderr.slice(-300)}`);
  }
  // 专属网络也要回收：否则 10.44.x.0/24 网段被占住，同 idx 新租户无法建网。
  // nginx 还连着时 network rm 会失败，必须先摘 nginx，否则网络静默残留
  const net = tenantNetName(tenantId);
  await run("docker", ["network", "disconnect", net, env("NGINX_CONTAINER", "agentportal-nginx")], 15_000).catch(() => undefined);
  const nr = await run("docker", ["network", "rm", net], 30_000);
  if (nr.code !== 0 && !/no such network/i.test(nr.stderr)) {
    log(`租户 ${tenantId} 专属网络 ${net} 删除失败`, nr.stderr.slice(-200));
  }

  const root = stateRootDir();
  const stateDir = path.join(root, tenantId);
  const safe = path.resolve(stateDir).startsWith(path.resolve(root) + path.sep);
  let stateRemoved = false;
  if (safe) {
    try {
      await fsp.rm(stateDir, { recursive: true, force: true });
      stateRemoved = true;
    } catch (e) {
      log(`租户 ${tenantId} state 目录删除失败`, errMsg(e));
    }
  } else {
    log(`租户 ${tenantId} state 目录越界，已跳过删除：${stateDir}`);
  }

  // 标准包安装记录没有指向租户表的外键，不会随租户删除：在这里一并清理，
  // 否则覆盖率统计会把已清理租户的记录算进去（已装 4/3）
  await prisma.ocPackageInstall.deleteMany({ where: { tenantId } });
  await prisma.ocTenantPolicySync.deleteMany({ where: { tenantId } });

  // 同名登录账号一并删除（租户 id = 用户名）：只删租户登记的话账号仍能登录，
  // 登录时查不到登记会被当成新用户，自动重新开通租户。
  // 先删账号再删登记：删账号失败时登记还在，可以重新执行彻底清理。
  // 管理员账号不删。角色分配和登录会话随账号级联删除，该用户立即退出登录。
  const user = await prisma.sysUser.deleteMany({ where: { username: tenantId, isAdmin: false } });
  const userRemoved = user.count > 0;

  await prisma.tenant.delete({ where: { id: tenantId } });
  await syncNginx();
  log(`租户 ${tenantId} 已彻底清理（容器/网络/state/登录账号/注册表）`);
  return { container: name, stateDir, stateRemoved, userRemoved };
}

export interface OrphanTenantRow {
  id: string;
  label: string;
  status: string;
  container: string;
  containerState: TenantRow["containerState"];
  stateDir: string;
  stateExists: boolean;
}

/** 孤儿租户巡检：sys_tenant 有记录但 sys_user 里没有同名账号（删用户没清租户的残留） */
export async function listOrphanTenants(): Promise<OrphanTenantRow[]> {
  const [tenants, users] = await Promise.all([
    prisma.tenant.findMany({ orderBy: { createdAt: "asc" } }),
    prisma.sysUser.findMany({ select: { username: true } }),
  ]);
  const alive = new Set(users.map((u) => u.username));
  const out: OrphanTenantRow[] = [];
  for (const t of tenants) {
    if (alive.has(t.id)) continue;
    const name = resolveContainerName(t);
    const stateDir = path.join(stateRootDir(), t.id);
    out.push({
      id: t.id,
      label: t.label,
      status: t.status,
      container: name,
      containerState: await containerState(name),
      stateDir,
      stateExists: fs.existsSync(stateDir),
    });
  }
  return out;
}

// ---------- 日志 ----------

export interface LogFilter {
  scopes?: string[]; // [scope] 白名单，任一命中即保留（如 ws/gateway/sessions）
  level?: "all" | "warn" | "error"; // warn = warning 及以上
  q?: string; // 大小写不敏感子串
}

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function filterLogLines(all: string[], filter?: LogFilter): string[] {
  if (!filter) return all;
  let out = all;
  const scopes = (filter.scopes || []).map((s) => s.trim()).filter(Boolean);
  if (scopes.length) {
    const re = new RegExp(`\\[(${scopes.map(escRe).join("|")})\\]`);
    out = out.filter((l) => re.test(l));
  }
  if (filter.level === "error") {
    out = out.filter((l) => /error|fatal|ECONNREFUSED|\bdenied\b/i.test(l));
  } else if (filter.level === "warn") {
    out = out.filter((l) => /warn(ing)?|error|fatal/i.test(l));
  }
  if (filter.q) {
    const q = filter.q.toLowerCase();
    out = out.filter((l) => l.toLowerCase().includes(q));
  }
  return out;
}

export async function tenantLogs(
  tenantId: string,
  tail = 200,
  filter?: LogFilter,
): Promise<{ container: string; lines: string; total: number; shown: number }> {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) throw new Error(`租户 ${tenantId} 不存在`);
  const name = resolveContainerName(tenant);
  const n = Math.min(Math.max(Number(tail) || 200, 20), 5000);
  try {
    const { stdout, stderr } = await run("docker", ["logs", "--tail", String(n), name], 15_000);
    const raw = (stdout || stderr).slice(-200_000);
    const all = raw ? raw.split("\n") : [];
    const shown = filterLogLines(all, filter);
    return { container: name, lines: shown.slice(-n).join("\n"), total: all.length, shown: shown.length };
  } catch (e) {
    return { container: name, lines: errMsg(e).slice(-65536), total: 0, shown: 0 };
  }
}

// ---------- 容器内配置（租户 openclaw.json 读写）----------

/** 重启策略：never=不重启；if-running=仅容器在跑时重启（休眠租户不被唤醒）；always=强制重启 */
export type ConfigRestartMode = "never" | "if-running" | "always";

export async function loadTenantConfig(tenantId: string): Promise<{
  path: string;
  stateDir: string;
  config: Record<string, any>;
}> {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) throw new Error(`租户 ${tenantId} 不存在`);
  const stateDir = await resolveStateDir(tenantId, stateRootDir());
  const f = path.join(stateDir, "openclaw.json");
  if (!fs.existsSync(f)) throw new Error("配置不存在（租户可能未供给完成）");
  const config = JSON.parse(await fsp.readFile(f, "utf8")) as Record<string, any>;
  return { path: f, stateDir, config };
}

/** 备份 + 覆盖 openclaw.json + chown；按 mode 决定是否重启 */
export async function saveTenantConfig(
  tenantId: string,
  config: Record<string, any>,
  restart: ConfigRestartMode,
): Promise<string> {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) throw new Error(`租户 ${tenantId} 不存在`);
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error("配置必须是 JSON 对象");
  }
  const c = config as Record<string, any>;
  if (!c.gateway || typeof c.gateway !== "object") throw new Error("缺少 gateway 段");
  if (!c.gateway.auth || typeof c.gateway.auth !== "object") {
    throw new Error("缺少 gateway.auth（无认证配置的租户无法连接）");
  }

  const stateDir = await resolveStateDir(tenantId, stateRootDir());
  const f = path.join(stateDir, "openclaw.json");
  try {
    await fsp.copyFile(f, `${f}.pre-edit-${Date.now()}`); // 覆盖前留现场
  } catch {
    // 无旧配置，无需备份
  }
  await fsp.writeFile(f, JSON.stringify(config, null, 2), "utf8");
  await run("chown", ["-R", "1000:1000", stateDir], 30_000).catch(() => undefined);

  const running = (await containerState(resolveContainerName(tenant))) === "running";
  if (restart === "always" || (restart === "if-running" && running)) {
    const { code, stderr } = await run("docker", ["restart", resolveContainerName(tenant)], 90_000);
    if (code !== 0) throw new Error(`docker restart failed: ${stderr.slice(-300)}`);
    // 探活 180s：实测带插件/MCP 的容器重启到 healthz 就绪可达 ~110s，90s 会误报失败
    await waitForGatewayResilient(resolveContainerName(tenant), resolveContainerIp(tenant), 18789, 180_000);
    log(`租户 ${tenantId} 配置已保存并重启`);
    return "saved+restarted";
  }
  log(`租户 ${tenantId} 配置已保存${running ? "（未重启）" : "（容器未运行，下次启动生效）"}`);
  return "saved";
}

export async function tenantConfigGet(tenantId: string): Promise<{ path: string; config: unknown }> {
  const { path, config } = await loadTenantConfig(tenantId);
  return { path, config };
}

export async function tenantConfigSet(tenantId: string, config: unknown, restart: boolean): Promise<string> {
  return saveTenantConfig(tenantId, config as Record<string, any>, restart ? "always" : "never");
}

/** 深合并：对象递归合并；数组/标量整体替换；null = 显式删除该键 */
function deepMerge(base: Record<string, any>, patch: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) {
      delete out[k];
      continue;
    }
    if (
      v && typeof v === "object" && !Array.isArray(v) &&
      out[k] && typeof out[k] === "object" && !Array.isArray(out[k])
    ) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * 配置写入（单租户覆盖 或 批量深合并补丁）。
 * replace=true（单租户高级模式）：整体覆盖 openclaw.json；
 * replace=false（"所有租户"批量）：patch 深合并进各租户当前配置，
 * 各租户 token 等个性化字段不受影响（patch 只含前端算出的变更段）。
 */
export async function tenantConfigMergeSet(
  tenantId: string,
  patch: Record<string, any>,
  restart: boolean,
  opts?: { replace?: boolean },
): Promise<string> {
  if (opts?.replace) {
    return saveTenantConfig(tenantId, patch, restart ? "always" : "never");
  }
  const { config } = await loadTenantConfig(tenantId);
  const merged = deepMerge(config, patch || {});
  return saveTenantConfig(tenantId, merged, restart ? "always" : "never");
}

// ---------- 工作台概览（服务器状态 + 容器/镜像汇总，秒开） ----------

export interface OverviewData {
  host: HostResources;
  containers: { total: number; running: number; stopped: number; missing: number };
  images: {
    activeImage: string;
    activeVersion: string;
    versions: Array<{ image: string; count: number }>; // 各租户实际运行镜像分布
    offActive: Array<{ id: string; image: string }>;   // 不在生效镜像上的租户
  };
  time: number;
}

/** 工作台数据：1 次 docker ps + /proc 采样 + DB 聚合，无逐租户阻塞 */
export async function getOverview(): Promise<OverviewData> {
  const [tenants, host] = await Promise.all([listTenants(), hostResources(250)]);
  const { activeImage } = await import("./catalog");
  const img = await activeImage();
  const running = tenants.filter((t) => t.containerState === "running").length;
  const stopped = tenants.filter((t) => t.containerState === "stopped").length;
  const missing = tenants.filter((t) => t.containerState === "missing").length;

  const versionMap = new Map<string, number>();
  const offActive: Array<{ id: string; image: string }> = [];
  for (const t of tenants) {
    if (t.containerState === "missing" || !t.image) continue;
    versionMap.set(t.image, (versionMap.get(t.image) || 0) + 1);
    if (t.image !== img) offActive.push({ id: t.id, image: t.image });
  }
  const version = (s: string) => (s.includes(":") ? s.slice(s.lastIndexOf(":") + 1) : s);

  return {
    host,
    containers: { total: tenants.length, running, stopped, missing },
    images: {
      activeImage: img,
      activeVersion: version(img),
      versions: [...versionMap.entries()].map(([image, count]) => ({ image, count })),
      offActive,
    },
    time: Date.now(),
  };
}
