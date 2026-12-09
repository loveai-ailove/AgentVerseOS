/**
 * P1 统一配置管理（2026-11-26）
 *
 * 数据面：
 * - 人设文件：宿主 <stateDir>/workspace/*.md（SOUL/IDENTITY/USER/AGENTS），直接读写，无需重启
 * - openclaw.json：agents.entries.main（identity/model/tools）、tools.web（联网搜索/抓取）、
 *   plugins.entries、skills.entries、mcp.servers —— 走 loadTenantConfig/saveTenantConfig
 *   （留 .pre-edit 备份；if-running 重启不唤醒休眠容器）
 * - 插件/技能清单：容器内 openclaw CLI（`plugins list --json` / `skills --json`），
 *   需要容器处于运行态
 *
 * 批量操作：串行逐租户执行，成功/失败分别汇总返回。
 */
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { prisma } from "@/lib/prisma";
import {
  run,
  runWithInput,
  errMsg,
  containerState,
  resolveContainerName,
  resolveContainerIp,
  resolveStateDir,
  stateRootDir,
  type TenantNetRef,
} from "./docker";
import {
  containerStats,
  hostResources,
  loadTenantConfig,
  saveTenantConfig,
  type ConfigRestartMode,
} from "./ops";
import { getToolPolicy } from "./tool-catalog";
import { normalizeAvatarValue } from "./avatar";

const log = (...a: unknown[]) => console.log("[agent-config]", ...a);

async function requireTenant(tenantId: string) {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) throw new Error(`租户 ${tenantId} 不存在`);
  return tenant;
}

// ---------- 人设文件（workspace md） ----------

export const PERSONA_FILES = [
  { file: "SOUL.md", label: "人设 SOUL", hint: "人格与语气，每次会话注入" },
  { file: "IDENTITY.md", label: "身份 IDENTITY", hint: "名字 / 表情 / 形象" },
  { file: "USER.md", label: "用户偏好 USER", hint: "对该用户长期有效的偏好指令" },
  { file: "AGENTS.md", label: "工作区约定 AGENTS", hint: "工作区行为规范" },
] as const;

async function workspaceDir(tenantId: string): Promise<string> {
  await requireTenant(tenantId);
  const stateDir = await resolveStateDir(tenantId, stateRootDir());
  return path.join(stateDir, "workspace");
}

export async function getPersona(
  tenantId: string,
): Promise<Array<{ file: string; label: string; hint: string; content: string | null }>> {
  const ws = await workspaceDir(tenantId);
  const out: Array<{ file: string; label: string; hint: string; content: string | null }> = [];
  for (const { file, label, hint } of PERSONA_FILES) {
    let content: string | null = null;
    try {
      content = await fsp.readFile(path.join(ws, file), "utf8");
    } catch {
      /* 文件不存在 */
    }
    out.push({ file, label, hint, content });
  }
  return out;
}

/** files: 只写传入的文件（key = 文件名）；不传 = 不动 */
export async function savePersona(
  tenantId: string,
  files: Record<string, string>,
): Promise<string> {
  const ws = await workspaceDir(tenantId);
  const allowed = new Set<string>(PERSONA_FILES.map((f) => f.file));
  await fsp.mkdir(ws, { recursive: true });
  let n = 0;
  for (const [name, content] of Object.entries(files)) {
    if (!allowed.has(name)) continue;
    const f = path.join(ws, name);
    try {
      await fsp.copyFile(f, `${f}.pre-edit-${Date.now()}`);
    } catch {
      /* 首次写入无备份 */
    }
    await fsp.writeFile(f, String(content ?? ""), "utf8");
    await run("chown", ["1000:1000", f], 10_000).catch(() => undefined);
    n += 1;
  }
  if (!n) throw new Error("没有可保存的文件");
  log(`租户 ${tenantId} 人设文件已保存 ${n} 个（新会话生效，无需重启）`);
  return "saved";
}

// ---------- 智能体配置：身份 / 模型 / 工具 / 联网 ----------

export interface AgentIdentityInput {
  name?: string;
  emoji?: string;
  theme?: string;
  avatar?: string;
}

export interface AgentSettings {
  identity: { name: string; emoji: string; theme: string; avatar: string };
  primaryModel: string; // 空 = 跟随平台默认
  webSearchEnabled: boolean | null; // null = 未显式设置（运行时默认开）
  webFetchEnabled: boolean | null;
  /** 媒体大小上限 MB（agents.defaults.mediaMaxMb）；null = 未设置，沿用 gateway 默认 */
  mediaMaxMb: number | null;
  toolPolicy: {
    profile: string | null; // minimal/coding/messaging/full | null(=custom 或未设)
    alsoAllow: string[];
    deny: string[];
    allow: string[]; // custom 白名单
  };
}

export type AgentSettingsInput = {
  identity?: AgentIdentityInput;
  primaryModel?: string;
  webSearchEnabled?: boolean | null;
  webFetchEnabled?: boolean | null;
  /** 媒体大小上限 MB（写 agents.defaults.mediaMaxMb）；null = 删除该字段，回落 gateway 默认 */
  mediaMaxMb?: number | null;
  /** 工具策略（照搬 OpenClaw profile 语义）；不传 = 不动 */
  toolPolicy?: {
    profile?: string | null;
    alsoAllow?: string[];
    deny?: string[];
    allow?: string[];
  };
};

export async function getAgentSettings(tenantId: string): Promise<AgentSettings> {
  const { config } = await loadTenantConfig(tenantId);
  const main = config?.agents?.entries?.main ?? {};
  const web = config?.tools?.web ?? {};
  return {
    identity: {
      name: main.identity?.name ?? "",
      emoji: main.identity?.emoji ?? "",
      theme: main.identity?.theme ?? "",
      avatar: main.identity?.avatar ?? "",
    },
    primaryModel: main.model?.primary ?? "",
    webSearchEnabled: typeof web.search?.enabled === "boolean" ? web.search.enabled : null,
    webFetchEnabled: typeof web.fetch?.enabled === "boolean" ? web.fetch.enabled : null,
    mediaMaxMb:
      typeof config?.agents?.defaults?.mediaMaxMb === "number" &&
      Number.isFinite(config.agents.defaults.mediaMaxMb)
        ? (config.agents.defaults.mediaMaxMb as number)
        : null,
    toolPolicy: getToolPolicy(config),
  };
}

/** 只写传入的字段；webSearchEnabled=null 表示移除显式设置（回运行时默认） */
export async function saveAgentSettings(
  tenantId: string,
  input: AgentSettingsInput,
  restart: ConfigRestartMode,
): Promise<string> {
  const { config } = await loadTenantConfig(tenantId);
  const agents = (config.agents ??= {});
  const entries = (agents.entries ??= {});
  const main = (entries.main ??= {});
  const tools = (config.tools ??= {});
  const web = (tools.web ??= {});

  if (input.identity) {
    const id = { ...(main.identity ?? {}) };
    for (const k of ["name", "emoji", "theme", "avatar"] as const) {
      let v = input.identity[k];
      if (v === undefined) continue;
      // 头像必须归一成 data URI：员工端 control-ui 只渲染 data:image/* 与站内 "/" 路径，
      // http(s) 绝对 URL 会被丢弃并回落默认表情脸（即「配置改了图标却没变」）。
      if (k === "avatar" && typeof v === "string") v = normalizeAvatarValue(v);
      if (v) id[k] = v;
      else delete id[k];
    }
    main.identity = id;
  }

  if (input.primaryModel !== undefined) {
    if (input.primaryModel) {
      (main.model ??= {}).primary = input.primaryModel;
    } else {
      if (main.model) delete main.model.primary;
      if (main.model && Object.keys(main.model).length === 0) delete main.model;
    }
  }

  if (input.webSearchEnabled !== undefined) {
    if (input.webSearchEnabled === null) {
      if (web.search) delete web.search.enabled;
      if (web.search && Object.keys(web.search).length === 0) delete web.search;
    } else {
      (web.search ??= {}).enabled = input.webSearchEnabled;
    }
  }
  if (input.webFetchEnabled !== undefined) {
    if (input.webFetchEnabled === null) {
      if (web.fetch) delete web.fetch.enabled;
      if (web.fetch && Object.keys(web.fetch).length === 0) delete web.fetch;
    } else {
      (web.fetch ??= {}).enabled = input.webFetchEnabled;
    }
  }
  if (Object.keys(web).length === 0) delete tools.web;

  // 媒体大小上限（agents.defaults.mediaMaxMb）：同时约束员工上传附件准入与智能体回传暂存；
  // null = 删除该字段，回落 gateway 默认（上传约 20MB、回传约 5MB）
  if (input.mediaMaxMb !== undefined) {
    if (input.mediaMaxMb === null) {
      if (agents.defaults) delete agents.defaults.mediaMaxMb;
      if (agents.defaults && Object.keys(agents.defaults).length === 0) delete agents.defaults;
    } else {
      ((agents.defaults ??= {}) as Record<string, unknown>).mediaMaxMb = input.mediaMaxMb;
    }
    if (Object.keys(agents).length === 0) delete config.agents;
  }

  if (input.toolPolicy) {
    const p = input.toolPolicy;
    const clean = (a?: string[]) => [...new Set((a || []).map((s) => String(s).trim()).filter(Boolean))];
    const known = new Set(["minimal", "coding", "messaging", "full"]);
    if (p.profile !== undefined) {
      if (p.profile && !known.has(p.profile)) throw new Error(`未知工具预设 ${p.profile}`);
      if (p.profile) {
        tools.profile = p.profile;
        delete tools.allow; // 预设模式：custom 白名单失效
      } else if (p.allow && p.allow.length) {
        delete tools.profile;
        tools.allow = clean(p.allow); // custom 白名单
      } else {
        delete tools.profile;
        delete tools.allow; // 完全默认（不限制）
      }
    } else if (p.allow) {
      if (p.allow.length) tools.allow = clean(p.allow);
      else delete tools.allow;
    }
    if (p.alsoAllow !== undefined) {
      const a = clean(p.alsoAllow);
      if (a.length) tools.alsoAllow = a;
      else delete tools.alsoAllow;
    }
    if (p.deny !== undefined) {
      const d = clean(p.deny);
      if (d.length) tools.deny = d;
      else delete tools.deny;
    }
  }

  return saveTenantConfig(tenantId, config, restart);
}

// ---------- 插件 ----------

export interface PluginRow {
  id: string;
  name: string;
  version: string;
  description: string;
  source: string;
  trust: string;
  enabled: boolean;
  hasConfig: boolean; // 有额外配置段（plugins.entries.<id>.config）
}

/**
 * 容器启动后的数据库维护窗口（sqlite-maintenance 持锁）内，
 * 容器内 openclaw CLI 会被挡下：退避自动重试，仍失败则给人话报错。
 */
function isSqliteMaintenanceError(stderr: string): boolean {
  return /sqlite-maintenance|undergoing offline maintenance/i.test(stderr);
}

async function runContainerCli(
  name: string,
  cliArgs: string[],
  timeoutMs: number,
  friendlyFail: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  let r = await run("docker", ["exec", "--user", "node", name, ...cliArgs], timeoutMs);
  let attempts = 0;
  while (r.code !== 0 && isSqliteMaintenanceError(r.stderr) && attempts < 2) {
    await new Promise((res) => setTimeout(res, 3000 * (attempts + 1)));
    r = await run("docker", ["exec", "--user", "node", name, ...cliArgs], timeoutMs);
    attempts++;
  }
  if (r.code !== 0 && isSqliteMaintenanceError(r.stderr)) {
    throw new Error(
      `${friendlyFail}：租户容器数据库正在维护（通常发生在容器刚启动后的几秒内），请稍后再点一次重试`,
    );
  }
  return r;
}

export async function listPlugins(
  tenantId: string,
): Promise<{ container: string; running: boolean; plugins: PluginRow[] }> {
  const tenant = await requireTenant(tenantId);
  const name = resolveContainerName(tenant);
  if ((await containerState(name)) !== "running") {
    throw new Error("CONTAINER_NOT_RUNNING");
  }
  const { code, stdout, stderr } = await runContainerCli(
    name,
    ["openclaw", "plugins", "list", "--json"],
    60_000,
    "获取插件清单失败",
  );
  if (code !== 0) throw new Error(`获取插件清单失败: ${stderr.slice(-300)}`);
  const d = JSON.parse(stdout || "{}");
  const plugins: PluginRow[] = (d.plugins || []).map((p: any) => ({
    id: String(p.id),
    name: String(p.name ?? p.id),
    version: String(p.version ?? ""),
    description: String(p.description ?? ""),
    source: String(p.source ?? ""),
    // CLI 的 trust 是对象 {reason, origin, ...}，直接 String() 会变 "[object Object]"；
    // 来源展示用 origin 字符串（bundled/config/global/clawhub…）
    trust: String(p.origin ?? (p.trust && typeof p.trust === "object" ? p.trust.reason : p.trust) ?? ""),
    enabled: !!p.enabled,
    hasConfig: p.configSchema === true || (p.config && typeof p.config === "object" && Object.keys(p.config).length > 0),
  }));
  // 已启用的排前面，同组内按名称排序
  plugins.sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name));
  return { container: name, running: true, plugins };
}

export async function setPluginEnabled(
  tenantId: string,
  pluginId: string,
  enabled: boolean,
  restart: ConfigRestartMode,
): Promise<string> {
  const { config } = await loadTenantConfig(tenantId);
  const plugins = (config.plugins ??= {});
  const entries = (plugins.entries ??= {});
  (entries[pluginId] ??= {}).enabled = enabled;
  const status = await saveTenantConfig(tenantId, config, restart);
  log(`租户 ${tenantId} 插件 ${pluginId} → ${enabled ? "启用" : "禁用"}`);
  return status;
}

// ---------- 插件/技能额外配置（2026-11-26） ----------

/** 读插件当前额外配置（plugins.entries.<id>.config；无则 {}） */
export async function getPluginConfig(tenantId: string, pluginId: string): Promise<Record<string, unknown>> {
  const { config } = await loadTenantConfig(tenantId);
  const entry = config?.plugins?.entries?.[pluginId];
  return entry?.config && typeof entry.config === "object" ? (entry.config as Record<string, unknown>) : {};
}

/** 保存插件额外配置（整体替换 config 段；传 null/{} 删除）。如搜索类插件的 apiKey。 */
export async function savePluginConfig(
  tenantId: string,
  pluginId: string,
  config: Record<string, unknown> | null,
  restart: ConfigRestartMode,
): Promise<string> {
  const { config: cfg } = await loadTenantConfig(tenantId);
  const plugins = (cfg.plugins ??= {});
  const entries = (plugins.entries ??= {});
  const entry = (entries[pluginId] ??= {});
  if (config && Object.keys(config).length) entry.config = config;
  else delete entry.config;
  if (Object.keys(entry).length === 0) delete entries[pluginId];
  const status = await saveTenantConfig(tenantId, cfg, restart);
  log(`租户 ${tenantId} 插件 ${pluginId} 配置已保存`);
  return status;
}

/** 读技能当前条目（skills.entries.<name>；无则空对象） */
export async function getSkillConfig(tenantId: string, skillName: string): Promise<Record<string, unknown>> {
  const { config } = await loadTenantConfig(tenantId);
  const entry = config?.skills?.entries?.[skillName];
  return entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
}

/** 保存技能条目（整体替换 skills.entries.<name>；保留 enabled 字段在入参里） */
export async function saveSkillConfig(
  tenantId: string,
  skillName: string,
  entry: Record<string, unknown> | null,
  restart: ConfigRestartMode,
): Promise<string> {
  const { config: cfg } = await loadTenantConfig(tenantId);
  const skills = (cfg.skills ??= {});
  const entries = (skills.entries ??= {});
  if (entry && Object.keys(entry).length) entries[skillName] = entry;
  else delete entries[skillName];
  if (Object.keys(entries).length === 0) delete skills.entries;
  if (Object.keys(skills).length === 0) delete cfg.skills;
  const status = await saveTenantConfig(tenantId, cfg, restart);
  log(`租户 ${tenantId} 技能 ${skillName} 配置已保存`);
  return status;
}

/** 插件可配置字段提示（OpenClaw `plugins info` 的 configUiHints；sensitive = 密钥类字段） */
export interface PluginFieldHint {
  label?: string;
  help?: string;
  sensitive?: boolean;
  placeholder?: string;
  advanced?: boolean;
}
export interface PluginMeta {
  id: string;
  name: string;
  description: string;
  hints: Record<string, PluginFieldHint>;
  schema: unknown;
}

/**
 * 读插件元信息（容器内 `openclaw plugins info <id> --json`）。
 * 用于「密钥字段自动识别」：configUiHints 里 sensitive 为 true 的字段即需凭据库绑定，
 * help 里常写明 fallback 的 env 变量名（如 GEMINI_API_KEY）。
 */
export async function getPluginMeta(tenantId: string, pluginId: string): Promise<PluginMeta> {
  const tenant = await requireTenant(tenantId);
  const name = resolveContainerName(tenant);
  if ((await containerState(name)) !== "running") {
    throw new Error("CONTAINER_NOT_RUNNING");
  }
  const { code, stdout, stderr } = await run(
    "docker",
    ["exec", "--user", "node", name, "openclaw", "plugins", "info", pluginId, "--json"],
    60_000,
  );
  if (code !== 0) throw new Error(`获取插件信息失败: ${stderr.slice(-300)}`);
  const p = (JSON.parse(stdout || "{}").plugin ?? {}) as Record<string, any>;
  const hints = (p.configUiHints && typeof p.configUiHints === "object" ? p.configUiHints : {}) as Record<string, PluginFieldHint>;
  return {
    id: String(p.id ?? pluginId),
    name: String(p.name ?? pluginId),
    description: String(p.description ?? ""),
    hints,
    schema: p.configJsonSchema ?? null,
  };
}

// ---------- 插件密钥需求（列表标记，2026-12-01） ----------

/** 插件声明的密钥字段（configUiHints.sensitive）与推荐的凭据名 */
export interface PluginSecretField {
  path: string;
  label?: string;
  help?: string;
  /** 推荐的容器环境变量名（优先 help 里 fallback 声明的名字） */
  env: string;
}

/** `plugins info --all` 要 4-5 秒，列表页命中缓存即可，安装/卸载后靠 TTL 自然过期 */
const pluginSecretCache = new Map<string, { at: number; data: Record<string, PluginSecretField[]> }>();
const PLUGIN_SECRET_TTL = 5 * 60_000;

/** 与前端 guessEnvName 同规则：help 里 fallback 的变量名优先，否则 OC_PLUGIN_<ID>_<FIELD> */
function guessEnvFromHelp(pluginId: string, fieldPath: string, help?: string): string {
  const afterFallback = (help || "").split(/fallback:/i)[1] || "";
  const m =
    /([A-Z][A-Z0-9_]{2,})/.exec(afterFallback) ||
    /([A-Z][A-Z0-9_]{3,}(?:_API_KEY|_KEY|_TOKEN))/.exec(help || "");
  if (m) return m[1];
  const last = fieldPath.split(".").pop() || "API_KEY";
  return `OC_PLUGIN_${pluginId.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_${last
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .toUpperCase()}`;
}

/**
 * 一次拉取全部插件的密钥需求（`plugins info --all --json`），带 5 分钟进程缓存。
 * 只保留 sensitive 字段的 path/label/help/env，不进数据库、不涉敏感值。
 */
export async function listPluginSecretNeeds(
  tenantId: string,
  opts?: { force?: boolean },
): Promise<Record<string, PluginSecretField[]>> {
  const tenant = await requireTenant(tenantId);
  const name = resolveContainerName(tenant);
  const hit = pluginSecretCache.get(name);
  if (!opts?.force && hit && Date.now() - hit.at < PLUGIN_SECRET_TTL) return hit.data;
  if ((await containerState(name)) !== "running") return {};
  const { code, stdout } = await run(
    "docker",
    ["exec", "--user", "node", name, "openclaw", "plugins", "info", "--all", "--json"],
    120_000,
  );
  if (code !== 0) return hit?.data ?? {};
  let arr: any[] = [];
  try {
    const parsed = JSON.parse(stdout || "[]");
    arr = Array.isArray(parsed) ? parsed : [];
  } catch {
    return hit?.data ?? {};
  }
  const data: Record<string, PluginSecretField[]> = {};
  for (const it of arr) {
    const p = it?.plugin ?? {};
    const id = String(p.id ?? "");
    if (!id) continue;
    const hints = (p.configUiHints && typeof p.configUiHints === "object" ? p.configUiHints : {}) as Record<string, PluginFieldHint>;
    const fields: PluginSecretField[] = [];
    for (const [path, h] of Object.entries(hints)) {
      if (!h?.sensitive) continue;
      fields.push({ path, label: h.label, help: h.help, env: guessEnvFromHelp(id, path, h.help) });
    }
    if (fields.length) data[id] = fields;
  }
  pluginSecretCache.set(name, { at: Date.now(), data });
  return data;
}

// ---------- 技能声明（SKILL.md frontmatter，2026-12-01） ----------

/** 技能声明全集（SKILL.md 的 metadata.openclaw.requires 等） */
export interface SkillRequires {
  env: string[];
  bins: string[];
  anyBins: string[];
  config: string[];
  os: string[];
}
export interface SkillDeclaration {
  name: string;
  /** 容器内 SKILL.md 绝对路径（声明来源） */
  filePath?: string;
  baseDir?: string;
  /** 依赖全集；CLI 的 missing 只是「当前缺的」，这里是「声明的」 */
  requires?: SkillRequires;
  primaryEnv?: string;
  homepage?: string;
  /** frontmatter 原文（截断 40 行，供界面展示「声明来源」） */
  frontmatter?: string;
}

/**
 * 批量解析容器内所有技能的 SKILL.md 声明（一条命令扫完，不逐个 exec）。
 * 技能包声明格式：frontmatter 的 metadata.openclaw.requires.{env,bins,anyBins,config,os}
 * 与 primaryEnv。CLI skills --json 只给出 missing（缺的），这个补齐「声明的全集」。
 */
const SKILL_DECL_SCRIPT = `
const fs = require("fs"), path = require("path");
const roots = ["/app/skills", "/home/node/.openclaw/skills", "/home/node/.openclaw/workspace/skills"];
const out = {};
const NL = String.fromCharCode(10);
function unquote(s) {
  s = String(s || "").trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return s.slice(1, -1);
  return s;
}
function arrOf(seg, key) {
  const marker = '"' + key + '"';
  const i = seg.indexOf(marker);
  if (i < 0) return [];
  const lb = seg.indexOf("[", i);
  const rb = lb < 0 ? -1 : seg.indexOf("]", lb);
  if (lb < 0 || rb < 0) return [];
  return seg.slice(lb + 1, rb).split(",").map(unquote).filter(Boolean);
}
function requiresOf(fm) {
  const i = fm.indexOf('"requires"');
  if (i < 0) return null;
  const start = fm.indexOf("{", i);
  if (start < 0) return null;
  let depth = 0, end = -1;
  for (let k = start; k < fm.length; k++) {
    const ch = fm[k];
    if (ch === "{") depth++;
    else if (ch === "}") { depth--; if (depth === 0) { end = k; break; } }
  }
  if (end < 0) return null;
  const seg = fm.slice(start, end + 1);
  return {
    env: arrOf(seg, "env"),
    bins: arrOf(seg, "bins"),
    anyBins: arrOf(seg, "anyBins"),
    config: arrOf(seg, "config"),
    os: arrOf(seg, "os")
  };
}
function frontmatterOf(s) {
  if (s.slice(0, 3) !== "---") return null;
  const first = s.indexOf(NL, 3);
  if (first < 0) return null;
  const close = s.indexOf(NL + "---", first);
  if (close < 0) return null;
  return s.slice(first + 1, close + 1);
}
function lineValue(fm, key) {
  const lines = fm.split(NL);
  for (const ln of lines) {
    if (ln.startsWith(key + ":")) return unquote(ln.slice(key.length + 1));
  }
  return "";
}
function primaryEnvOf(fm) {
  const i = fm.indexOf('"primaryEnv"');
  if (i < 0) return undefined;
  const colon = fm.indexOf(":", i);
  if (colon < 0) return undefined;
  const q1 = fm.indexOf('"', colon + 1);
  const q2 = q1 < 0 ? -1 : fm.indexOf('"', q1 + 1);
  if (q1 < 0 || q2 < 0) return undefined;
  return fm.slice(q1 + 1, q2);
}
function parse(file, baseDir) {
  let s = "";
  try { s = fs.readFileSync(file, "utf8"); } catch (e) { return; }
  const fm = frontmatterOf(s);
  if (!fm) return;
  const name = lineValue(fm, "name") || path.basename(baseDir);
  if (!name || out[name]) return;
  out[name] = {
    name: name,
    filePath: file,
    baseDir: baseDir,
    requires: requiresOf(fm) || undefined,
    primaryEnv: primaryEnvOf(fm),
    homepage: lineValue(fm, "homepage") || undefined,
    frontmatter: fm.split(NL).slice(0, 40).join(NL)
  };
}
function walk(dir) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const e of ents) {
    if (!e.isDirectory()) continue;
    const p = path.join(dir, e.name);
    const f = path.join(p, "SKILL.md");
    if (fs.existsSync(f)) parse(f, p); else walk(p);
  }
}
for (const r of roots) walk(r);
console.log(JSON.stringify(out));
`;

export async function listSkillDeclarations(
  tenantId: string,
): Promise<{ container: string; declarations: Record<string, SkillDeclaration> }> {
  const tenant = await requireTenant(tenantId);
  const name = resolveContainerName(tenant);
  if ((await containerState(name)) !== "running") {
    throw new Error("CONTAINER_NOT_RUNNING");
  }
  const { code, stdout, stderr } = await runWithInput(
    "docker",
    ["exec", "-i", "--user", "node", name, "node", "-"],
    SKILL_DECL_SCRIPT,
    60_000,
  );
  if (code !== 0) throw new Error(`读取技能声明失败: ${stderr.slice(-300)}`);
  const d = JSON.parse(stdout || "{}") as Record<string, SkillDeclaration>;
  return { container: name, declarations: d };
}

// ---------- 技能 ----------

export interface SkillRow {
  name: string;
  description: string;
  emoji: string;
  source: string;
  bundled: boolean;
  eligible: boolean;
  disabled: boolean;
  enabled: boolean; // CLI 技能对象只有 disabled，enabled = !disabled（UI 开关/排序依赖）
  /** 技能的 primaryEnv（apiKey 映射到的环境变量名），来自 SKILL.md metadata */
  primaryEnv?: string;
  /** 不可用原因（CLI 直接给出）：缺二进制 / 缺环境变量 / 需额外配置 / 系统不匹配 */
  missing?: { bins: string[]; anyBins: string[]; env: string[]; config: string[]; os: string[] };
  homepage?: string;
}

export async function listSkills(
  tenantId: string,
): Promise<{ container: string; running: boolean; skills: SkillRow[] }> {
  const tenant = await requireTenant(tenantId);
  const name = resolveContainerName(tenant);
  if ((await containerState(name)) !== "running") {
    throw new Error("CONTAINER_NOT_RUNNING");
  }
  const { code, stdout, stderr } = await runContainerCli(
    name,
    ["openclaw", "skills", "--json"],
    60_000,
    "获取技能清单失败",
  );
  if (code !== 0) throw new Error(`获取技能清单失败: ${stderr.slice(-300)}`);
  const d = JSON.parse(stdout || "{}");
  const arr = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
  const skills: SkillRow[] = (d.skills || []).map((s: any) => ({
    name: String(s.name),
    description: String(s.description ?? ""),
    emoji: String(s.emoji ?? ""),
    source: String(s.source ?? ""),
    bundled: !!s.bundled,
    eligible: !!s.eligible,
    disabled: !!s.disabled,
    enabled: !s.disabled,
    primaryEnv: s.primaryEnv ? String(s.primaryEnv) : undefined,
    homepage: s.homepage ? String(s.homepage) : undefined,
    missing: s.missing && typeof s.missing === "object"
      ? {
          bins: arr(s.missing.bins),
          anyBins: arr(s.missing.anyBins),
          env: arr(s.missing.env),
          config: arr(s.missing.config),
          os: arr(s.missing.os),
        }
      : undefined,
  }));
  // 已启用的排前面，同组内按名称排序
  skills.sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name));
  return { container: name, running: true, skills };
}

export async function setSkillEnabled(
  tenantId: string,
  skillName: string,
  enabled: boolean,
  restart: ConfigRestartMode,
): Promise<string> {
  const { config } = await loadTenantConfig(tenantId);
  const skills = (config.skills ??= {});
  const entries = (skills.entries ??= {});
  (entries[skillName] ??= {}).enabled = enabled;
  const status = await saveTenantConfig(tenantId, config, restart);
  log(`租户 ${tenantId} 技能 ${skillName} → ${enabled ? "启用" : "禁用"}`);
  return status;
}

/**
 * 批量开关（2026-12-01）：一次写配置 + 一次重启，避免多选逐条下发导致多次重启。
 * 只改 enabled，不动已有 config 段。
 */
export async function setExtensionsEnabled(
  tenantId: string,
  kind: "plugins" | "skills",
  entriesPatch: Record<string, boolean>,
  restart: ConfigRestartMode,
): Promise<string> {
  const list = Object.entries(entriesPatch);
  if (!list.length) throw new Error("缺少开关项");
  const { config } = await loadTenantConfig(tenantId);
  if (kind === "skills") {
    const skills = (config.skills ??= {});
    const entries = (skills.entries ??= {});
    for (const [id, on] of list) (entries[id] ??= {}).enabled = on;
  } else {
    const plugins = (config.plugins ??= {});
    const entries = (plugins.entries ??= {});
    for (const [id, on] of list) (entries[id] ??= {}).enabled = on;
  }
  const status = await saveTenantConfig(tenantId, config, restart);
  log(`租户 ${tenantId} 批量${kind === "skills" ? "技能" : "插件"}开关 ${list.length} 项`);
  return status;
}

// ---------- MCP ----------

export interface McpServerInput {
  enabled?: boolean;
  transport?: "stdio" | "sse" | "streamable-http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
}

/** 归一化 mcp.servers 原始对象 → McpServerInput（租户读与模板读共用） */
export function normalizeMcpServers(servers: unknown): Record<string, McpServerInput> {
  const out: Record<string, McpServerInput> = {};
  for (const [name, s0] of Object.entries((servers ?? {}) as Record<string, unknown>)) {
    if (!s0 || typeof s0 !== "object") continue;
    const s = s0 as Record<string, unknown>;
    out[name] = {
      enabled: typeof s.enabled === "boolean" ? s.enabled : true,
      transport: s.transport as McpServerInput["transport"],
      command: s.command != null ? String(s.command) : undefined,
      args: Array.isArray(s.args) ? s.args.map(String) : undefined,
      env: s.env && typeof s.env === "object" ? Object.fromEntries(Object.entries(s.env as Record<string, unknown>).map(([k, v]) => [k, String(v)])) : undefined,
      cwd: s.cwd != null ? String(s.cwd) : undefined,
      url: s.url != null ? String(s.url) : undefined,
      headers: s.headers && typeof s.headers === "object" ? Object.fromEntries(Object.entries(s.headers as Record<string, unknown>).map(([k, v]) => [k, String(v)])) : undefined,
    };
  }
  return out;
}

export async function getMcpServers(tenantId: string): Promise<Record<string, McpServerInput>> {
  const { config } = await loadTenantConfig(tenantId);
  return normalizeMcpServers(config?.mcp?.servers);
}

/** 整体替换 mcp.servers（name → 定义） */
export async function saveMcpServers(
  tenantId: string,
  servers: Record<string, McpServerInput>,
  restart: ConfigRestartMode,
): Promise<string> {
  const { config } = await loadTenantConfig(tenantId);
  const mcp = (config.mcp ??= {});
  const clean: Record<string, McpServerInput> = {};
  for (const [name, s] of Object.entries(servers)) {
    const key = String(name).trim();
    if (!key) continue;
    clean[key] = { ...(s || {}) };
  }
  if (Object.keys(clean).length) mcp.servers = clean;
  else delete mcp.servers;
  if (Object.keys(mcp).length === 0) delete config.mcp;
  const status = await saveTenantConfig(tenantId, config, restart);
  log(`租户 ${tenantId} MCP 已保存（${Object.keys(clean).length} 个 server）`);
  return status;
}

// ---------- 统一策略（2026-11-27：管理端"所有租户"保存的唯一真相源） ----------

/**
 * 统一策略覆盖范围（容器 openclaw.json 内可统一管理的部分）：
 * - 工具策略 tools.profile/allow/alsoAllow/deny
 * - 联网 tools.web.search/fetch.enabled
 * - 插件开关 plugins.entries.<name>.enabled
 * - 技能开关 skills.entries.<name>.enabled
 * - MCP mcp.servers（整体）
 * 人设/身份/主模型不在统一策略内（按租户个性化，批量用各自页面的批量下发）。
 */
export interface UnifiedPolicy {
  toolPolicy: { profile: string | null; alsoAllow: string[]; deny: string[]; allow: string[] };
  webSearchEnabled: boolean | null;
  webFetchEnabled: boolean | null;
  plugins: Record<string, boolean>;
  skills: Record<string, boolean>;
  mcp: Record<string, McpServerInput>;
}

const POLICY_ID = "global";

export function emptyUnifiedPolicy(): UnifiedPolicy {
  return {
    toolPolicy: { profile: null, alsoAllow: [], deny: [], allow: [] },
    webSearchEnabled: null,
    webFetchEnabled: null,
    plugins: {},
    skills: {},
    mcp: {},
  };
}

const strArr = (v: unknown): string[] =>
  Array.isArray(v) ? v.map((s) => String(s).trim()).filter(Boolean) : [];
const boolMap = (v: unknown): Record<string, boolean> => {
  const out: Record<string, boolean> = {};
  if (v && typeof v === "object" && !Array.isArray(v)) {
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[String(k)] = !!val;
    }
  }
  return out;
}
const mcpMap = (v: unknown): Record<string, McpServerInput> => {
  const out: Record<string, McpServerInput> = {};
  if (v && typeof v === "object" && !Array.isArray(v)) {
    for (const [k, s] of Object.entries(v as Record<string, unknown>)) {
      if (s && typeof s === "object") out[String(k)] = { ...(s as McpServerInput) };
    }
  }
  return out;
}

/** 归一化（DB/入参 unknown → UnifiedPolicy，容忍缺字段） */
export function normalizeUnifiedPolicy(v: unknown): UnifiedPolicy {
  const p = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const tp = (p.toolPolicy && typeof p.toolPolicy === "object" ? p.toolPolicy : {}) as Record<string, unknown>;
  return {
    toolPolicy: {
      profile:
        typeof tp.profile === "string" && tp.profile ? tp.profile : null,
      alsoAllow: strArr(tp.alsoAllow),
      deny: strArr(tp.deny),
      allow: strArr(tp.allow),
    },
    webSearchEnabled: typeof p.webSearchEnabled === "boolean" ? p.webSearchEnabled : null,
    webFetchEnabled: typeof p.webFetchEnabled === "boolean" ? p.webFetchEnabled : null,
    plugins: boolMap(p.plugins),
    skills: boolMap(p.skills),
    mcp: mcpMap(p.mcp),
  };
}

export function policyHash(p: UnifiedPolicy): string {
  return crypto.createHash("sha256").update(JSON.stringify(p)).digest("hex");
}

export interface UnifiedPolicyRow {
  policy: UnifiedPolicy;
  hash: string;
  updatedAt: string;
}

export async function getUnifiedPolicy(): Promise<UnifiedPolicyRow | null> {
  const row = await prisma.ocUnifiedPolicy.findUnique({ where: { id: POLICY_ID } });
  if (!row) return null;
  return {
    policy: normalizeUnifiedPolicy(row.payload),
    hash: row.hash,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function saveUnifiedPolicy(policy: UnifiedPolicy): Promise<UnifiedPolicyRow> {
  const hash = policyHash(policy);
  const row = await prisma.ocUnifiedPolicy.upsert({
    where: { id: POLICY_ID },
    update: { payload: policy as object, hash },
    create: { id: POLICY_ID, payload: policy as object, hash },
  });
  return { policy: normalizeUnifiedPolicy(row.payload), hash: row.hash, updatedAt: row.updatedAt.toISOString() };
}

/** 从某租户当前配置提取策略快照（统一策略尚未建立时，以它作基线播种） */
export async function readTenantPolicySnapshot(tenantId: string): Promise<UnifiedPolicy> {
  const { config } = await loadTenantConfig(tenantId);
  const plugins: Record<string, boolean> = {};
  for (const [name, e] of Object.entries(config?.plugins?.entries ?? {})) {
    if (e && typeof e === "object") plugins[String(name)] = (e as Record<string, unknown>).enabled !== false;
  }
  const skills: Record<string, boolean> = {};
  for (const [name, e] of Object.entries(config?.skills?.entries ?? {})) {
    if (e && typeof e === "object") skills[String(name)] = (e as Record<string, unknown>).enabled !== false;
  }
  return {
    toolPolicy: getToolPolicy(config as Record<string, any>),
    webSearchEnabled:
      typeof config?.tools?.web?.search?.enabled === "boolean"
        ? (config.tools.web.search.enabled as boolean)
        : null,
    webFetchEnabled:
      typeof config?.tools?.web?.fetch?.enabled === "boolean"
        ? (config.tools.web.fetch.enabled as boolean)
        : null,
    plugins,
    skills,
    mcp: await getMcpServers(tenantId),
  };
}

/**
 * 把统一策略应用到单个租户：一次 cp 出配置 → 全量编辑 → 写回（留 .pre-edit 备份）→ 按 restart 重启。
 * 与逐字段 save* 不同：只重启一次，且 plugins/skills 只改策略内的开关，不动其他条目。
 */
export async function applyUnifiedPolicyToTenant(
  tenantId: string,
  p: UnifiedPolicy,
  restart: ConfigRestartMode,
): Promise<string> {
  const { config } = await loadTenantConfig(tenantId);
  const tools = (config.tools ??= {});
  const known = new Set(["minimal", "coding", "messaging", "full"]);
  if (p.toolPolicy.profile && !known.has(p.toolPolicy.profile)) {
    throw new Error(`未知工具预设 ${p.toolPolicy.profile}`);
  }
  const clean = (a?: string[]) => [...new Set((a || []).map((s) => String(s).trim()).filter(Boolean))];

  // 工具策略
  if (p.toolPolicy.profile) {
    tools.profile = p.toolPolicy.profile;
    delete tools.allow;
  } else if (p.toolPolicy.allow.length) {
    delete tools.profile;
    tools.allow = clean(p.toolPolicy.allow);
  } else {
    delete tools.profile;
    delete tools.allow;
  }
  const alsoAllow = clean(p.toolPolicy.alsoAllow);
  if (alsoAllow.length) tools.alsoAllow = alsoAllow;
  else delete tools.alsoAllow;
  const deny = clean(p.toolPolicy.deny);
  if (deny.length) tools.deny = deny;
  else delete tools.deny;

  // 联网
  const web = (tools.web ??= {});
  if (p.webSearchEnabled === null) {
    if (web.search) delete web.search.enabled;
    if (web.search && Object.keys(web.search).length === 0) delete web.search;
  } else {
    (web.search ??= {}).enabled = p.webSearchEnabled;
  }
  if (p.webFetchEnabled === null) {
    if (web.fetch) delete web.fetch.enabled;
    if (web.fetch && Object.keys(web.fetch).length === 0) delete web.fetch;
  } else {
    (web.fetch ??= {}).enabled = p.webFetchEnabled;
  }
  if (Object.keys(web).length === 0) delete tools.web;

  // 插件开关（只改策略内的条目）
  if (Object.keys(p.plugins).length) {
    const entries = ((config.plugins ??= {}).entries ??= {});
    for (const [name, enabled] of Object.entries(p.plugins)) {
      (entries[name] ??= {}).enabled = enabled;
    }
  }

  // 技能开关
  if (Object.keys(p.skills).length) {
    const entries = ((config.skills ??= {}).entries ??= {});
    for (const [name, enabled] of Object.entries(p.skills)) {
      (entries[name] ??= {}).enabled = enabled;
    }
  }

  // MCP（整体替换）
  const mcpServers = (config.mcp ??= {});
  const cleanMcp: Record<string, McpServerInput> = {};
  for (const [name, s] of Object.entries(p.mcp || {})) {
    const key = String(name).trim();
    if (key) cleanMcp[key] = { ...(s || {}) };
  }
  if (Object.keys(cleanMcp).length) mcpServers.servers = cleanMcp;
  else delete mcpServers.servers;
  if (Object.keys(mcpServers).length === 0) delete config.mcp;

  const status = await saveTenantConfig(tenantId, config, restart);
  log(`租户 ${tenantId} 统一策略已应用（restart=${restart}）`);
  return status;
}

/** 批量应用统一策略并记录各租户同步 hash（一致性比对用） */
export async function applyUnifiedPolicyBulk(
  tenantIds: string[],
  p: UnifiedPolicy,
  hash: string,
  restart: ConfigRestartMode,
): Promise<BulkResult> {
  const result = await bulkApply(tenantIds, (tid) => applyUnifiedPolicyToTenant(tid, p, restart));
  for (const tid of result.applied) {
    await prisma.ocTenantPolicySync.upsert({
      where: { tenantId: tid },
      update: { hash, appliedAt: new Date() },
      create: { tenantId: tid, hash, appliedAt: new Date() },
    });
  }
  return result;
}

// ---------- 批量 ----------

export async function allTenantIds(): Promise<string[]> {
  const ts = await prisma.tenant.findMany({ select: { id: true }, orderBy: { createdAt: "asc" } });
  return ts.map((t) => t.id);
}

export interface BulkResult {
  applied: string[];
  failed: Array<{ id: string; error: string }>;
}

export async function bulkApply(
  tenantIds: string[],
  fn: (tenantId: string) => Promise<unknown>,
): Promise<BulkResult> {
  const applied: string[] = [];
  const failed: BulkResult["failed"] = [];
  for (const id of tenantIds) {
    try {
      await fn(id);
      applied.push(id);
    } catch (e) {
      failed.push({ id, error: errMsg(e) });
    }
  }
  log(`批量操作完成：成功 ${applied.length}，失败 ${failed.length}`);
  return { applied, failed };
}

// ---------- 状态看板（只读） ----------

export interface TenantStatusRow {
  id: string;
  label: string;
  container: string;
  containerState: "running" | "stopped" | "missing";
  image: string;
  version: string;
  uptimeSec: number | null;
  memUsage: string;
  cpu: string;
  health: "ok" | "down" | "unknown";
  agentName: string;
  primaryModel: string;
  webSearch: boolean | null;
  mcpServers: number;
  pluginEntries: number;
  skillEntries: number;
  hasConfig: boolean;
}

async function healthCheck(t: TenantNetRef): Promise<"ok" | "down" | "unknown"> {
  try {
    const host = resolveContainerIp(t);
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 3_000);
    const r = await fetch(`http://${host}:18789/healthz`, { signal: ctrl.signal });
    clearTimeout(to);
    return r.ok ? "ok" : "down";
  } catch {
    return "unknown";
  }
}

export async function getTenantStatus(tenantId: string): Promise<TenantStatusRow> {
  const tenant = await requireTenant(tenantId);
  const name = resolveContainerName(tenant);
  let containerState: TenantStatusRow["containerState"] = "missing";
  let image = "";
  let startedAt: string | null = null;
  let running = false;
  try {
    const { code, stdout } = await run("docker", [
      "inspect",
      "-f",
      "{{.State.Status}}|{{.Config.Image}}|{{.State.StartedAt}}|{{.State.Running}}",
      name,
    ]);
    if (code === 0) {
      const [st, img, sa, rn] = stdout.split("|");
      containerState = st === "running" ? "running" : "stopped";
      image = img || "";
      startedAt = sa && sa !== "<nil>" ? sa : null;
      running = rn === "true";
    }
  } catch {
    /* 容器不存在 */
  }

  let memUsage = "-";
  let cpu = "-";
  try {
    const stats = await containerStats();
    const s = stats.find((x) => x.name === name);
    if (s) {
      memUsage = s.mem;
      cpu = s.cpu;
    }
  } catch {
    /* ignore */
  }

  const health = running ? await healthCheck(tenant) : "unknown";

  // 配置摘要（宿主文件直读，容器停着也能读）
  let agentName = "";
  let primaryModel = "";
  let webSearch: boolean | null = null;
  let mcpServers = 0;
  let pluginEntries = 0;
  let skillEntries = 0;
  let hasConfig = false;
  try {
    const { config } = await loadTenantConfig(tenantId);
    hasConfig = true;
    agentName = config?.agents?.entries?.main?.identity?.name ?? "";
    primaryModel =
      config?.agents?.entries?.main?.model?.primary ??
      config?.agents?.defaults?.model?.primary ??
      "";
    webSearch =
      typeof config?.tools?.web?.search?.enabled === "boolean"
        ? config.tools.web.search.enabled
        : null;
    mcpServers = Object.keys(config?.mcp?.servers ?? {}).length;
    pluginEntries = Object.keys(config?.plugins?.entries ?? {}).length;
    skillEntries = Object.keys(config?.skills?.entries ?? {}).length;
  } catch {
    /* 无配置 */
  }

  let uptimeSec: number | null = null;
  if (running && startedAt) {
    const t = Date.parse(startedAt);
    if (!Number.isNaN(t)) uptimeSec = Math.max(0, Math.floor((Date.now() - t) / 1000));
  }

  // 镜像 tag 即版本号（ghcr.io/openclaw/openclaw:2026.11.5）
  const version = image.includes(":") ? image.slice(image.lastIndexOf(":") + 1) : image;

  return {
    id: tenant.id,
    label: tenant.label || tenant.id,
    container: name,
    containerState,
    image,
    version,
    uptimeSec,
    memUsage,
    cpu,
    health,
    agentName,
    primaryModel,
    webSearch,
    mcpServers,
    pluginEntries,
    skillEntries,
    hasConfig,
  };
}

export interface DashboardData {
  host: { memTotal: number; memUsed: number; diskTotal: number; diskFree: number };
  tenants: TenantStatusRow[];
  summary: { running: number; stopped: number; missing: number; unhealthy: number };
}

export async function getDashboard(): Promise<DashboardData> {
  const host = await hostResources(250);
  const ids = await allTenantIds();
  const tenants: TenantStatusRow[] = [];
  for (const id of ids) {
    try {
      tenants.push(await getTenantStatus(id));
    } catch (e) {
      log(`状态采集失败 ${id}: ${errMsg(e)}`);
    }
  }
  return {
    host,
    tenants,
    summary: {
      running: tenants.filter((t) => t.containerState === "running").length,
      stopped: tenants.filter((t) => t.containerState === "stopped").length,
      missing: tenants.filter((t) => t.containerState === "missing").length,
      unhealthy: tenants.filter(
        (t) => t.containerState === "running" && t.health !== "ok",
      ).length,
    },
  };
}
