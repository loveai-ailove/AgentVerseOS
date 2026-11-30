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
  containerState,
  resolveContainerName,
  resolveContainerIp,
  waitForGateway,
  resolveStateDir,
  stateRootDir,
} from "./docker";
import { ensureTenantFor } from "./provision";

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
    await waitForGateway(resolveContainerIp(tenant), 18789, 90_000);
    log(`租户 ${tenantId} 已重启`);
    return "restarted";
  }

  // destroy：仅删容器（state 卷与注册表保留，下次登录自动重建）
  const { code, stderr } = await run("docker", ["rm", "-f", name], 30_000);
  if (code !== 0 && !/no such container/i.test(stderr)) {
    throw new Error(`docker rm failed: ${stderr.slice(-300)}`);
  }
  log(`租户 ${tenantId} 容器已销毁`);
  return "destroyed";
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
    await waitForGateway(resolveContainerIp(tenant), 18789, 90_000);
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
