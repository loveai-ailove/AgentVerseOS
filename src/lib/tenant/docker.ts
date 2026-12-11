/**
 * 租户容器共享原语：docker 命令、租户网络分段、健康检查、state 目录定位。
 *
 * 从 provision.ts 抽出（2026-11-25，qchat 管理功能搬迁时），供
 * provision.ts（供给）/ ops.ts（管理操作）/ catalog.ts（目录下发+镜像升级）共用。
 * 网络拓扑与跨租户隔离说明见 provision.ts 头部注释（2026-11-25 安全修复）。
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { promises as fs } from "node:fs";

export function run(
  cmd: string,
  args: string[],
  timeoutMs = 60_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${cmd} ${args[0]} timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

/**
 * 带 stdin 的 shell 执行（catalog 探测脚本等场景）。
 * 与 run() 同样有超时/输出聚合语义。
 */
export function runWithInput(
  cmd: string,
  args: string[],
  input: string,
  timeoutMs = 60_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let closed = false;
    const fail = (e: Error) => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      reject(e);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      fail(new Error(`${cmd} ${args[0]} timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("error", fail);
    child.on("close", (code) => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout: stdout.trim(), stderr: stderr.trim() });
    });
    child.stdin.on("error", () => undefined); // EPIPE：脚本提前 exit 时忽略
    child.stdin.write(input);
    child.stdin.end();
  });
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function env(name: string, fallback: string): string {
  return process.env[name]?.trim() || fallback;
}

export function envInt(name: string, fallback: number): number {
  const n = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * 部署根目录（AGENTPORTAL_HOME）：可放任意位置，默认 = 应用部署目录自身
 * （AgentVerseOS/），nginx/、scripts/、tenants/ 全部在应用目录内统一管理。其下约定布局：
 *   <home>/nginx/agentportal.conf             统一入口配置（provisioner 自动生成）
 *   <home>/scripts/apply-tenant-net-rules.mjs 宿主防火墙规则脚本（随仓库交付）
 *   <home>/tenants/<用户名>/                  每租户 state 卷（TENANT_STATE_ROOT 可覆盖）
 * 注意：进程必须从应用目录（AgentVerseOS/）启动，默认值才正确。
 */
export const AGENTPORTAL_HOME = env(
  "AGENTPORTAL_HOME",
  path.resolve(process.cwd()),
);

/** 租户 state 卷根目录默认值：<AGENTPORTAL_HOME>/tenants。 */
export function defaultStateRoot(): string {
  return path.join(AGENTPORTAL_HOME, "tenants");
}

// ---------- 网络分段（跨租户隔离）----------

export const PORT_BASE = 18789; // gatewayPort - PORT_BASE = idx（1..111，放进一个 IP 八位组）
export const TENANT_NET_SPACE = "10.44.0.0/16";
export const TENANT_GATEWAY_PORT = 18789; // 容器内 gateway 端口（容器 IP 上访问）

export function tenantIdx(port: number): number {
  return port - PORT_BASE;
}
export function tenantNetName(tenantId: string): string {
  return `oc-net-${tenantId}`;
}
export function tenantSubnet(port: number): string {
  return `10.44.${tenantIdx(port)}.0/24`;
}
export function tenantGatewayIp(port: number): string {
  return `10.44.${tenantIdx(port)}.1`; // 宿主 veth（Docker 自动取网段首地址为网关）
}
export function tenantNginxIp(port: number): string {
  return `10.44.${tenantIdx(port)}.2`; // nginx 在本网的固定 IP
}
export function tenantContainerIp(port: number): string {
  return `10.44.${tenantIdx(port)}.10`; // 租户容器固定 IP
}

// ---------- 租户地址解析（支持可编辑的容器名/IP，NULL = 派生值）----------

/** 可携带编辑字段的租户记录片段（provision/ops 各调用点通用） */
export interface TenantNetRef {
  id: string;
  gatewayPort: number;
  containerName?: string | null;
  containerIp?: string | null;
}

/** 容器名：未编辑 = oc-<id> */
export function resolveContainerName(t: TenantNetRef): string {
  return (t.containerName || `oc-${t.id}`).trim();
}

/** 容器 IP：未编辑 = 10.44.<idx>.10（由端口派生） */
export function resolveContainerIp(t: TenantNetRef): string {
  const ip = (t.containerIp || "").trim();
  return ip || tenantContainerIp(t.gatewayPort);
}

/** 由 IPv4 得 /24 网段（10.45.77.15 → 10.45.77.0/24） */
export function ipToSubnet24(ip: string): string {
  const m = ip.match(/^(\d+\.\d+\.\d+)\.\d+$/);
  return m ? `${m[1]}.0/24` : ip;
}

/** 租户专属网段：自定义 IP 时取其 /24，否则按端口派生 */
export function resolveSubnet(t: TenantNetRef): string {
  const ip = (t.containerIp || "").trim();
  return ip ? ipToSubnet24(ip) : tenantSubnet(t.gatewayPort);
}

/** nginx 在租户网的固定 IP：取网段 .2（容器 IP 不得占用 .0/.1/.2/.255） */
export function resolveNginxIp(t: TenantNetRef): string {
  const sub = resolveSubnet(t);
  const base = sub.split("/")[0]; // 形如 10.44.2.0
  return base.replace(/\.\d+$/, ".2");
}

// ---------- IP 校验（编辑容器 IP 用）----------

export function isValidIPv4(s: string): boolean {
  const m = s.trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  return m.slice(1).every((o) => { const n = Number(o); return n >= 0 && n <= 255; });
}

/** 容器 IP 是否可用作租户容器地址（排除网段内保留位与网段外不可控风险） */
export function validateTenantIp(ip: string, opts?: { allowOutside1044?: boolean }): string | null {
  const v = ip.trim();
  if (!isValidIPv4(v)) return "IP 格式不合法（需 a.b.c.d）";
  const last = Number(v.split(".")[3]);
  if (last === 0) return "IP 不能是网段地址（末位 0）";
  if (last === 1) return "末位 1 保留给宿主网关";
  if (last === 2) return "末位 2 保留给 nginx";
  if (last === 255) return "IP 不能是广播地址（末位 255）";
  if (!v.startsWith("10.") && !v.startsWith("172.") && !v.startsWith("192.168.")) {
    return "仅允许私有网段（10.x / 172.x / 192.168.x）";
  }
  return null;
}

// ---------- 容器 ----------

export async function containerState(name: string): Promise<"running" | "stopped" | "missing"> {
  const { code, stdout } = await run("docker", ["inspect", "-f", "{{.State.Running}}", name]);
  if (code !== 0) return "missing";
  return stdout === "true" ? "running" : "stopped";
}

/** 容器实际运行镜像（docker inspect），容器不存在时返回 "" */
export async function containerImage(name: string): Promise<string> {
  const { code, stdout } = await run("docker", ["inspect", "-f", "{{.Config.Image}}", name]);
  if (code !== 0) return "";
  return stdout;
}

/**
 * 保证 state 目录对容器内的 openclaw（镜像内 node，uid/gid 1000）可写。
 *
 * 背景：install.sh 用 useradd -r 建运行用户时通常是 uid 998，而镜像内进程是
 * uid 1000(node)。只按属主授权的话容器写不了 state（openclaw 初始化失败），
 * gateway 永远不会 ready，开通表现为 health check timeout (180000ms)。
 * 优先 setfacl 精确授权（含 default ACL，让容器新建的文件自动继承），
 * 不支持 ACL 时退回 chmod a+rwX。宿主用户本身就是 1000（开发机）时跳过。
 */
export async function ensureContainerStateWritable(dir: string): Promise<void> {
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  if (uid === 1000) return;
  try {
    const r = await run("setfacl", ["-R", "-m", "u:1000:rwX", "-m", "d:u:1000:rwX", dir], 30_000);
    if (r.code === 0) return;
  } catch {
    // setfacl 不存在/超时 → 走 chmod
  }
  const r2 = await run("chmod", ["-R", "a+rwX", dir], 30_000);
  if (r2.code !== 0) {
    throw new Error(`state 目录 ${dir} 无法授权给容器内用户（uid 1000）：${r2.stderr.slice(-200)}`);
  }
  console.warn(`[docker] setfacl 不可用，已用 chmod a+rwX 放开 ${dir}（建议安装 acl 后重建该租户）`);
}

export async function waitForGateway(host: string, port: number, timeoutMs = 120_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://${host}:${port}/healthz`, {
        signal: AbortSignal.timeout(3000),
      });
      if (r.status === 200) return;
    } catch {
      // 未就绪，继续轮询
    }
    await sleep(2000);
  }
  throw new Error(`gateway ${host}:${port} health check timeout (${timeoutMs}ms)`);
}

/**
 * 定位租户 state 目录（兼容两种历史布局）：
 * - 新布局： <stateRoot>/<tid>/openclaw.json（挂载根）
 * - 旧布局： <stateRoot>/<tid>/state/openclaw.json（POC 时代容器）
 * 选错目录 = 容器重建后丢数据，所以以 openclaw.json 实际所在为准。
 * 尚无 openclaw.json（全新租户）→ 返回新布局路径。
 */
export async function resolveStateDir(tenantId: string, stateRoot: string): Promise<string> {
  const base = path.join(stateRoot, tenantId);
  const nested = path.join(base, "state");
  try {
    await fs.access(path.join(nested, "openclaw.json"));
    return nested;
  } catch {
    return base;
  }
}

export function stateRootDir(): string {
  return env("TENANT_STATE_ROOT", defaultStateRoot());
}

/**
 * 重建租户容器时的状态锁恢复（旧容器被强杀/docker 清理场景）。
 * 全新租户无锁 → 输出无 --confirm hash → 跳过。
 */
export async function recoverGatewayLock(name: string): Promise<void> {
  await sleep(5000);
  const rl = await run("docker", ["exec", name, "openclaw", "gateway", "recover-lock"], 90_000);
  const m = (rl.stdout + rl.stderr).match(/--confirm ([a-f0-9]{64})/);
  if (m) {
    await run("docker", ["exec", name, "openclaw", "gateway", "recover-lock", "--confirm", m[1]], 90_000);
  }
}

/**
 * 网关探活 + 状态锁自愈（2026-12-08 t1 开通失败）：
 * 前一次 docker stop/restart 可能把 gateway SIGKILL 掉（grace 超时），状态卷里残留状态锁；
 * 新容器的 pid-ns 与锁不匹配，doctor 卡死在“等待旧 Gateway 释放状态”循环，
 * 裸探活必然 180s 超时，登录/重启被报失败。
 * 策略：先按常规等待（健康容器零开销）；仅超时才 recover-lock（锁干净则 no-op）
 * → 重启容器 → 再等一次，仍失败才向上抛错。
 */
export async function waitForGatewayResilient(
  name: string,
  host: string,
  port: number,
  timeoutMs: number,
): Promise<void> {
  try {
    await waitForGateway(host, port, timeoutMs);
    return;
  } catch (e) {
    console.log(`[docker] ${name}: 探活超时（${errMsg(e)}），尝试状态锁自愈（recover-lock + 重启容器）`);
    await recoverGatewayLock(name);
    const r = await run("docker", ["restart", name], 90_000);
    if (r.code !== 0) throw new Error(`自愈重启失败: ${r.stderr.slice(-300)}`);
    await waitForGateway(host, port, timeoutMs);
    console.log(`[docker] ${name}: 状态锁自愈成功`);
  }
}

/**
 * 技能依赖共享目录：宿主 <local-skills>/_deps/python，随 local-skills 只读挂载进容器
 * （provision.ts / catalog.ts 的 docker run -v ...:/opt/local-skills:ro），不打进镜像。
 * 2026-12-11 起 _deps/python 是指向当前生效版本（releases/<编号>/python）的链接，切换版本只改链接。
 */
export const CONTAINER_SKILL_DEPS_DIR = "/opt/local-skills/_deps/python";
/** 技能专属依赖的加载钩子：判断当前脚本属于哪个技能，把该技能的专属依赖放到搜索最前面 */
export const CONTAINER_SKILL_DEPS_HOOK = "/opt/local-skills/_deps/hook.py";
const PTH_HOOK_LINE =
  "import importlib.util as u,sys; s=u.spec_from_file_location('oc_deps_hook','/opt/local-skills/_deps/hook.py'); " +
  "m=u.module_from_spec(s); sys.modules['oc_deps_hook']=m; s.loader.exec_module(m)";

/**
 * 租户依赖环境对齐（幂等，2026-12-10）。租户容器的每次创建、启动、唤醒都调用：
 *  1. 检查容器是否挂载了 /opt/local-skills。早于自研技能挂载功能创建的容器没有这个挂载，
 *     而 Docker 挂载无法用 docker exec 补上，只能重建容器，这里只告警。
 *  2. 写入技能依赖路径文件 skill-deps.pth。
 * Python 启动时读取用户包目录下的 .pth 文件，把其中一行路径加入模块搜索范围，
 * 技能脚本无需改写即可 import 宿主机共享目录里的依赖包。
 * 钩子文件存在时再追加第二行（import 语句），Python 启动时执行它，让有专属依赖的技能取到自己的那份。
 * 不用环境变量的原因：实测 OpenClaw 执行命令时会清掉 PYTHONPATH。
 * .pth 落在容器可写层（不在 state 卷），容器重建即丢，所以每次都要对齐；
 * 覆盖写同样的内容，可重复执行；依赖目录不存在时 Python 自动忽略该行。
 * 失败只记日志，不影响容器开通/镜像升级/登录。
 */
export async function ensureTenantDependencies(name: string): Promise<void> {
  const script =
    `grep -qs ' /opt/local-skills ' /proc/self/mountinfo || exit 3; ` +
    `S="$(python3 -c 'import site; print(site.getusersitepackages())')" && ` +
    `mkdir -p "$S" && ` +
    `if [ -f ${CONTAINER_SKILL_DEPS_HOOK} ]; then ` +
    `printf '%s\\n%s\\n' ${CONTAINER_SKILL_DEPS_DIR} "${PTH_HOOK_LINE}" > "$S/skill-deps.pth"; ` +
    `else printf '%s\\n' ${CONTAINER_SKILL_DEPS_DIR} > "$S/skill-deps.pth"; fi`;
  const warn = (why: string) => console.warn(`[docker] ${name}: 技能依赖路径文件未写入（不影响容器运行）: ${why}`);
  try {
    const r = await run("docker", ["exec", "--user", "node", name, "sh", "-c", script], 30_000);
    if (r.code === 3) {
      warn("容器未挂载 /opt/local-skills（早于自研技能挂载功能创建），需重建容器后技能依赖才可用");
      return;
    }
    if (r.code !== 0) {
      warn(r.stderr.slice(-200));
      return;
    }
    console.log(`[docker] ${name}: 已写入技能依赖路径文件 skill-deps.pth`);
  } catch (e) {
    warn(errMsg(e));
  }
}
