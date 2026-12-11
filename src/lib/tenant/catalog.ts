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
  waitForGatewayResilient,
  recoverGatewayLock,
  ensureContainerStateWritable,
  ensureTenantDependencies,
} from "./docker";
import { templateHash } from "./template-hash";

const log = (...a: unknown[]) => console.log("[catalog]", ...a);

// ---------- 模型目录 ----------

export function maskKey(k: string): string {
  if (k.length <= 8) return "****";
  return k.slice(0, 3) + "****" + k.slice(-4);
}

export interface ModelItem {
  id: string;
  code: string;
  type: string;
  providerId: string;
  modelId: string;
  baseUrl: string;
  api: string;
  displayName: string;
  ctx: number | null;
  maxResponse: number | null;
  quoteMaxToken: number | null;
  maxTemperature: number | null;
  defaultSystemPrompt: string | null;
  defaultConfig: string | null;
  embeddingDimension: number | null;
  embeddingMaxToken: number | null;
  remark: string | null;
  sort: number;
  enabled: boolean;
  isDefault: boolean;
  apiKey: string; // 已掩码
}

export async function listModels(): Promise<ModelItem[]> {
  const rows = await prisma.ocModel.findMany({ orderBy: { createdAt: "asc" } });
  return rows.map((m) => ({
    id: m.id,
    code: m.code,
    type: m.type,
    providerId: m.providerId,
    modelId: m.modelId,
    baseUrl: m.baseUrl,
    api: m.api,
    displayName: m.displayName,
    ctx: m.ctx,
    maxResponse: m.maxResponse,
    quoteMaxToken: m.quoteMaxToken,
    maxTemperature: m.maxTemperature,
    defaultSystemPrompt: m.defaultSystemPrompt,
    defaultConfig: m.defaultConfig,
    embeddingDimension: m.embeddingDimension,
    embeddingMaxToken: m.embeddingMaxToken,
    remark: m.remark,
    sort: m.sort,
    enabled: m.enabled,
    isDefault: m.isDefault,
    apiKey: maskKey(m.apiKey),
  }));
}

const normalizeUrl = (u: string) => String(u || "").trim().replace(/\/+$/, "").toLowerCase();

/**
 * 由 baseUrl 自动派生服务商标识（用户不需要关心 provider）。
 * - 同一 baseUrl 复用已有 provider（保证同源模型落在同一个 models.providers 下）
 * - 首次出现时用 host 生成短名（api.deepseek.com → deepseek，IP → 14-23-62-178）
 * - 短名被不同 baseUrl 占用时追加 -2/-3 后缀
 */
async function providerIdForBaseUrl(baseUrl: string): Promise<string> {
  const norm = normalizeUrl(baseUrl);
  const rows = await prisma.ocModel.findMany({ select: { providerId: true, baseUrl: true } });
  const sameUrl = rows.find((r) => normalizeUrl(r.baseUrl) === norm);
  if (sameUrl) return sameUrl.providerId;

  const host = norm.replace(/^https?:\/\//, "").split("/")[0].split(":")[0];
  const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
  const bases = (isIp
    ? [host.replace(/\./g, "-")]
    : [host.replace(/^(api|www|openapi)\./i, "").split(".")[0], host.replace(/[^a-z0-9]+/gi, "-")]
  )
    .map((s) => s.toLowerCase().replace(/^-+|-+$/g, "").slice(0, 40))
    .filter(Boolean);

  for (const base of bases) {
    let cand = base;
    for (let n = 2; n < 50; n += 1) {
      const clash = rows.filter((r) => r.providerId === cand);
      if (!clash.length) return cand;
      if (clash.every((r) => normalizeUrl(r.baseUrl) === norm)) return cand;
      cand = `${base}-${n}`;
    }
  }
  throw new Error("无法从 Base URL 识别服务商，请手动填写服务商标识（字母/数字，如 szr）");
}

export const MODEL_TYPES = ["LLM", "EMBEDDING", "RERANK", "STT"] as const;

/**
 * 保存模型。对外只需 baseUrl + 模型名称（请求模型名）+ api key；
 * 服务商标识缺省时按 baseUrl 自动派生，主键统一为 `${providerId}/${modelId}`。
 * 兼容旧调用：只传 id（provider/modelId）且不传 modelId 时按第一个斜杠切分。
 * @returns 保存后的主键
 */
export async function saveModel(input: {
  id?: string;
  providerId?: string;
  modelId?: string;
  code?: string;
  type?: string;
  baseUrl?: string;
  apiKey?: string;
  api?: string;
  displayName?: string;
  ctx?: number | null;
  maxResponse?: number | null;
  quoteMaxToken?: number | null;
  maxTemperature?: number | null;
  defaultSystemPrompt?: string | null;
  defaultConfig?: string | null;
  embeddingDimension?: number | null;
  embeddingMaxToken?: number | null;
  remark?: string | null;
  sort?: number;
  enabled?: boolean;
  isDefault?: boolean;
}): Promise<string> {
  const rawId = String(input.id || "").trim();
  let providerId = String(input.providerId || "").trim();
  let modelId = String(input.modelId || "").trim();
  if (rawId && !modelId) {
    const slash = rawId.indexOf("/");
    if (slash < 1) throw new Error("模型 id 必须为 provider/modelId 格式，如 szr/Qwen3.8");
    if (!providerId) providerId = rawId.slice(0, slash);
    modelId = rawId.slice(slash + 1);
  }
  if (!modelId) throw new Error("缺少模型名称（请求模型名，如 deepseek-chat / qwen-max）");
  if (/[\s\\]/.test(modelId)) throw new Error("模型名称不能包含空格或反斜杠");

  const baseUrl = String(input.baseUrl || "").trim();
  if (!baseUrl) throw new Error("缺少 baseUrl");
  if (!/^https?:\/\//i.test(baseUrl)) throw new Error("baseUrl 必须以 http(s):// 开头");
  if (!providerId) providerId = await providerIdForBaseUrl(baseUrl);
  if (!/^[A-Za-z0-9._-]+$/.test(providerId)) throw new Error("服务商标识只能包含字母、数字、点、下划线和短横线");

  const full = `${providerId}/${modelId}`;
  let apiKey = String(input.apiKey || "");
  // 编辑时前端不回传密钥（留空）或回传掩码（含 ****）时，保留库里的原值
  if (!apiKey || apiKey.includes("****")) {
    const cur = await prisma.ocModel.findUnique({ where: { id: full } });
    if (cur) apiKey = cur.apiKey;
    else throw new Error("新增模型必须提供完整 api key");
  }
  if (!apiKey) throw new Error("缺少 api key");

  const type = String(input.type || "LLM").toUpperCase();
  if (!(MODEL_TYPES as readonly string[]).includes(type)) throw new Error(`模型类型只能是 ${MODEL_TYPES.join(" / ")}`);

  const code = String(input.code || "").trim() || modelId;
  if (code.length > 128) throw new Error("模型编码不能超过 128 个字符");
  const dup = await prisma.ocModel.findFirst({ where: { code, NOT: { id: full } }, select: { id: true } });
  if (dup) throw new Error(`模型编码「${code}」已被 ${dup.id} 使用，请换一个`);

  let defaultConfig = String(input.defaultConfig ?? "").trim();
  if (defaultConfig) {
    try {
      JSON.parse(defaultConfig);
    } catch {
      throw new Error("默认配置 JSON 格式不正确");
    }
  } else {
    defaultConfig = "";
  }

  const toIntOrNull = (v: number | null | undefined) => (v === null || v === undefined || Number.isNaN(Number(v)) ? null : Math.trunc(Number(v)));
  const toFloatOrNull = (v: number | null | undefined) => (v === null || v === undefined || Number.isNaN(Number(v)) ? null : Number(v));

  const data = {
    code,
    type,
    providerId,
    modelId,
    baseUrl,
    apiKey,
    api: String(input.api || "openai-completions"),
    displayName: String(input.displayName || modelId).trim(),
    ctx: toIntOrNull(input.ctx),
    maxResponse: toIntOrNull(input.maxResponse),
    quoteMaxToken: toIntOrNull(input.quoteMaxToken),
    maxTemperature: toFloatOrNull(input.maxTemperature),
    defaultSystemPrompt: String(input.defaultSystemPrompt ?? "").trim() || null,
    defaultConfig: defaultConfig || null,
    embeddingDimension: toIntOrNull(input.embeddingDimension),
    embeddingMaxToken: toIntOrNull(input.embeddingMaxToken),
    remark: String(input.remark ?? "").trim() || null,
    sort: Number(input.sort ?? 0) || 0,
    enabled: input.enabled !== false,
  };
  await prisma.ocModel.upsert({ where: { id: full }, update: data, create: { id: full, ...data } });
  if (input.isDefault === true) await setDefaultModel(full);
  else if (input.isDefault === false) await prisma.ocModel.updateMany({ where: { id: full, isDefault: true }, data: { isDefault: false } });
  log("模型已保存", full);
  return full;
}

/** 设默认主模型（全局唯一）；目标必须存在且启用 */
export async function setDefaultModel(id: string): Promise<void> {
  const full = String(id || "").trim();
  if (!full) throw new Error("缺少模型 id");
  const target = await prisma.ocModel.findUnique({ where: { id: full } });
  if (!target) throw new Error(`模型 ${full} 不存在`);
  if (!target.enabled) throw new Error(`模型 ${full} 未启用，不能设为默认`);
  if (target.type !== "LLM") throw new Error(`模型 ${full} 不是语言模型，不能设为默认主模型`);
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

/**
 * 启用的模型目录 → models.providers（按 provider 分组）；目录为空返回 null。
 *
 * 2026-11-30 密钥安全改造：apiKey 不再写明文，而是 OpenClaw 原生 SecretRef 的 env
 * 模板形式 "${OC_MODEL_<PROVIDER>}"（2026.11.5 实测：parseSecretRef →
 * parseEnvTemplateSecretRef 支持）；真实密钥仅在创建容器时经 docker run -e 注入
 * （providerEnvArgs）。models.providers 属模板管控路径，引用形式随模板下发无副作用。
 */
export async function buildProvidersFromCatalog(): Promise<{
  mode: string;
  providers: Record<string, unknown>;
} | null> {
  const models = await prisma.ocModel.findMany({ where: { enabled: true, type: "LLM" }, orderBy: { createdAt: "asc" } });
  if (!models.length) return null;
  const providers: Record<string, Record<string, unknown>> = {};
  for (const m of models) {
    let p = providers[m.providerId] as Record<string, unknown> | undefined;
    if (!p) {
      p = { baseUrl: m.baseUrl, apiKey: providerEnvRef(m.providerId), api: m.api, timeoutSeconds: 300, models: [] };
      providers[m.providerId] = p;
    }
    const list = p.models as Array<Record<string, unknown>>;
    list.push({
      id: m.modelId,
      name: m.displayName,
      input: ["text"],
      contextWindow: m.ctx || 131072,
      maxTokens: m.maxResponse || 32768,
      reasoning: true,
    });
  }
  return { mode: "merge", providers };
}

/**
 * 默认主模型：is_default 标记优先，无标记取第一个启用模型。
 * 目录为空返回 null —— 不读 .env 兜底（2026-12-02：目录是模型唯一来源，
 * 兜底模型会让 control-ui 显示一个实际不可用的模型，误导用户）。
 */
export async function defaultPrimaryModelFromCatalog(): Promise<string | null> {
  const first =
    (await prisma.ocModel.findFirst({ where: { enabled: true, isDefault: true, type: "LLM" } })) ||
    (await prisma.ocModel.findFirst({ where: { enabled: true, type: "LLM" }, orderBy: { createdAt: "asc" } }));
  return first ? first.id : null;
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

// ---------- 模型密钥环境变量（2026-11-30） ----------

/** providerId → 容器环境变量名：OC_MODEL_<PROVIDER>，非字母数字一律转 _ */
export function providerEnvVarName(providerId: string): string {
  return `OC_MODEL_${providerId.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
}

/** 配置文件里 apiKey 的写法："${OC_MODEL_<PROVIDER>}"（OpenClaw env 模板 SecretRef） */
export function providerEnvRef(providerId: string): string {
  return `\${${providerEnvVarName(providerId)}}`;
}

/**
 * 启用模型涉及的 provider → 容器需注入的环境变量 [名称, 值]（同 provider 取目录首条）。
 * 目录为空返回空列表 —— 不回退 .env 单模型（2026-12-02：目录是模型唯一来源）。
 * 注意：值即明文密钥，只能用于 docker run -e，绝不能写配置/日志。
 */
export async function providerEnvList(): Promise<Array<[string, string]>> {
  const rows = await prisma.ocModel.findMany({
    where: { enabled: true, type: "LLM" },
    orderBy: { createdAt: "asc" },
    select: { providerId: true, apiKey: true },
  });
  const map = new Map<string, string>();
  for (const r of rows) if (!map.has(r.providerId)) map.set(r.providerId, r.apiKey);
  const list: Array<[string, string]> = [];
  const seen = new Map<string, string>();
  for (const [providerId, apiKey] of map) {
    const name = providerEnvVarName(providerId);
    const dup = seen.get(name);
    if (dup) throw new Error(`provider「${dup}」与「${providerId}」的环境变量名冲突：${name}`);
    seen.set(name, providerId);
    list.push([name, apiKey]);
  }
  return list;
}

/** docker run 参数：-e NAME=VALUE ...（创建/重建租户容器时注入模型密钥） */
export async function providerEnvArgs(): Promise<string[]> {
  return (await providerEnvList()).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
}

/** 容器当前 env 是否已含全部模型密钥变量（决定 restart 即可，还是必须重建注入） */
export async function containerHasProviderEnv(name: string): Promise<boolean> {
  const need = (await providerEnvList()).map(([k]) => k);
  if (!need.length) return true;
  const { code, stdout } = await run(
    "docker",
    ["inspect", "-f", "{{range .Config.Env}}{{println .}}{{end}}", name],
    30_000,
  );
  if (code !== 0) return false;
  const have = new Set(stdout.split("\n").map((l) => l.split("=")[0]));
  return need.every((k) => have.has(k));
}

/**
 * 租户容器需注入的全部环境变量：模型密钥（OC_MODEL_*）+ 凭据库（oc_secret 启用项）。
 * 两者同名不同值视为配置冲突直接报错（同名同值去重）。
 * 值即明文，只用于 docker run -e，禁止写配置/日志。
 */
export async function tenantEnvList(): Promise<Array<[string, string]>> {
  const { secretEnvList } = await import("./secrets");
  const all = [...(await providerEnvList()), ...(await secretEnvList())];
  const map = new Map<string, string>();
  for (const [k, v] of all) {
    const prev = map.get(k);
    if (prev !== undefined && prev !== v) {
      throw new Error(`环境变量 ${k} 在模型目录与凭据库中取值冲突，请改名后再下发`);
    }
    map.set(k, v);
  }
  return [...map.entries()];
}

/** docker run 参数：-e NAME=VALUE ...（创建/重建租户容器时注入模型密钥 + 凭据库） */
export async function tenantEnvArgs(): Promise<string[]> {
  return (await tenantEnvList()).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
}

/** 容器 env 与期望注入值的对比结果（只含变量名，不含值） */
export interface TenantEnvDiff {
  /** 应注入但容器里缺失的变量 */
  missing: string[];
  /** 容器里已有、但值与凭据库/模型目录期望不一致的变量（改值后旧容器仍用旧值） */
  stale: string[];
}

/**
 * 容器 env 与 tenantEnvList 期望值逐项对比（名 + 值，2026-12-11）。
 * docker restart 改不了 env：缺变量或值不一致都必须重建注入。
 * 容器不存在 / inspect 失败时视为全部缺失（与旧 containerHasTenantEnv=false 语义一致）。
 */
export async function tenantEnvDiff(name: string): Promise<TenantEnvDiff> {
  const need = await tenantEnvList();
  if (!need.length) return { missing: [], stale: [] };
  const { code, stdout } = await run(
    "docker",
    ["inspect", "-f", "{{range .Config.Env}}{{println .}}{{end}}", name],
    30_000,
  );
  if (code !== 0) return { missing: need.map(([k]) => k), stale: [] };
  const have = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) have.set(line.slice(0, i), line.slice(i + 1));
  }
  const missing: string[] = [];
  const stale: string[] = [];
  for (const [k, v] of need) {
    if (!have.has(k)) missing.push(k);
    else if (have.get(k) !== v) stale.push(k);
  }
  return { missing, stale };
}

/** 容器 env 是否与期望完全一致（名 + 值）：决定 restart 即可，还是必须重建注入 */
export async function containerHasTenantEnv(name: string): Promise<boolean> {
  const d = await tenantEnvDiff(name);
  return d.missing.length === 0 && d.stale.length === 0;
}

/**
 * models.providers.<id>.apiKey 是否已是密钥引用（"${OC_MODEL_...}" 模板 / SecretRef 对象）。
 * 用于拦截明文密钥再次写进配置/模板。
 */
export function isModelKeyRef(v: unknown): boolean {
  if (typeof v === "string") return /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(v.trim()) || v.startsWith("secretref-env:");
  if (v != null && typeof v === "object" && !Array.isArray(v)) {
    const src = (v as Record<string, unknown>).source;
    return src === "env" || src === "exec" || src === "file" || src === "store";
  }
  return v == null || v === ""; // 无 apiKey（本地 provider 等）视为合法
}

/** 校验 openclaw 配置树（整树或管控字段集）的 providers 段不含明文密钥；返回错误文案，null = 通过 */
export function checkNoPlaintextModelKey(openclaw: unknown): string | null {
  const root = openclaw as Record<string, unknown> | null;
  const models = root?.models as Record<string, unknown> | undefined;
  const providers = models?.providers as Record<string, unknown> | undefined;
  if (!providers || typeof providers !== "object") return null;
  for (const [id, p] of Object.entries(providers)) {
    if (p == null || typeof p !== "object") continue;
    const apiKey = (p as Record<string, unknown>).apiKey;
    if (!isModelKeyRef(apiKey)) {
      return `models.providers.${id}.apiKey 不能是明文密钥，请填环境变量引用 "${providerEnvRef(id)}"（密钥在「模型配置」页维护，创建容器时自动注入）`;
    }
  }
  return null;
}

/**
 * 把模型目录写进一份 openclaw 配置树（原地修改）：models 段 +
 * agents.defaults.model.primary；目录为空（providers=null）时两段都删
 * （2026-12-02 空目录语义）。模板镜像与租户下发共用，保证两处写出口径一致
 * （2026-12-08：此前模板存旧快照、目录另走下发，对账永久漂移 + 同步会回滚模型）。
 */
export async function applyCatalogModelsToTree(
  oc: Record<string, unknown>,
  providers: { mode: string; providers: Record<string, unknown> } | null,
  primary: string | null,
): Promise<void> {
  const agents = (oc.agents && typeof oc.agents === "object" ? oc.agents : {}) as Record<string, any>;
  const defaults = (agents.defaults && typeof agents.defaults === "object" ? agents.defaults : {}) as Record<string, any>;
  if (providers) {
    oc.models = providers;
    if (primary) defaults.model = { primary };
    else delete defaults.model;
  } else {
    delete oc.models;
    delete defaults.model;
  }
  agents.defaults = defaults;
  oc.agents = agents;
}

/**
 * 把当前模型目录镜像进全部模板（agent_template 表），同步刷新 filesHash。
 * 模板的 models.providers / 主模型属管控路径，是「配置同步/对账」的比对基准，
 * 但模型实际在「模型配置」页（oc_model）维护——不同步镜像的话，模板快照一旦
 * 陈旧：① 对账永远漂移；② 「同步」会把旧模型打回租户。目录为空不触碰模板
 * （与下发报错口径一致）。
 */
export async function mirrorCatalogIntoTemplates(): Promise<number> {
  const providers = await buildProvidersFromCatalog();
  if (!providers) return 0;
  const primary = await defaultPrimaryModelFromCatalog();
  const rows = await prisma.agentTemplate.findMany();
  for (const row of rows) {
    const files = (typeof row.files === "string" ? JSON.parse(row.files) : structuredClone(row.files)) as Record<string, unknown>;
    const oc = (files.openclaw && typeof files.openclaw === "object" ? files.openclaw : {}) as Record<string, unknown>;
    await applyCatalogModelsToTree(oc, providers, primary);
    files.openclaw = oc;
    await prisma.agentTemplate.update({
      where: { id: row.id },
      data: { files: files as object, filesHash: templateHash(files) },
    });
  }
  log(`模型目录已镜像进 ${rows.length} 个模板`);
  return rows.length;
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
  // 模型段由平台目录托管（2026-12-02）：models 段与默认主模型一律以目录为准重写，
  // 与模板镜像（mirrorCatalogIntoTemplates）共用同一写出口径（2026-12-08）。
  const primary = await defaultPrimaryModelFromCatalog();
  await applyCatalogModelsToTree(cur, providers, primary);
  // agent 级覆盖/别名表/modelPolicy 清残留：否则旧主模型仍可能从 entries/main
  // 的残留引用里被调用/展示（2026-12-02 原注释）。
  const agents = (cur.agents && typeof cur.agents === "object" ? cur.agents : {}) as Record<string, any>;
  const defaults = (agents.defaults && typeof agents.defaults === "object" ? agents.defaults : {}) as Record<string, any>;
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
    const name = resolveContainerName(tenant);
    const state = await run("docker", ["inspect", "-f", "{{.State.Running}}", name]);
    if (state.code === 0) {
      // apiKey 是 env 引用：docker restart 补不了环境变量，容器缺变量时必须重建注入
      if (!(await containerHasTenantEnv(name))) {
        await rebuildTenantImage(tenantId, await activeImage());
        return "applied+recreated（已注入模型/凭据环境变量）";
      }
      await run("docker", ["restart", name], 90_000);
      await waitForGatewayResilient(name, resolveContainerIp(tenant), 18789, 180_000);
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
  // 先镜像模板（2026-12-08）：模板模型段是同步/对账的基准，不下发就同步会回滚模型
  await mirrorCatalogIntoTemplates();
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
  // 镜像缺失时 docker run 会卡在 pull 上直到 180s 超时，先快速失败
  const imgProbe = await run("docker", ["image", "inspect", "--format", "{{.Id}}", image], 15_000);
  if (imgProbe.code !== 0) throw new Error(`镜像 ${image} 不存在：请先 docker pull ${image}（离线环境导入镜像包）后重试`);
  const name = resolveContainerName(tenant);
  const stateDir = await resolveStateDir(tenantId, stateRootDir());
  // 自研技能源目录（只读挂载；与 createContainer 保持一致，2026-12-04）
  const localSkillsDir = env("LOCAL_SKILLS_DIR", path.join(stateRootDir(), "local-skills"));
  await fs.mkdir(localSkillsDir, { recursive: true });
  // 重建也是同样的坑：宿主运行用户 998 ≠ 容器内 node 1000，不授权则容器启动失败
  await fs.mkdir(stateDir, { recursive: true });
  await ensureContainerStateWritable(stateDir);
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
      "-v", `${localSkillsDir}:/opt/local-skills:ro`,
      // 模型密钥 + 凭据库只经 env 注入，不落配置文件（2026-12-01）
      ...(await tenantEnvArgs()),
      image,
    ],
    180_000, // 首次可能拉镜像，放宽超时
  );
  if (code !== 0) throw new Error(`docker run failed: ${stderr.slice(-400)}`);

  // 技能依赖路径文件在容器可写层，重建即丢 → 每次创建容器后重新写入
  // （与 createContainer 一致，放在探活之前；失败不影响镜像升级）
  await ensureTenantDependencies(name);

  await recoverGatewayLock(name);
  await waitForGatewayResilient(name, resolveContainerIp(tenant), 18789, 180_000);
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
