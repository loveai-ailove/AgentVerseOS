/**
 * 租户自动开通（每用户独立 OpenClaw 容器）
 *
 * 产品逻辑：普通用户注册/登录即拥有自己的聊天实例，不做"管理员分配实例"。
 *   - sys_tenant 是注册表（username == tenant id）
 *   - 开通 = 分配端口号（决定专属网段）+ 生成 token/secret + 写租户 openclaw.json
 *           + 建专属网络 + docker run（固定 IP、不发布宿主端口）+ 等 /healthz 200
 *           + 同步 nginx 配置并 reload + 宿主防火墙幂等补规则
 *   - 全新租户的初始配置 = 基础配置 + 活跃模板的管控字段和人设文件（容器首次启动即生效）
 *   - 已存在但容器停了（空闲休眠后）→ docker start + 等健康（快路径）
 *   - DB 有记录但容器丢失（docker 清理等）→ 按记录重建容器
 *
 * 单进程 Next server：进程内 Map 做同用户并发锁；失败缓存 120s 防刷新狂重试。
 *
 * 网络分段与跨租户隔离（2026-11-25 安全修复）：
 *   背景：存量部署里所有租户容器同在默认 bridge，且 gateway 发布宿主端口；
 *   租户 agent 经宿主发布端口连接时源地址被 docker-proxy 改写成 172.17.0.1，
 *   可冒充 trusted-proxy（trustedProxies 原为 172.17.0.1/32）+ 伪造 x-forwarded-user
 *   + deviceAutoApprove 全权限 → 零凭据读走相邻租户全部会话（已实测复现，物证在 poc-evidence）。
 *   修复模型：
 *   - 每租户独立 Docker 网络 oc-net-<tid>（10.44.<idx>.0/24，idx = gatewayPort - 18789，
 *     端口范围 18790-18899 → idx 1..111，一个 IP 八位组可容纳 200+ 租户），租户互相不可见；
 *     nginx 是唯一跨网段实体（挂入所有租户网络，每网固定 IP 10.44.<idx>.2）。
 *   - 租户容器固定 IP 10.44.<idx>.10，不再发布宿主端口（"借宿主 IP 过信任校验"路径根除）。
 *   - trustedProxies 收窄为 nginx 在本网的固定 IP；x-oc-secret 头仍为 gateway "仅校验非空"
 *     语义，真正的边界 = ticket（nginx auth_request）+ 来源 IP（只有 nginx 够得到租户网段）。
 *   - 宿主防火墙（幂等，有状态 v2）：A = DOCKER-USER 拦「外部→租户网段」的 NEW 连接；
 *     B = INPUT 链拦 10.44.0.0/16 发起的 NEW 连接（租户够不到宿主 Next 3001 /
 *     MySQL 3306 / MinIO 9000 等）。规则系统重启即失 → systemd oneshot 开机重放；
 *     scripts/apply-tenant-net-rules.mjs 可独立执行。
 */
import crypto from "node:crypto";
import net from "node:net";
import path from "node:path";
import { promises as fs } from "node:fs";
import { prisma } from "@/lib/prisma";
import {
  run,
  errMsg,
  env,
  envInt,
  AGENTPORTAL_HOME,
  defaultStateRoot,
  TENANT_NET_SPACE,
  tenantIdx,
  tenantNetName,
  tenantSubnet,
  tenantNginxIp,
  tenantContainerIp,
  resolveContainerName,
  resolveContainerIp,
  resolveSubnet,
  resolveNginxIp,
  ipToSubnet24,
  validateTenantIp,
  containerState,
  waitForGateway,
  waitForGatewayResilient,
  resolveStateDir,
  recoverGatewayLock,
  ensureContainerStateWritable,
  ensureTenantDependencies,
} from "./docker";
import { publicPathToDataUri } from "./avatar";

export type TenantRecord = {
  id: string;
  label: string;
  gatewayPort: number;
  token: string;
  secret: string;
  containerName?: string | null;
  containerIp?: string | null;
};

export type ProvisionState =
  | { status: "ready"; tenant: TenantRecord }
  | { status: "provisioning"; since: number }
  | { status: "failed"; error: string };

const IN_FLIGHT = new Map<string, Promise<void>>();
const FAILURES = new Map<string, { error: string; at: number }>();
const FAILURE_TTL_MS = 120_000;

/** 标准包补装：同租户同时只跑一个（启动/刷新会反复触发，业务幂等但没必要重复） */
const PACKAGE_FILL_IN_FLIGHT = new Set<string>();

/**
 * 容器就绪后对齐标准插件/技能清单（fire-and-forget）：
 * 新建租户 state 卷为空、休眠租户记了 pending，都在这里补上。
 */
function kickPackageFill(username: string): void {
  if (PACKAGE_FILL_IN_FLIGHT.has(username)) return;
  PACKAGE_FILL_IN_FLIGHT.add(username);
  void (async () => {
    try {
      const { fillPendingPackages } = await import("./packages");
      const r = await fillPendingPackages(username);
      if (r.installed.length || r.failed.length) {
        console.log(
          `[provision] 标准包补装 ${username}: 装 ${r.installed.length}${
            r.failed.length ? ` / 失败 ${r.failed.length}: ${r.failed.map((f) => f.spec).join(",")}` : ""
          }`,
        );
      }
    } catch (e) {
      console.error(`[provision] 标准包补装失败 ${username}:`, errMsg(e));
    } finally {
      PACKAGE_FILL_IN_FLIGHT.delete(username);
    }
  })();
}

// 宿主防火墙规则是否已在本进程内应用过（系统重启后为 false → 下次调用时幂等重放）
let firewallApplied = false;

const LEGACY_REGISTRY = path.join(process.cwd(), "poc", "tenants.json");

// ---------- 端口分配 ----------

function isPortInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net
      .createConnection({ host: "127.0.0.1", port })
      .on("connect", () => {
        s.destroy();
        resolve(true);
      })
      .on("error", () => {
        s.destroy();
        resolve(false);
      });
    setTimeout(() => {
      s.destroy();
      resolve(true); // 连不上也超时 → 视为占用，避免误分配
    }, 800);
  });
}

async function allocatePort(taken: number[]): Promise<number> {
  const min = envInt("TENANT_PORT_MIN", 18790);
  const max = envInt("TENANT_PORT_MAX", 18899);
  const used = new Set(taken);
  for (let p = min; p <= max; p++) {
    if (used.has(p)) continue;
    if (await isPortInUse(p)) continue;
    return p;
  }
  throw new Error(`no free port in ${min}-${max}`);
}

// ---------- 网络分段（跨租户隔离）----------

/**
 * 创建租户专属网络并以固定 IP 挂入 nginx（幂等：已存在/已连接则忽略）。
 * 网段 = 自定义容器 IP 的 /24，否则按端口派生 10.44.<idx>.0/24。
 */
async function ensureTenantNetwork(t: { id: string; gatewayPort: number; containerIp?: string | null }, nginxContainer: string): Promise<void> {
  const net = tenantNetName(t.id);
  const want = resolveSubnet(t);
  // 自愈：网络已存在但网段不匹配（IP 被编辑/历史残留）→ 删旧重建
  const existing = await run(
    "docker", ["network", "inspect", "-f", "{{range .IPAM.Config}}{{.Subnet}} {{end}}", net], 10_000,
  );
  if (existing.code === 0 && existing.stdout.trim() !== want) {
    // 先摘 nginx 再删（nginx 还连着时 network rm 会静默失败，旧网段残留）
    await run("docker", ["network", "disconnect", net, nginxContainer], 15_000).catch(() => undefined);
    await run("docker", ["network", "rm", net], 30_000).catch(() => undefined);
  }
  const r1 = await run("docker", ["network", "create", "--subnet", want, net], 30_000);
  if (r1.code !== 0 && !/exists/i.test(r1.stderr)) {
    throw new Error(`docker network create failed: ${r1.stderr.slice(-300)}`);
  }
  const r2 = await run(
    "docker", ["network", "connect", "--ip", resolveNginxIp(t), net, nginxContainer], 30_000,
  );
  if (r2.code !== 0 && !/already connected|exists/i.test(r2.stderr)) {
    throw new Error(`docker network connect (nginx) failed: ${r2.stderr.slice(-300)}`);
  }
}

/** 网段变更（自定义 IP 改值/还原）：删旧网络重建（容器须已先删除） */
async function recreateTenantNetwork(t: { id: string; gatewayPort: number; containerIp?: string | null }, nginxContainer: string): Promise<void> {
  await ensureTenantNetwork(t, nginxContainer); // 自愈：网段不匹配时先摘 nginx 再重建
}

/**
 * 宿主防火墙（幂等，有状态 v2，2026-11-25 修正；v1 无状态规则会误杀租户自己外连的回程包）：
 *  A. 跨租户隔离（DOCKER-USER）：`-d S ! -s S -m conntrack --ctstate NEW -j DROP`。
 *     只拦从外部发起进入租户网段的 NEW 连接（跨租户尝试）。宿主 veth（10.44.x.1）
 *     与 nginx（10.44.x.2）在本网段内 → 合法流量放行。必须限定 NEW：租户自己
 *     外连的回程包（公网 SYN-ACK 等）形态正是“外部 → 租户网段”，不限定会被
 *     误杀 → 所有租户容器的公网/模型出口全断（抓包实证）。
 *  B. 租户→宿主服务（INPUT 链，不是 FORWARD！）：
 *     `-s 10.44.0.0/16 -m conntrack --ctstate NEW -j DROP`。
 *     租户容器发往宿主本地 IP（Next 3001 / MySQL 3306 / MinIO 9000 等）的包走
 *     INPUT 链，v1 放在 DOCKER-USER(FORWARD) 里一条都匹配不到。限定 NEW 后，
 *     宿主→租户健康检查的回包（ESTABLISHED）不会被误杀。
 *
 * 注意：iptables 需 root。应用以非 root 运行时（当前部署）本函数静默跳过，
 * 防护由 root 侧的 systemd oneshot（deploy/tenant-net-rules.service，开机自动）
 * + scripts/apply-tenant-net-rules.mjs（手动重放/清理旧规则）承担。
 */
async function applyTenantFirewall(tenants: Array<{ subnet: string }>): Promise<void> {
  if (typeof process.getuid === "function" && process.getuid() !== 0) return;
  const ipt = (args: string[]) => run("iptables", args, 10_000);

  // A. 跨租户隔离（有状态）：仅拦外部发起进入租户网段的 NEW 连接
  for (const t of tenants) {
    const sub = t.subnet;
    // 清理 v1 无状态旧规则（若有）——它不限 NEW，会误杀回程包
    await ipt(["-D", "DOCKER-USER", "-d", sub, "!", "-s", sub, "-j", "DROP"]);
    const stateful = [
      "-d", sub, "!", "-s", sub,
      "-m", "conntrack", "--ctstate", "NEW",
      "-j", "DROP",
    ];
    if ((await ipt(["-C", "DOCKER-USER", ...stateful])).code === 0) continue;
    const ins = await ipt(["-I", "DOCKER-USER", ...stateful]);
    if (ins.code !== 0) throw new Error(`iptables DOCKER-USER insert failed (${sub}): ${ins.stderr.slice(-200)}`);
  }

  // B. 租户 → 宿主服务（INPUT 链；一条规则覆盖 10.44/16 标准空间）
  const bRule = [
    "-s", TENANT_NET_SPACE,
    "-m", "conntrack", "--ctstate", "NEW",
    "-j", "DROP",
  ];
  if ((await ipt(["-C", "INPUT", ...bRule])).code !== 0) {
    const ins = await ipt(["-A", "INPUT", ...bRule]);
    if (ins.code !== 0) throw new Error(`iptables INPUT insert failed: ${ins.stderr.slice(-200)}`);
  }
  // B2. 自定义网段（不在 10.44/16 内）的租户 → 宿主服务，逐网段补规则
  for (const t of tenants) {
    if (t.subnet.startsWith("10.44.")) continue;
    const rule = ["-s", t.subnet, "-m", "conntrack", "--ctstate", "NEW", "-j", "DROP"];
    if ((await ipt(["-C", "INPUT", ...rule])).code === 0) continue;
    const ins = await ipt(["-A", "INPUT", ...rule]);
    if (ins.code !== 0) throw new Error(`iptables INPUT insert failed (${t.subnet}): ${ins.stderr.slice(-200)}`);
  }
}

/**
 * nginx 在租户网上的连接自愈（幂等）：nginx 容器被重建/重启后
 * 会失去到租户专属网络的 veth，导致 /oc/<tid>/ 全量 502。
 * 每次 ensureTenantFor 时补一次；"already connected" 视为正常。
 */
async function ensureNginxAttached(t: { id: string; gatewayPort: number; containerIp?: string | null }, nginxContainer: string): Promise<void> {
  const r = await run(
    "docker", ["network", "connect", "--ip", resolveNginxIp(t), tenantNetName(t.id), nginxContainer], 15_000,
  );
  if (r.code !== 0 && !/already connected|already exists/i.test(r.stderr)) {
    // 网络本身丢了（docker 清理）→ 重建网络并重连
    await ensureTenantNetwork(t, nginxContainer);
  }
}

// ---------- 容器 ----------

/** 租户模型配置：唯一来源是平台模型目录（oc_model）。
 *  目录为空 → 显式写空 providers 且不设默认主模型（不读 .env 兜底），
 *  否则 control-ui 会列出实际不可用的兜底模型（如 szr/Qwen3.8）误导用户。 */
async function buildTenantModelConfig(): Promise<{ models: Record<string, unknown>; primaryModel: string | null }> {
  try {
    const { buildProvidersFromCatalog, defaultPrimaryModelFromCatalog } = await import("./catalog");
    const fromCatalog = await buildProvidersFromCatalog();
    if (fromCatalog) {
      return { models: fromCatalog, primaryModel: await defaultPrimaryModelFromCatalog() };
    }
  } catch (e) {
    // 读目录失败按“无模型”处理：宁可不显示，也不生成一个未验证可用的模型
    console.error("[provision] 读模型目录失败（按无模型处理，不做 env 兜底）：", errMsg(e));
  }
  return { models: { mode: "merge", providers: {} }, primaryModel: null };
}

/**
 * 把「目录托管」的模型段写入租户配置（原地修改）：
 * - models 段与默认主模型始终以目录为准（目录为空 = 空 providers + 无主模型）；
 * - agent 级主模型/别名表/modelPolicy 一并清掉，否则旧兜底模型会从残留引用里
 *   被 control-ui 展示，或在聊天时覆盖目录里的默认模型。
 */
function applyModelSection(
  cfg: Record<string, any>,
  modelCfg: { models: Record<string, unknown>; primaryModel: string | null },
): void {
  cfg.models = modelCfg.models;
  const agents = (cfg.agents && typeof cfg.agents === "object" ? cfg.agents : {}) as Record<string, any>;
  const defaults = (agents.defaults && typeof agents.defaults === "object" ? agents.defaults : {}) as Record<string, any>;
  if (modelCfg.primaryModel) defaults.model = { primary: modelCfg.primaryModel };
  else delete defaults.model;
  delete defaults.modelPolicy;
  delete defaults.models;
  const entries = (agents.entries && typeof agents.entries === "object" ? agents.entries : {}) as Record<string, any>;
  for (const v of Object.values(entries)) {
    if (!v || typeof v !== "object") continue;
    delete (v as Record<string, unknown>).model;
    delete (v as Record<string, unknown>).models;
    delete (v as Record<string, unknown>).modelPolicy;
  }
  agents.defaults = defaults;
  cfg.agents = agents;
}

/**
 * 员工端侧栏智能体卡头像统一用 AgentVerse logo。
 *
 * 只能写 data URI：gateway 的 validateIdentityAvatar 虽然也接受 http(s) 绝对 URL，
 * 但员工端 control-ui 只渲染 data:image/* 与站内 "/" 路径（bundle 内 ap()/Wf），
 * 绝对 URL 会被丢弃并回落默认表情脸——即「配置改了图标却没变」。
 * 详见 src/lib/tenant/avatar.ts。
 */
let logoAvatarCache: string | null | undefined;

export function agentLogoAvatar(): string {
  if (logoAvatarCache === undefined) {
    try {
      logoAvatarCache = publicPathToDataUri("/ui/agentverse-logo.svg");
    } catch {
      logoAvatarCache = null; // 读不到文件时不写 avatar，让 gateway 用默认身份
    }
  }
  return logoAvatarCache ?? "";
}

function buildOpenclawJson(
  token: string,
  trustedProxyIp: string,
  models: Record<string, unknown>,
  primaryModel: string | null,
): string {
  const publicHost = env("TENANT_PUBLIC_HOST", "127.0.0.1");
  const entryPort = envInt("TENANT_ENTRY_PORT", 8890);
  return JSON.stringify(
    {
      gateway: {
        mode: "local",
        port: 18789,
        bind: "custom",
        customBindHost: "0.0.0.0",
        auth: {
          mode: "trusted-proxy",
          password: token,
          trustedProxy: {
            userHeader: "x-forwarded-user",
            requiredHeaders: ["x-oc-secret"],
            // 每用户即本租户 owner，gateway 只服务该用户：授予 admin 使官方 UI
            // 不出现“访问受限/申请管理员权限”提示，且用户可自助配置自己的助手。
            // （默认 auto-approve scope 不含 operator.admin，UI 会永久挂受限 banner）
            // 前提（2026-11-25）：auto-approve 只对可信来源生效，而可信来源现在只能是
            // nginx 固定 IP（租户专属网络分段后唯一够得到本网段的路径），即验过 ticket 的真实员工。
            deviceAutoApprove: {
              enabled: true,
              scopes: [
                "operator.admin",
                "operator.approvals",
                "operator.questions",
                "operator.read",
                "operator.write",
              ],
            },
          },
        },
        controlUi: {
          allowedOrigins: [
            `http://${publicHost}:${entryPort}`,
            `http://127.0.0.1:${entryPort}`,
          ],
          // 必须与 nginx 注入的 data-openclaw-control-ui-base-path="/ui" 一致：
          // agent.identity.get 会把 data URI 转成「同源资源 URL」，官方 control-ui
          // 只接受带该前缀的路径（裸 /avatar/main 会被 yT()/lT() 丢弃 → 默认黄脸）。
          basePath: "/ui",
          // 豁免 build mismatch 检查（UI 由 nginx 独立发布，不经容器内 dist）
          root: "/app/dist/control-ui",
        },
        trustedProxies: [`${trustedProxyIp}/32`],
      },
      agents: {
        defaults: {
          workspace: "/home/node/.openclaw/workspace",
          // 无默认模型时不写 model 段：写成内置默认（openai/gpt-6-astra）
          // 会让 control-ui 显示一个未配置的模型（models list 实测会列出它）
          ...(primaryModel ? { model: { primary: primaryModel } } : {}),
        },
        entries: { main: { identity: agentLogoAvatar() ? { avatar: agentLogoAvatar() } : {} } },
      },
      // P1（2026-11-26）：联网搜索/网页抓取出厂默认开；管理端「智能体配置」可按租户关
      tools: {
        web: {
          search: { enabled: true },
          fetch: { enabled: true },
        },
      },
      models,
    },
    null,
    2,
  );
}

async function createContainer(tenant: TenantRecord): Promise<void> {
  const tenantId = tenant.id;
  const name = resolveContainerName(tenant);
  // 版本来源与「镜像升级」页保持一致：oc_setting.active_image 优先，未设置时回退 .env 的 TENANT_IMAGE
  // （此前只看 env，导致升级页生效后新建租户仍用旧 tag）
  const { activeImage, tenantEnvArgs } = await import("./catalog");
  const image = await activeImage();
  // 镜像缺失时 docker run 会卡在 pull 上直到 180s 超时（期间容器不创建），先快速失败并给出指引
  const imgProbe = await run("docker", ["image", "inspect", "--format", "{{.Id}}", image], 15_000);
  if (imgProbe.code !== 0) {
    throw new Error(`租户镜像 ${image} 不存在：请先在宿主执行 docker pull ${image}（离线环境用 docker load 导入镜像包）后重试开通`);
  }
  const stateRoot = env("TENANT_STATE_ROOT", defaultStateRoot());
  const nginxContainer = env("NGINX_CONTAINER", "agentportal-nginx");
  const stateDir = await resolveStateDir(tenantId, stateRoot);
  // 自研技能源目录（只读挂载；标准清单中 sourceType=path 的自研技能条目指向容器内 /opt/local-skills/<技能名>）
  const localSkillsDir = env("LOCAL_SKILLS_DIR", path.join(stateRoot, "local-skills"));
  await fs.mkdir(localSkillsDir, { recursive: true });
  const containerIp = resolveContainerIp(tenant);
  const nginxIp = resolveNginxIp(tenant);

  await fs.mkdir(stateDir, { recursive: true });
  // 容器内 openclaw 以 uid 1000(node) 运行，而宿主运行用户可能是 998（install.sh 的 useradd -r），
  // 不授权的话容器写不了 state，gateway 永远不 ready（表现为 health check timeout 180s）
  await ensureContainerStateWritable(stateDir);
  const cfgPath = path.join(stateDir, "openclaw.json");
  // 重建语义（2026-11-26 调整）：保留管理员已有定制（tools/身份/模型覆盖等），
  // 只刷新与网络/认证强相关的字段（token、trustedProxies、gateway 绑定）；
  // 无旧配置（全新租户）→ 完整新建。
  const modelCfg = await buildTenantModelConfig();
  const fresh = JSON.parse(buildOpenclawJson(tenant.token, nginxIp, modelCfg.models, modelCfg.primaryModel)) as Record<string, any>;
  let cfg: Record<string, any> = fresh;
  let isNewState = true;
  try {
    const old = JSON.parse(await fs.readFile(cfgPath, "utf8")) as Record<string, any>;
    await fs.copyFile(cfgPath, `${cfgPath}.pre-recreate-${Date.now()}`); // 重建/迁移前留现场
    if (old && typeof old === "object" && old.gateway && typeof old.gateway === "object") {
      cfg = old;
      cfg.gateway = { ...fresh.gateway, ...cfg.gateway };
      cfg.gateway.port = fresh.gateway.port;
      cfg.gateway.bind = fresh.gateway.bind;
      cfg.gateway.customBindHost = fresh.gateway.customBindHost;
      cfg.gateway.trustedProxies = fresh.gateway.trustedProxies;
      cfg.gateway.auth = { ...(cfg.gateway.auth ?? {}), ...fresh.gateway.auth };
      cfg.gateway.controlUi = fresh.gateway.controlUi;
      isNewState = false;
      // 模型段属平台托管（目录是唯一来源）：旧版兜底的 szr/Qwen3.8 不能随重建保留
      applyModelSection(cfg, modelCfg);
    }
  } catch {
    // 全新租户或旧配置损坏 → 用完整新建配置
  }
  // 全新租户（或 state 丢失后重建）：初始配置直接带上活跃模板，容器首次启动即生效；
  // 失败不阻断开通，按基础配置启动，管理员可在「配置同步」页手动同步。
  if (isNewState) {
    try {
      const { seedTemplateForNewTenant } = await import("./agent-template");
      await seedTemplateForNewTenant(tenantId, cfg, stateDir);
    } catch (e) {
      console.error(`[provision] ${tenantId} 开通时套用活跃模板失败（按基础配置开通）：`, errMsg(e));
    }
  }
  await fs.writeFile(cfgPath, JSON.stringify(cfg, null, 2), "utf8");

  // 网段变更（自定义 IP 改值/还原）时旧网络网段不匹配 → 重建；否则幂等 ensure
  const nginxC = nginxContainer;
  const net = tenantNetName(tenantId);
  const netInfo = await run("docker", ["network", "inspect", "-f", "{{range .IPAM.Config}}{{.Subnet}}{{end}}", net], 10_000);
  if (netInfo.code === 0 && netInfo.stdout && netInfo.stdout !== resolveSubnet(tenant)) {
    await recreateTenantNetwork(tenant, nginxC);
  } else {
    await ensureTenantNetwork(tenant, nginxC);
  }

  // 重建容器：专属网络 + 固定 IP，不再发布宿主端口。
  // 安全边界 = 租户专属网络（租户互不可见）+ trustedProxies=nginx 固定 IP。
  await run("docker", ["rm", "-f", name], 30_000); // 忽略失败（无旧容器属正常）
  // 容器名被改过：清理旧派生名容器（oc-<id>），避免孤儿占用
  if (name !== `oc-${tenantId}`) {
    await run("docker", ["rm", "-f", `oc-${tenantId}`], 30_000).catch(() => undefined);
  }
  const { code, stderr } = await run(
    "docker",
    [
      "run", "-d",
      "--name", name,
      "--restart", "unless-stopped",
      "--network", tenantNetName(tenantId),
      "--ip", containerIp,
      "-v", `${stateDir}:/home/node/.openclaw`,
      "-v", `${localSkillsDir}:/opt/local-skills:ro`,
      // 模型密钥 + 凭据库只经 env 注入，不落配置文件（2026-12-01）
      ...(await tenantEnvArgs()),
      image,
    ],
    180_000, // 首次可能拉镜像，放宽超时
  );
  if (code !== 0) throw new Error(`docker run failed: ${stderr.slice(-400)}`);

  // 技能依赖路径文件在容器可写层，重建即丢 → 每次创建容器后重新写入。
  // 放在探活之前：即使网关启动失败，依赖配置也已就位（不与健康检查绑定）。
  await ensureTenantDependencies(name);

  // 状态锁恢复：重建场景（旧容器被强杀/docker 清理）下，gateway 状态锁仍指向
  // 旧 pid-ns，新容器 doctor 会卡在“等待旧 Gateway 释放状态”循环。
  // 全新租户无锁 → 输出无 --confirm hash → 跳过。
  await recoverGatewayLock(name);

  await waitForGatewayResilient(name, containerIp, 18789, 180_000);
}

/**
 * 目录为空时清理租户配置里的遗留模型（2026-12-02）：
 * 旧版本在目录为空时会把 .env 的 TENANT_MODEL_*（szr/Qwen3.8）兜底写进 openclaw.json，
 * control-ui 因此列出一个实际不可用的模型。目录为空 = 未配置模型：这里清空 models 段
 * 并重启容器（仅在检测到遗留时执行，之后配置已干净不再重启）。
 * 目录非空时不动配置 —— 模型变更统一走「下发到全部租户」。
 */
async function pruneLegacyModelsIfCatalogEmpty(tenant: TenantRecord): Promise<void> {
  const stateDir = await resolveStateDir(tenant.id, env("TENANT_STATE_ROOT", defaultStateRoot()));
  const cfgPath = path.join(stateDir, "openclaw.json");
  let cfg: Record<string, any>;
  try {
    cfg = JSON.parse(await fs.readFile(cfgPath, "utf8")) as Record<string, any>;
  } catch {
    return; // 无配置：容器自行生成，不需要清理
  }
  const agents = (cfg.agents && typeof cfg.agents === "object" ? cfg.agents : {}) as Record<string, any>;
  const defaults = (agents.defaults && typeof agents.defaults === "object" ? agents.defaults : {}) as Record<string, any>;
  const hasModelRef = (v: unknown) => !!v && typeof v === "object" && Object.keys(v as Record<string, unknown>).length > 0;
  const providers = (cfg.models as Record<string, any> | undefined)?.providers;
  const legacy =
    (providers && Object.keys(providers).length > 0) ||
    hasModelRef(defaults.model) ||
    hasModelRef(defaults.models) ||
    Object.values(agents.entries ?? {}).some((e) => hasModelRef((e as any)?.model) || hasModelRef((e as any)?.models));
  if (!legacy) return;

  let catalogEmpty = false;
  try {
    const { buildProvidersFromCatalog } = await import("./catalog");
    catalogEmpty = (await buildProvidersFromCatalog()) === null;
  } catch {
    return; // 读库失败：不动配置
  }
  if (!catalogEmpty) return;

  applyModelSection(cfg, { models: { mode: "merge", providers: {} }, primaryModel: null });
  try {
    await fs.copyFile(cfgPath, `${cfgPath}.pre-prune-${Date.now()}`);
  } catch {
    // 备份失败不阻塞
  }
  try {
    await fs.writeFile(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
    await run("chown", ["1000:1000", cfgPath], 15_000).catch(() => undefined);
    console.log(`[provision] ${tenant.id}: 模型目录为空，已清理配置中的遗留模型段并重启容器`);
    await run("docker", ["restart", resolveContainerName(tenant)], 60_000);
  } catch (e) {
    // 清理失败不能阻断开通/登录（最坏情况是 UI 仍显示旧模型，不影响可用性）
    console.error(`[provision] ${tenant.id}: 清理遗留模型段失败：`, errMsg(e));
  }
}

/**
 * 服务启动时的一次性迁移（2026-12-02）：模型目录为空时清理所有租户配置里的
 * 遗留兜底模型段。挂在 instrumentation 里执行，不依赖用户登录触发；
 * 目录非空则直接返回（模型变更统一走「下发到全部租户」）。
 */
export async function pruneLegacyModelsOnBoot(): Promise<void> {
  try {
    const { buildProvidersFromCatalog } = await import("./catalog");
    if ((await buildProvidersFromCatalog()) !== null) return;
    const tenants = await prisma.tenant.findMany({ where: { status: "ACTIVE" } });
    for (const t of tenants) {
      try {
        await pruneLegacyModelsIfCatalogEmpty(t);
      } catch (e) {
        console.warn(`[provision] ${t.id}: 启动清理遗留模型失败：`, errMsg(e));
      }
    }
  } catch (e) {
    console.warn("[provision] 启动清理遗留模型跳过：", errMsg(e));
  }
}

// ---------- nginx 同步 ----------

function nginxTenantBlock(t: TenantRecord): string {
  const ip = resolveContainerIp(t);
  const sub = resolveSubnet(t);
  const nIp = resolveNginxIp(t);
  return `
    # ---------- 租户 ${t.id}（provisioner 自动开通）----------
    # 租户专属网络 oc-net-${t.id}（${sub}），容器 IP ${ip}，不发布宿主端口；
    # gateway 仅信任 nginx 在本网的固定 IP ${nIp}（跨租户隔离 2026-11-25）。
    location /oc/${t.id}/ {
        set $oc_tenant ${t.id};
        auth_request /_internal/ticket-check;
        auth_request_set $oc_user $upstream_http_x_oc_user;

        proxy_pass http://${ip}:18789/;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $http_host;
        proxy_set_header Origin $http_origin;
        proxy_set_header X-Forwarded-For $remote_addr;   # 重写而非追加：防 XFF 伪造（gateway 建议 overwrite）
        proxy_set_header x-forwarded-user $oc_user;
        proxy_set_header x-oc-secret ${t.secret};
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }`;
}

async function syncNginxInternal(): Promise<void> {
  const tenants = await prisma.tenant.findMany({
    where: { status: "ACTIVE" },
    orderBy: { id: "asc" },
  });

  // 0) 宿主防火墙幂等补规则（需 root；非 root 时静默跳过，由 root 侧 systemd 承担）
  if (!firewallApplied) {
    try {
      await applyTenantFirewall(tenants.map((t) => ({ subnet: resolveSubnet(t) })));
      firewallApplied = true;
    } catch (e) {
      console.error("[provision] applyTenantFirewall failed:", errMsg(e));
    }
  }

  // 1) 兼容旧工具：刷新 tenants.json 镜像（root 侧防火墙脚本也读本文件；
  //    附解析后的容器 IP/名，自定义网段租户的防火墙规则才能算对）
  const mirror: Record<string, { label: string; gatewayPort: number; token: string; secret: string; containerIp: string; containerName: string }> = {};
  for (const t of tenants) {
    mirror[t.id] = { label: t.label, gatewayPort: t.gatewayPort, token: t.token, secret: t.secret, containerIp: resolveContainerIp(t), containerName: resolveContainerName(t) };
  }
  try {
    await fs.mkdir(path.dirname(LEGACY_REGISTRY), { recursive: true });
    await fs.writeFile(LEGACY_REGISTRY, JSON.stringify(mirror, null, 2), "utf8");
  } catch {
    // 镜像写失败不阻塞主流程
  }

  // 2) 生成 nginx 配置
  const conf = `# AgentVerseOS 统一入口（provisioner 自动生成，勿手改）
# 拓扑（网络分段，2026-11-25 跨租户隔离修复）：
#   员工浏览器 ──▶ :8890 (本容器)
#     ├── /            → AgentVerseOS (Next 3001，经默认 bridge)：登录页/管理台/官方 UI 静态
#     └── /oc/<tid>/   → auth_request 验 ticket → 注入员工身份 → 租户专属网络 oc-net-<tid>
#                         的容器固定 IP:18789（租户互不可见；gateway 只信任 nginx 在本网的固定 IP）
# 生成时间：${new Date().toISOString()}（共 ${tenants.length} 个租户）
#
# 安全边界：ticket（auth_request 子请求）+ 来源 IP（租户网段仅 nginx 可达）
#   + 宿主防火墙（DOCKER-USER：10.44.0.0/16 → 宿主 IP DROP，见 provisioner applyTenantFirewall）
#
# 踩坑记录（2026-11-24）：
#   - auth_request_set 必须用 $upstream_http_x_oc_user（子请求 upstream 响应头）
#   - X-Forwarded-For 必须用 $proxy_add_x_forwarded_for
#   - x-oc-secret 为每租户随机密钥，gateway 侧仅校验非空（gateway 语义）；真实边界 = ticket + 网络分段

map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

upstream admin_next {
    server 172.17.0.1:3001;   # 宿主上的 AgentVerseOS 管理端
}

server {
    listen 80;
    server_name _;

    # ---------- 统一入口：登录 / 管理台 / 官方 UI ----------
    location / {
        proxy_pass http://admin_next;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $http_host;
        proxy_set_header X-Forwarded-For $remote_addr;   # 重写而非追加：防 XFF 伪造（gateway 建议 overwrite）
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 1800s;   # 标准清单批量下发/补装需逐租户串行安装，放宽读超时
        proxy_send_timeout 1800s;
    }

    # ---------- v14（2026-12-02）：被裁剪的官方页面路由，服务端直接 302 ----------
    # 背景：员工端只保留 聊天/会话/自动化/个人资料/外观；其余官方页面（系统、活动、日志、
    # 用量、插件、技能、终端…）仅靠前端 portal-features.js 隐藏，直链（如 /ui/systems）
    # 仍可进入。这里在 nginx 层再封一道，不依赖浏览器 JS。
    # 路由清单来源：public/ui/assets/control-ui-connection-*.js 的 path 表（2026.11.5 已核对）。
    # 设置类：只放行 profile / appearance / sessions，其余回外观页。
    location ~ ^/ui/settings(?:/(?!profile$|appearance$|sessions$).*)?$ {
        return 302 /ui/settings/appearance;
    }
    location ~ ^/ui/(?:activity|apps|cloud-workers|config|custodian|dashboard|dashboards|debug|logs|meetings|memory-import|plugin|plugins|portals|skills|systems|templates|terminal|usage|workboard|worktrees)(?:/|$) {
        return 302 /ui/chat;
    }

    # ---------- control-ui 助手头像资源：/ui/avatar/<agentId>?v=<rev> ----------
    # 租户 gateway 配了 gateway.controlUi.basePath=/ui，agent.identity.get 返回
    # /ui/avatar/<id>?v=<rev>；官方前端只接受带 resourceBasePath(/ui) 前缀的同源
    # 资源路径，并会 fetch 它拿 blob。这里必须精确转给 Next 路由（按 ticket/登录
    # 会话识别租户后读 identity.avatar），不能落到下面的 index.html 回退，否则
    # fetch 到的是 HTML，图片解析失败 → 侧栏回落默认黄脸。
    location ^~ /ui/avatar/ {
        proxy_pass http://admin_next;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $http_host;
        proxy_set_header X-Forwarded-For $remote_addr;   # 重写而非追加：防 XFF 伪造
        proxy_set_header Cookie $http_cookie;
    }

    # ---------- control-ui 用户头像资源：/ui/api/users/<profileId>/avatar?v=<rev> ----------
    # 与 /ui/avatar/ 同类问题（2026-12-07 修复）：presence 的 selfUser.avatarUrl 是带
    # /ui 前缀的同源路径，不精确转给 Next 路由就会落到下面 location /ui/ 的 index.html
    # 回退 → 浏览器 <img> 拿到 HTML，解析失败 → 个人资料页永远显示默认头像（头像其实
    # 已写入租户 state 库）。Next 路由按 ticket/登录会话识别租户后读 user_profiles 表。
    location ^~ /ui/api/users/ {
        proxy_pass http://admin_next;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $http_host;
        proxy_set_header X-Forwarded-For $remote_addr;   # 重写而非追加：防 XFF 伪造
        proxy_set_header Cookie $http_cookie;
    }

    # ---------- control-ui 外发媒体下载：/ui/api/chat/media/outgoing/<sessionKey>/<id>/(full|thumbnail) ----------
    # 与 /ui/api/users/ 同类问题（2026-12-07 修复）：附件下载 URL 是带 /ui 前缀的同源
    # 路径，不精确转就落到下面 location /ui/ 的 index.html 回退 → 浏览器把 HTML（约
    # 42KB，状态码 200）当附件文件存盘（test1 PPT 下载事件：磁盘原文件 551KB 完好，
    # 下载得到 42KB HTML → WPS 报「文件已损坏」）。Next 路由按 ticket/登录会话识别
    # 租户后流式转发到该租户 gateway；mediaTicket 只在签发侧有效，多候选试探安全。
    # buffering off：大文件（视频 GB 级）流式透传不落地。
    location ^~ /ui/api/chat/media/ {
        proxy_pass http://admin_next;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $http_host;
        proxy_set_header X-Forwarded-For $remote_addr;   # 重写而非追加：防 XFF 伪造
        proxy_set_header Cookie $http_cookie;
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_read_timeout 600s;
        proxy_send_timeout 600s;
    }

    # ---------- control-ui 入站/工作区附件：/ui/__openclaw__/assistant-media ----------
    # 与 /ui/api/chat/media/ 同类问题（2026-12-08 修复，方案已知问题 #10）：官方 UI
    # 的附件可用性探测（meta=1，需 gateway operator 鉴权）与字节下载（HMAC
    # mediaTicket）都按 data-openclaw-control-ui-base-path=/ui 拼成 /ui 前缀同源
    # 路径，不精确转就落到下面 location /ui/ 的 index.html 回退 → 用户上传的文件
    # chip 永远「不可用」。Next 路由按 ticket/登录会话识别租户后，经本 nginx 的
    # /oc/<tid>/（auth_request 同一套边界）再进租户 gateway —— 不直连容器 IP
    # （trusted-proxy 模式下宿主 veth 过不了 operator 鉴权，实测 401）。
    location ^~ /ui/__openclaw__/assistant-media {
        proxy_pass http://admin_next;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $http_host;
        proxy_set_header X-Forwarded-For $remote_addr;   # 重写而非追加：防 XFF 伪造
        proxy_set_header Cookie $http_cookie;            # auth_request 验 ticket 靠它
        proxy_buffering off;                             # 大文件（视频 GB 级）流式透传不落地
        proxy_request_buffering off;
        proxy_read_timeout 600s;
        proxy_send_timeout 600s;
    }

    # ---------- 官方 UI（SPA）：刷新/直访深路由（如 /ui/chat/main）回退 index.html ----------
    # 官方 UI 是 history 路由，Next public/ 静态托管没有 SPA 回退，直接刷新会 404。
    # 策略：带扩展名的资产（js/css/font/图片）直通；其余 /ui/ 文档请求一律交给 index.html，
    # 由前端 history 路由接管。拼错的资产仍会得到真实 404。
    #
    # 2026-11-24 深路由启动失败（"Control UI did not start"）修复：
    #   index.html 内资产引用是相对路径（./assets/...）。深路由回退后文档 URL 仍是
    #   /ui/chat/main，相对资产被解析成 /ui/chat/assets/... → 404 → 应用挂载不了。
    #   修复：向文档注入 <base href="/ui/">（浏览器相对引用改按 base 解析），并 stamp
    #   官方 data-openclaw-control-ui-base-path 属性（gateway 自服务 UI 时的标准行为）。
    #   同时注入 Portal 层退出按钮（官方 UI 无登出入口）。
    #   sub_filter 需要未压缩 HTML：告知上游 Next 不 gzip。
    location = /ui/index.html {
        proxy_pass http://admin_next/ui/index.html;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $http_host;
        proxy_set_header X-Forwarded-For $remote_addr;   # 重写而非追加：防 XFF 伪造（gateway 建议 overwrite）
        proxy_set_header Accept-Encoding "";
        sub_filter_once on;   # text/html 在默认 sub_filter_types 中，显式声明会告警
        sub_filter '<html ' '<html data-openclaw-control-ui-base-path="/ui" ';
        sub_filter '<head>' '<head><base href="/ui/"><script src="portal-features.js" defer></script>';
        # v11.3（2026-11-27）/ v14（2026-12-02）：初始标签页标题去 OpenClaw 化（防 JS 加载前闪现）
        sub_filter '<title>OpenClaw Control</title>' '<title>AgentVerseOS</title>';
    }

    location ~* ^/ui/.*\\.[a-z0-9]+$ {
        proxy_pass http://admin_next;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-For $remote_addr;   # 重写而非追加：防 XFF 伪造（gateway 建议 overwrite）
    }

    location /ui/ {
        rewrite ^ /ui/index.html break;
        proxy_pass http://admin_next;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $http_host;
        proxy_set_header X-Forwarded-For $remote_addr;   # 重写而非追加：防 XFF 伪造（gateway 建议 overwrite）
        proxy_set_header Accept-Encoding "";
        sub_filter_once on;   # text/html 在默认 sub_filter_types 中，显式声明会告警
        sub_filter '<html ' '<html data-openclaw-control-ui-base-path="/ui" ';
        sub_filter '<head>' '<head><base href="/ui/"><script src="portal-features.js" defer></script>';
        # v11.3（2026-11-27）/ v14（2026-12-02）：初始标签页标题去 OpenClaw 化（防 JS 加载前闪现）
        sub_filter '<title>OpenClaw Control</title>' '<title>AgentVerseOS</title>';
    }
    # ---------- auth_request 子请求端点（仅 internal）----------
    location = /_internal/ticket-check {
        internal;
        proxy_pass http://admin_next/api/auth/ws-ticket-check;
        proxy_set_header Host $host;
        proxy_set_header Cookie $http_cookie;
        proxy_set_header X-OC-Tenant $oc_tenant;
    }
${tenants.map((t) => nginxTenantBlock(t)).join("")}
}
`;
  const confPath = env("NGINX_CONF_PATH", path.join(AGENTPORTAL_HOME, "nginx", "agentportal.conf"));
  // 注意：必须原地写（fs.writeFile 截断写，保留 inode）。nginx 容器 bind mount 钉在启动时的
  // inode 上，temp+rename/sed -i 会产生新 inode → 容器读到旧配置（2026-11-27 v11.3 踩过，
  // 当时 sed -i 改 conf 后容器不生效，重建容器修复）。手改文件时同理：用 `cat tmp > conf`。
  await fs.writeFile(confPath, conf, "utf8");

  // 3) 测试 + 平滑 reload
  const container = env("NGINX_CONTAINER", "agentportal-nginx");
  const test = await run("docker", ["exec", container, "nginx", "-t"], 15_000);
  if (test.code !== 0) {
    throw new Error(`nginx -t failed: ${test.stderr.slice(-300)}`);
  }
  const reload = await run("docker", ["exec", container, "nginx", "-s", "reload"], 15_000);
  if (reload.code !== 0) {
    throw new Error(`nginx reload failed: ${reload.stderr.slice(-300)}`);
  }
}

/** 重新生成 nginx 配置并 reload（租户注册表变更：secret/label 等）。已导出供密钥维护使用。 */
export async function syncNginx(): Promise<void> {
  await syncNginxInternal();
}

/** 轮换租户密钥（x-oc-secret）：新随机值写 DB + 重新生成 nginx 配置。
 *  gateway 侧对 x-oc-secret 仅校验非空，无需改容器配置；返回新值（只展示一次）。 */
export async function rotateTenantSecret(tenantId: string): Promise<string> {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) throw new Error(`租户 ${tenantId} 不存在`);
  const secret = crypto.randomBytes(16).toString("hex");
  await prisma.tenant.update({ where: { id: tenantId }, data: { secret } });
  await syncNginx();
  console.log(`[provision] 租户 ${tenantId} 密钥已轮换，nginx 已重载`);
  return secret;
}

/** 更新租户显示名（label） */
export async function updateTenantLabel(tenantId: string, label: string): Promise<string> {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) throw new Error(`租户 ${tenantId} 不存在`);
  const l = String(label || "").trim();
  if (l.length > 64) throw new Error("显示名过长（≤64 字符）");
  await prisma.tenant.update({ where: { id: tenantId }, data: { label: l } });
  console.log(`[provision] 租户 ${tenantId} 显示名 → ${l || "(空)"}`);
  return l;
}

// ---------- 地址维护：端口 / 容器 IP / 容器名 / 密钥可编辑（2026-11-26）----------

const DOCKER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

/** 密钥可编辑校验：可打印 ASCII，排除 nginx 配置/插值敏感字符，长度 8-128 */
function validateSecret(s: string): string | null {
  if (s.length < 8 || s.length > 128) return "密钥长度需 8-128 字符";
  if (!/^[\x21-\x7E]+$/.test(s)) return "密钥仅允许可打印 ASCII 字符";
  if (/["\\#;$\s]/.test(s)) return "密钥不能包含空格、引号、#、$、; 等字符";
  return null;
}

export interface TenantNetworkUpdate {
  gatewayPort?: number | null; // 不改/恢复派生：传 undefined；改：整数
  containerIp?: string | null; // 不改：undefined；空/"" = 恢复派生
  containerName?: string | null; // 不改：undefined；空/"" = 恢复派生
}

/**
 * 更新租户网络地址（端口/容器 IP/容器名）。任一变化 → 重建容器（网络/名字变）
 * + 重新生成 nginx；仅密钥变化走 setTenantSecret（不重建）。
 * 返回 { recreated, container, containerIp, gatewayPort }。
 */
export async function updateTenantNetwork(
  tenantId: string,
  changes: TenantNetworkUpdate,
): Promise<{ recreated: boolean; container: string; containerIp: string; gatewayPort: number }> {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) throw new Error(`租户 ${tenantId} 不存在`);

  // ---- 解析 + 校验新值 ----
  const min = envInt("TENANT_PORT_MIN", 18790);
  const max = envInt("TENANT_PORT_MAX", 18899);
  let newPort = tenant.gatewayPort;
  if (changes.gatewayPort !== undefined) {
    const p = Number(changes.gatewayPort);
    if (!Number.isInteger(p) || p < min || p > max) throw new Error(`端口需在 ${min}-${max}`);
    const holder = await prisma.tenant.findFirst({ where: { id: { not: tenantId }, gatewayPort: p } });
    if (holder) throw new Error(`端口 ${p} 已被租户 ${holder.id} 占用`);
    newPort = p;
  }
  let newIp: string | null = tenant.containerIp;
  if (changes.containerIp !== undefined) {
    const v = String(changes.containerIp || "").trim();
    if (!v) {
      newIp = null; // 恢复派生
    } else {
      const err = validateTenantIp(v);
      if (err) throw new Error(err);
      // 与其他租户的解析后容器 IP / nginx IP 不冲突
      const others = await prisma.tenant.findMany({ where: { id: { not: tenantId } } });
      for (const o of others) {
        const oRef = { id: o.id, gatewayPort: o.gatewayPort, containerIp: o.containerIp };
        if (resolveContainerIp(oRef) === v || resolveNginxIp(oRef) === v) {
          throw new Error(`IP ${v} 与租户 ${o.id} 的地址冲突`);
        }
        // 同网段（自定义 IP 落在别人 /24 内）也会撞 nginx .2 / 网关 .1 → 拒绝
        if (ipToSubnet24(v) === resolveSubnet(oRef) && v !== resolveContainerIp(oRef)) {
          // 同网段内只要不是对方容器 IP 且末位不是 .1/.2（已校验）就不冲突，放行
        }
      }
      newIp = v;
    }
  }
  let newName: string | null = tenant.containerName;
  if (changes.containerName !== undefined) {
    const v = String(changes.containerName || "").trim();
    if (!v) {
      newName = null; // 恢复派生
    } else {
      if (!DOCKER_NAME_RE.test(v)) throw new Error("容器名不合法（字母/数字开头，仅字母数字 . _ -，≤128）");
      const exists = await run("docker", ["inspect", "-f", "{{.Name}}", v], 10_000);
      if (exists.code === 0) throw new Error(`容器名 ${v} 已被占用`);
      newName = v;
    }
  }

  // ---- 计算新旧解析值，判断是否需重建 ----
  const oldRef = { id: tenantId, gatewayPort: tenant.gatewayPort, containerName: tenant.containerName, containerIp: tenant.containerIp };
  const newRef = { id: tenantId, gatewayPort: newPort, containerName: newName, containerIp: newIp };
  const oldName = resolveContainerName(oldRef);
  const newNameResolved = resolveContainerName(newRef);
  const oldIp = resolveContainerIp(oldRef);
  const newIpResolved = resolveContainerIp(newRef);
  const oldSub = resolveSubnet(oldRef);
  const newSub = resolveSubnet(newRef);
  const curState = await containerState(oldName);
  const needsRecreate =
    curState === "missing" || // 容器缺失 → 借本次保存重建（修复失败残留）
    oldName !== newNameResolved || oldIp !== newIpResolved || oldSub !== newSub;

  if (!needsRecreate) {
    // 仅端口变（且 IP 为自定义、网段不变）→ 只改 DB
    if (newPort !== tenant.gatewayPort) {
      await prisma.tenant.update({ where: { id: tenantId }, data: { gatewayPort: newPort } });
      console.log(`[provision] 租户 ${tenantId} 端口 → ${newPort}（自定义 IP，无需重建）`);
    }
    return { recreated: false, container: newNameResolved, containerIp: newIpResolved, gatewayPort: newPort };
  }

  // ---- 重建路径：先落库（容器名/IP 以新值为准），再重建容器/网络/nginx ----
  const wasRunning = curState === "running";
  const newRecord: TenantRecord = {
    id: tenant.id,
    label: tenant.label,
    gatewayPort: newPort,
    token: tenant.token,
    secret: tenant.secret,
    containerName: newName,
    containerIp: newIp,
  };
  await prisma.tenant.update({
    where: { id: tenantId },
    data: { gatewayPort: newPort, containerName: newName, containerIp: newIp },
  });

  await run("docker", ["stop", oldName], 60_000).catch(() => undefined);
  await run("docker", ["rm", "-f", oldName], 30_000).catch(() => undefined);
  await createContainer(newRecord); // 网段变时内部重建网络；含健康检查

  if (!wasRunning) {
    // 原为休眠 → 重建后恢复休眠（保持空闲策略）
    await run("docker", ["stop", newNameResolved], 60_000).catch(() => undefined);
  }

  await syncNginx();

  // 非 root 运行时 iptables 规则无法直接应用：尽力用 sudo -n 重放（失败不阻塞，
  // 下次开机 systemd oneshot 也会重放；tenants.json 镜像已在 syncNginx 刷新）
  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    const replay = await run("sudo", ["-n", "node", path.join(AGENTPORTAL_HOME, "scripts", "apply-tenant-net-rules.mjs")], 30_000).catch(() => null);
    if (!replay || replay.code !== 0) {
      console.warn(`[provision] 租户 ${tenantId} 网络变更后防火墙规则未即时重放（非 root 且 sudo 不可用），将在下次开机时重放`);
    }
  }

  console.log(`[provision] 租户 ${tenantId} 地址已更新：${oldName}→${newNameResolved}，${oldIp}→${newIpResolved}，端口 ${tenant.gatewayPort}→${newPort}${wasRunning ? "" : "（保持休眠）"}`);
  return { recreated: true, container: newNameResolved, containerIp: newIpResolved, gatewayPort: newPort };
}

/** 设置租户密钥为指定值（区别于轮换=随机生成）；nginx 重载后即时生效 */
export async function setTenantSecret(tenantId: string, secret: string): Promise<void> {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) throw new Error(`租户 ${tenantId} 不存在`);
  const s = String(secret || "");
  const err = validateSecret(s);
  if (err) throw new Error(err);
  if (s === tenant.secret) return; // 未变，跳过
  await prisma.tenant.update({ where: { id: tenantId }, data: { secret: s } });
  await syncNginx();
  console.log(`[provision] 租户 ${tenantId} 密钥已更新（手动设置），nginx 已重载`);
}

// ---------- 注册表种子（兼容 POC 手工租户）----------

let seeded = false;
async function ensureRegistrySeeded(): Promise<void> {
  if (seeded) return;
  // 默认关闭：poc/tenants.json 是 syncNginx() 每次写入的"本机租户镜像"（含 token/secret），
  // 旧版本误随仓库分发，导致全新部署空库时把别的环境的手工租户灌进 sys_tenant。
  // 仅从 POC 手工租户环境迁移时显式设 SEED_LEGACY_REGISTRY=1。
  if (env("SEED_LEGACY_REGISTRY", "0") !== "1") {
    seeded = true;
    return;
  }
  const count = await prisma.tenant.count();
  if (count > 0) {
    seeded = true;
    return;
  }
  try {
    const raw = JSON.parse(await fs.readFile(LEGACY_REGISTRY, "utf8"));
    for (const [tid, e] of Object.entries(raw)) {
      const entry = e as { label?: string; gatewayPort?: number; token?: string; secret?: string };
      if (!entry?.gatewayPort || !entry?.secret) continue;
      await prisma.tenant.upsert({
        where: { id: tid },
        update: {},
        create: {
          id: tid,
          label: entry.label ?? tid,
          gatewayPort: entry.gatewayPort,
          token: entry.token ?? "",
          secret: entry.secret,
        },
      });
    }
  } catch {
    // 无遗留注册表（全新部署）→ 无需种子
  }
  seeded = true;
}

/**
 * v11.3（2026-11-27）：租户 gateway-owner display_name = 企业用户昵称。
 * 官方 UI 在 display_name 为空时回退显示原始 id "gateway-owner"（暴露底层实现），
 * 且 trusted-proxy 认证下 gateway 不 seed 该字段（u99a45759 长跑 47h 仍为 null 实证），
 * 由 provisioner 在每次 ready 前幂等补齐。
 * - 仅在 NULL/空/机器默认 "node"（容器 OS 用户）时修正；用户在 profile 页自己改的名字不动。
 * - DB 为 WAL 模式，带 busy timeout 的单条 UPDATE 与 gateway 持库并发安全（t1 已实证重启不覆写）。
 * - state 布局随版本有 <state>/state/openclaw.sqlite 与 <state>/openclaw.sqlite 两种，依次探测。
 * - 失败仅记日志，不阻断 ready（最坏回落到 v11.3 前行为）。
 */
async function ensureOwnerDisplayName(username: string): Promise<void> {
  try {
    const user = await prisma.sysUser.findUnique({ where: { username }, select: { nickname: true } });
    const name = user?.nickname?.trim();
    if (!name) return;
    const stateDir = await resolveStateDir(username, env("TENANT_STATE_ROOT", defaultStateRoot()));
    let dbPath: string | null = null;
    for (const c of [path.join(stateDir, "state", "openclaw.sqlite"), path.join(stateDir, "openclaw.sqlite")]) {
      try {
        await fs.access(c);
        dbPath = c;
        break;
      } catch {
        // 尝试下一种布局
      }
    }
    if (!dbPath) return; // 容器还没跑过（无 DB），下次 ready 再补
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(dbPath, { timeout: 5000 });
    try {
      const row = db.prepare("SELECT display_name FROM user_profiles WHERE id = 'gateway-owner'").get() as
        | { display_name: string | null }
        | undefined;
      const cur = row?.display_name ?? null;
      if (cur !== null && cur.trim() !== "" && cur !== "node") return; // 保留用户自定义名
      db.prepare("UPDATE user_profiles SET display_name = ?, updated_at = ? WHERE id = 'gateway-owner'").run(name, Date.now());
    } finally {
      db.close();
    }
  } catch (e) {
    console.error(`[provision] owner display_name fix for ${username} failed:`, errMsg(e));
  }
}

// ---------- 对外入口 ----------

/**
 * 确保 username 对应的租户容器处于"可连接"状态。
 * - ready：容器健康，可发 ticket
 * - provisioning：首次开通进行中（调用方展示等待页，稍后重试本函数）
 * - failed：开通失败（120s 内重试本函数会直接返回失败，避免刷新狂建容器）
 */
export async function ensureTenantFor(username: string): Promise<ProvisionState> {
  await ensureRegistrySeeded();

  // 应用（重）启动后幂等补一次宿主防火墙规则（仅 root 运行时生效，非 root 静默跳过）
  if (!firewallApplied) {
    try {
      const all = await prisma.tenant.findMany({ select: { id: true, gatewayPort: true, containerIp: true } });
      await applyTenantFirewall(all.map((t) => ({ subnet: resolveSubnet(t) })));
      firewallApplied = true;
    } catch (e) {
      console.error("[provision] firewall re-apply failed:", errMsg(e));
    }
  }

  const existing = await prisma.tenant.findUnique({ where: { id: username } });

  if (existing) {
    if (existing.status !== "ACTIVE") {
      return { status: "failed", error: "该账号的聊天实例已被禁用，请联系管理员" };
    }
    try {
      const name = resolveContainerName(existing);
      const state = await containerState(name);
      if (state === "stopped") {
        // 密钥安全改造前创建的容器没有模型密钥环境变量：docker start 补不了，必须重建注入
        const { containerHasTenantEnv } = await import("./catalog");
        if (await containerHasTenantEnv(name)) {
          const r = await run("docker", ["start", name], 30_000);
          if (r.code !== 0) throw new Error(`docker start failed: ${r.stderr.slice(-300)}`);
          // 状态锁自愈不在这里主动做：实测（2026-12-08 test1）容器 entrypoint 自带的
          // 接管逻辑能在 ~10s 内自己清掉 stale 锁并正常启动；主动 recover-lock 反而有
          // 小概率与自愈中的活心跳相撞（虽有 hash 新鲜度保护会拒绝，但无收益）。stale 锁
          // 卡死场景（如 t1：docker stop SIGTERM+SIGKILL 残留）由下方
          // waitForGatewayResilient 在 180s 探活失败后自动 recover-lock + 重启兑底。
        } else {
          await createContainer(existing);
        }
      } else if (state === "missing") {
        await createContainer(existing);
      } else {
        // 自愈：nginx 容器重建后可能失去到租户网的连接
        const nginxContainer = env("NGINX_CONTAINER", "agentportal-nginx");
        await ensureNginxAttached(existing, nginxContainer);
      }
      await pruneLegacyModelsIfCatalogEmpty(existing);
      // 依赖对齐（幂等）：已在运行的容器和只做 docker start 的休眠容器不经过 createContainer，
      // 在这里补齐，已有租户在登录/唤醒/管理操作后同样能用上技能依赖
      await ensureTenantDependencies(name);
      await waitForGatewayResilient(name, resolveContainerIp(existing), 18789, 180_000);
      await ensureOwnerDisplayName(username);
      // 休眠租户记过的 pending 在此补装（含新建租户首次开通后的对齐）
      kickPackageFill(username);
      return { status: "ready", tenant: existing };
    } catch (e) {
      FAILURES.set(username, { error: errMsg(e), at: Date.now() });
      return { status: "failed", error: errMsg(e) };
    }
  }

  // 不在注册表 → 首次开通
  const failed = FAILURES.get(username);
  if (failed && Date.now() - failed.at < FAILURE_TTL_MS) {
    return { status: "failed", error: failed.error };
  }
  if (IN_FLIGHT.has(username)) {
    return { status: "provisioning", since: Date.now() };
  }

  const job = (async () => {
    try {
      const others = await prisma.tenant.findMany({ select: { gatewayPort: true } });
      const port = await allocatePort(others.map((t) => t.gatewayPort));
      const token = crypto.randomBytes(20).toString("hex");
      const secret = crypto.randomBytes(16).toString("hex");

      await createContainer({ id: username, label: username, gatewayPort: port, token, secret, containerName: null, containerIp: null });

      const tenant = await prisma.tenant.upsert({
        where: { id: username },
        update: { status: "ACTIVE" },
        create: { id: username, label: username, gatewayPort: port, token, secret },
      });

      await syncNginx();
      // 新建租户：容器就绪后自动装标准清单
      kickPackageFill(username);
    } catch (e) {
      FAILURES.set(username, { error: errMsg(e), at: Date.now() });
      // 清理半成品容器（DB 未入库，端口不再生效）
      try {
        await run("docker", ["rm", "-f", `oc-${username}`], 30_000);
      } catch {
        // 忽略
      }
    } finally {
      IN_FLIGHT.delete(username);
    }
  })();
  IN_FLIGHT.set(username, job);
  void job.catch(() => undefined); // 失败已记录到 FAILURES，调用方轮询时读取

  return { status: "provisioning", since: Date.now() };
}
