/**
 * 平台模型目录 → 租户容器配置生成与下发 + 镜像升级
 * （qchat-next 管理功能搬迁 2026-11-25；智能体目录按用户决策不搬）
 *
 * - 模型目录在管理后台维护（oc_model 表），租户供给时写入 openclaw.json（见 provision.ts）
 * - "下发" = 只重写租户 openclaw.json 的 models 段（平台托管段）+ 重启容器；
 *   gateway/agents 及用户自定义段一律保留；state 卷不受影响
 * - 镜像升级：生效镜像（oc_setting.active_image）+ 用新镜像逐个重建租户容器
 *   （名字/专属网络/固定 IP/state 卷/配置文件全部保留）
 *
 * 新架构适配点（相对 qchat）：容器不发布宿主端口，健康检查走容器 IP
 * （10.44.<idx>.10:18789），重建参数与 provision.ts createContainer 完全一致。
 */
import path from "node:path";
import { promises as fs } from "node:fs";
import { prisma } from "@/lib/prisma";
import {
  run,
  errMsg,
  env,
  stateRootDir,
  resolveStateDir,
  tenantNetName,
  resolveContainerName,
  resolveContainerIp,
  waitForGateway,
  recoverGatewayLock,
} from "./docker";

const log = (...a: unknown[]) => console.log("[catalog]", ...a);

// ---------- 模型目录 ----------

export function maskKey(k: string): string {
  if (k.length <= 8) return "****";
  return k.slice(0, 3) + "****" + k.slice(-4);
}

export interface ModelItem {
  id: string;
  providerId: string;
  modelId: string;
  baseUrl: string;
  api: string;
  displayName: string;
  ctx: number | null;
  enabled: boolean;
  isDefault: boolean;
  apiKey: string; // 已掩码
}

export async function listModels(): Promise<ModelItem[]> {
  const rows = await prisma.ocModel.findMany({ orderBy: { createdAt: "asc" } });
  return rows.map((m) => ({
    id: m.id,
    providerId: m.providerId,
    modelId: m.modelId,
    baseUrl: m.baseUrl,
    api: m.api,
    displayName: m.displayName,
    ctx: m.ctx,
    enabled: m.enabled,
    isDefault: m.isDefault,
    apiKey: maskKey(m.apiKey),
  }));
}

export async function saveModel(input: {
  id: string;
  baseUrl?: string;
  apiKey?: string;
  api?: string;
  displayName?: string;
  ctx?: number | null;
  enabled?: boolean;
  isDefault?: boolean;
}): Promise<void> {
  const full = String(input.id || "").trim();
  const slash = full.indexOf("/");
  if (slash < 1) throw new Error("模型 id 必须为 provider/modelId 格式，如 szr/Qwen3.8");
  const providerId = full.slice(0, slash);
  const modelId = full.slice(slash + 1);
  const baseUrl = String(input.baseUrl || "").trim();
  if (!baseUrl) throw new Error("缺少 baseUrl");
  let apiKey = String(input.apiKey || "");
  // 前端回传掩码（含 ****）时保留原值
  if (apiKey.includes("****")) {
    const cur = await prisma.ocModel.findUnique({ where: { id: full } });
    if (cur) apiKey = cur.apiKey;
    else throw new Error("新增模型必须提供完整 api key");
  }
  if (!apiKey) throw new Error("缺少 api key");
  const data = {
    providerId,
    modelId,
    baseUrl,
    apiKey,
    api: String(input.api || "openai-completions"),
    displayName: String(input.displayName || modelId).trim(),
    ctx: input.ctx ? Number(input.ctx) : null,
    enabled: input.enabled !== false,
  };
  await prisma.ocModel.upsert({ where: { id: full }, update: data, create: { id: full, ...data } });
  if (input.isDefault) await setDefaultModel(full);
  log("模型已保存", full);
}

/** 设默认主模型（全局唯一）；目标必须存在且启用 */
export async function setDefaultModel(id: string): Promise<void> {
  const full = String(id || "").trim();
  if (!full) throw new Error("缺少模型 id");
  const target = await prisma.ocModel.findUnique({ where: { id: full } });
  if (!target) throw new Error(`模型 ${full} 不存在`);
  if (!target.enabled) throw new Error(`模型 ${full} 未启用，不能设为默认`);
  await prisma.$transaction([
    prisma.ocModel.updateMany({ where: { NOT: { id: full } }, data: { isDefault: false } }),
    prisma.ocModel.update({ where: { id: full }, data: { isDefault: true } }),
  ]);
  log("默认主模型 ->", full);
}

export async function deleteModel(id: string): Promise<void> {
  await prisma.ocModel.delete({ where: { id } });
  log("模型已删除", id);
}

/** 启用的模型目录 → models.providers（按 provider 分组）；目录为空返回 null */
export async function buildProvidersFromCatalog(): Promise<{
  mode: string;
  providers: Record<string, unknown>;
} | null> {
  const models = await prisma.ocModel.findMany({ where: { enabled: true }, orderBy: { createdAt: "asc" } });
  if (!models.length) return null;
  const providers: Record<string, Record<string, unknown>> = {};
  for (const m of models) {
    let p = providers[m.providerId] as Record<string, unknown> | undefined;
    if (!p) {
      p = { baseUrl: m.baseUrl, apiKey: m.apiKey, api: m.api, timeoutSeconds: 300, models: [] };
      providers[m.providerId] = p;
    }
    const list = p.models as Array<Record<string, unknown>>;
    list.push({
      id: m.modelId,
      name: m.displayName,
      input: ["text"],
      contextWindow: m.ctx || 131072,
      maxTokens: 32768,
      reasoning: true,
    });
  }
  return { mode: "merge", providers };
}

/** 默认主模型：is_default 标记优先，无标记回退第一个启用模型（仅目录非空时调用） */
export async function defaultPrimaryModelFromCatalog(): Promise<string> {
  const first =
    (await prisma.ocModel.findFirst({ where: { enabled: true, isDefault: true } })) ||
    (await prisma.ocModel.findFirst({ where: { enabled: true }, orderBy: { createdAt: "asc" } }));
  // 兜底不应发生（调用方先判空），满足类型即可
  return first ? first.id : `${env("TENANT_MODEL_PROVIDER", "szr")}/${env("TENANT_MODEL_ID", "Qwen3.8")}`;
}

/** 测试模型连通性：向 {baseUrl}/chat/completions（或 /responses）发最小请求，不写库 */
export async function testModelConnection(input: {
  baseUrl: string;
  apiKey: string;
  modelId: string;
  api?: string;
}): Promise<{ ok: boolean; latencyMs: number; error?: string; detail?: string }> {
  const base = String(input.baseUrl || "").trim().replace(/\/+$/, "");
  if (!base) throw new Error("缺少 baseUrl");
  if (!/^https?:\/\//i.test(base)) throw new Error("baseUrl 必须以 http(s):// 开头");
  const apiKey = String(input.apiKey || "");
  if (!apiKey) throw new Error("缺少 api key");
  const modelId = String(input.modelId || "").trim();
  if (!modelId) throw new Error("缺少 modelId");
  const apiType = String(input.api || "openai-completions");
  const useResponses = apiType === "openai-responses";
  const url = `${base}${useResponses ? "/responses" : "/chat/completions"}`;
  const body = useResponses
    ? { model: modelId, input: "ping", max_output_tokens: 1 }
    : { model: modelId, messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false };
  const t0 = Date.now();
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const latencyMs = Date.now() - t0;
    const text = await res.text();
    if (!res.ok) {
      return { ok: false, latencyMs, error: `HTTP ${res.status}`, detail: text.slice(0, 300) };
    }
    return { ok: true, latencyMs, detail: text.slice(0, 200) };
  } catch (e) {
    const msg = (e as Error)?.name === "TimeoutError" ? "超时（20s）" : (e as Error)?.message || String(e);
    return { ok: false, latencyMs: Date.now() - t0, error: msg };
  }
}

// ---------- 目录下发 ----------

/**
 * 把当前模型目录下发到某个租户：只重写 openclaw.json 的 models 段 + 重启容器。
 * 容器不存在时仅写配置（下次供给/重建自然生效）。
 */
export async function applyModelsToTenant(tenantId: string, restart = true): Promise<string> {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) throw new Error(`租户 ${tenantId} 不存在`);
  const providers = await buildProvidersFromCatalog();
  if (!providers) throw new Error("平台模型目录为空，请先添加模型");

  const stateDir = await resolveStateDir(tenantId, stateRootDir());
  const cfgPath = path.join(stateDir, "openclaw.json");
  const raw = await fs.readFile(cfgPath, "utf8");
  const cur = JSON.parse(raw) as Record<string, unknown>;
  if (!cur.gateway) throw new Error("租户配置缺少 gateway 段，拒绝写入");
  cur.models = providers;
  // 同步默认主模型到 agents.defaults.model.primary（2026-11-25 修复：
  // 此前只重写 models 段，改默认模型下发后容器仍用旧主模型）
  const primary = await defaultPrimaryModelFromCatalog();
  const agents = (cur.agents && typeof cur.agents === "object" ? cur.agents : {}) as Record<string, unknown>;
  const defaults = (agents.defaults && typeof agents.defaults === "object" ? agents.defaults : {}) as Record<string, unknown>;
  const model = (defaults.model && typeof defaults.model === "object" ? defaults.model : {}) as Record<string, unknown>;
  defaults.model = { ...model, primary };
  agents.defaults = defaults;
  cur.agents = agents;
  try {
    await fs.copyFile(cfgPath, `${cfgPath}.pre-apply-${Date.now()}`);
  } catch {
    // 备份失败不阻塞
  }
  await fs.writeFile(cfgPath, JSON.stringify(cur, null, 2), "utf8");
  // 属主修正 best-effort（非 root 时由容器 entrypoint doctor --fix 承担）
  await run("chown", ["-R", "1000:1000", stateDir], 30_000).catch(() => undefined);

  if (restart) {
    const state = await run("docker", ["inspect", "-f", "{{.State.Running}}", resolveContainerName(tenant)]);
    if (state.code === 0) {
      await run("docker", ["restart", resolveContainerName(tenant)], 90_000);
      await waitForGateway(resolveContainerIp(tenant), 18789, 120_000);
      return "applied+restarted";
    }
    return "applied（容器不在运行，未重启）";
  }
  return "applied";
}

/** 对所有 ACTIVE 租户顺序下发（避免内存尖峰） */
export async function applyModelsToAll(): Promise<{
  ok: number;
  failed: Array<{ tid: string; error: string }>;
}> {
  const tenants = await prisma.tenant.findMany({ where: { status: "ACTIVE" }, orderBy: { id: "asc" } });
  let ok = 0;
  const failed: Array<{ tid: string; error: string }> = [];
  for (const t of tenants) {
    try {
      await applyModelsToTenant(t.id, true);
      ok++;
    } catch (e) {
      failed.push({ tid: t.id, error: errMsg(e) });
    }
  }
  return { ok, failed };
}

// ---------- 镜像管理 ----------

const ACTIVE_IMAGE_KEY = "active_image";

export function defaultImage(): string {
  return env("TENANT_IMAGE", "ghcr.io/openclaw/openclaw:2026.11.5");
}

/** 当前生效镜像：oc_setting.active_image 优先，未设置回退 env TENANT_IMAGE */
export async function activeImage(): Promise<string> {
  const s = await prisma.ocSetting.findUnique({ where: { key: ACTIVE_IMAGE_KEY } });
  return s?.value || defaultImage();
}

export async function setActiveImage(image: string): Promise<string> {
  const img = String(image || "").trim();
  if (!/^[a-z0-9._/:@-]+$/i.test(img) || !img.includes("/")) {
    throw new Error("镜像格式不正确，如 ghcr.io/openclaw/openclaw:2026.11.7");
  }
  await prisma.ocSetting.upsert({
    where: { key: ACTIVE_IMAGE_KEY },
    update: { value: img },
    create: { key: ACTIVE_IMAGE_KEY, value: img },
  });
  log("active_image ->", img);
  return img;
}

/**
 * 用指定镜像重建一个租户容器（名字/专属网络/固定 IP/state 卷/配置文件全部保留）。
 * 与 provision.ts createContainer 的差异：不重写 openclaw.json（升级不改配置，
 * 配置变更走"下发目录"/"容器配置"功能）。
 */
export async function rebuildTenantImage(tenantId: string, image: string): Promise<void> {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) throw new Error(`租户 ${tenantId} 不存在`);
  const name = resolveContainerName(tenant);
  const stateDir = await resolveStateDir(tenantId, stateRootDir());
  const cfgPath = path.join(stateDir, "openclaw.json");
  try {
    await fs.access(cfgPath);
    await fs.copyFile(cfgPath, `${cfgPath}.pre-recreate-${Date.now()}`); // 重建前留现场
  } catch {
    // 无配置（不应发生），继续
  }

  await run("docker", ["rm", "-f", name], 30_000); // 忽略失败（无旧容器属正常）
  const { code, stderr } = await run(
    "docker",
    [
      "run", "-d",
      "--name", name,
      "--restart", "unless-stopped",
      "--network", tenantNetName(tenantId),
      "--ip", resolveContainerIp(tenant),
      "-v", `${stateDir}:/home/node/.openclaw`,
      image,
    ],
    180_000, // 首次可能拉镜像，放宽超时
  );
  if (code !== 0) throw new Error(`docker run failed: ${stderr.slice(-400)}`);

  await recoverGatewayLock(name);
  await waitForGateway(resolveContainerIp(tenant), 18789, 180_000);
}

// ---------- 镜像升级任务（进程内顺序执行，同时只允许一个）----------
// 注意：任务状态存进程内存，Next server 重启即丢失（与 qchat 行为一致；
// 更完善的 imageVersion 追踪/回滚在后续升级流水线任务中做）

export interface UpgradeJob {
  running: boolean;
  image: string;
  startedAt: number;
  current: string | null;
  done: Array<{ tid: string; ok: boolean; error?: string }>;
}

let upgradeJob: UpgradeJob | null = null;

export function upgradeStatus(): UpgradeJob | null {
  return upgradeJob;
}

export async function startUpgrade(image?: string): Promise<UpgradeJob> {
  if (upgradeJob?.running) throw new Error("已有升级任务进行中");
  const img = (image?.trim() || (await activeImage()));
  const job: UpgradeJob = { running: true, image: img, startedAt: Date.now(), current: null, done: [] };
  upgradeJob = job;
  void (async () => {
    const tenants = await prisma.tenant.findMany({ where: { status: "ACTIVE" }, orderBy: { id: "asc" } });
    for (const t of tenants) {
      job.current = t.id;
      try {
        await rebuildTenantImage(t.id, img);
        job.done.push({ tid: t.id, ok: true });
      } catch (e) {
        job.done.push({ tid: t.id, ok: false, error: errMsg(e) });
      }
    }
    job.current = null;
    job.running = false;
    log("镜像升级任务完成", JSON.stringify(job.done));
  })();
  return job;
}
