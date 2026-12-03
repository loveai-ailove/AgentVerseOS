/**
 * 智能体配置模板（2026-11-30 一期：厂家统一管控）
 *
 * 唯一事实来源 = AgentTemplate 表（版本化保存，历史可回溯）。
 * 同步面（正向清单，同步/对账只碰这里）：
 *   - openclaw.json 的管控字段路径表（MANAGED_PATHS）
 *   - workspace/AGENTS.md、IDENTITY.md、SOUL.md（人设/身份，整体下发）
 * 语义约定：
 *   - 管控路径的值【整体替换】（不做深递归合并）→ diff 与 sync 完全对称，
 *     同步后对账必然 clean；唯一例外是标了 mode: "merge-keys" 的路径；
 *   - skills.entries 用键级合并：只强制模板里出现的技能键，保留租户运行态自行
 *     登记的其它键（gateway 启动后会把插件自带技能如 block-kit/slack 写回配置，
 *     整体替换会被它立刻补全 → 对账永远显示漂移）；
 *   - 非管控字段（gateway.auth.password/token、trustedProxies 网段、label、
 *     meta/wizard 等）永不在表内 → 租户身份字段不会被覆盖、对账不误报；
 *   - 数据面（USER.md/DREAMS.md/workspace/memory/deliverables/会话 sqlite）
 *     严禁触碰。
 * 底层复用：saveTenantConfig（.pre-edit 备份 + chown + restart + healthz 探活），
 * 人设写入沿用 savePersona 的备份/属主模式。
 */
import crypto from "node:crypto";
import { Prisma } from "@/generated/prisma/client";
import fsp from "node:fs/promises";
import path from "node:path";
import { prisma } from "@/lib/prisma";
import {
  run,
  errMsg,
  containerState,
  resolveContainerName,
  resolveContainerIp,
  resolveStateDir,
  stateRootDir,
  waitForGateway,
} from "./docker";
import { loadTenantConfig, saveTenantConfig, type ConfigRestartMode } from "./ops";
import { getToolPolicy } from "./tool-catalog";
import type { AgentSettingsInput, McpServerInput } from "./agent-config";
import { normalizeMcpServers } from "./agent-config";
import { normalizeAvatarValue } from "./avatar";
import { checkNoPlaintextModelKey } from "./catalog";

const log = (...a: unknown[]) => console.log("[agent-template]", ...a);

// ---------- 管控字段路径表 ----------

export interface ManagedPath {
  path: string;
  label: string;
  /** 期望的 JSON 值类型（校验用） */
  type: "object" | "string[]" | "string" | "boolean" | "number";
  /**
   * replace（默认）：模板值整体替换租户值，模板未包含则从租户删除；
   * merge-keys：只按模板里出现的键逐一覆盖，租户多出来的键保留。
   */
  mode?: "replace" | "merge-keys";
}

/**
 * openclaw.json 管控字段（厂家统一维护）。
 * 刻意排除：gateway.auth.password（per-tenant 密钥）、gateway.trustedProxies
 * （per-tenant 网段 10.44.<idx>.2/32）、gateway.port/bind、meta、wizard、
 * gateway.controlUi.allowedOrigins（部署环境相关，由供给链路维护）。
 */
export const MANAGED_PATHS: ManagedPath[] = [
  { path: "agents.defaults.model.primary", label: "主模型", type: "string" },
  { path: "agents.entries.main.identity", label: "智能体身份", type: "object" },
  { path: "agents.defaults.compaction", label: "上下文压缩", type: "object" },
  { path: "models.providers", label: "模型 Providers", type: "object" },
  { path: "tools.profile", label: "工具预设", type: "string" },
  { path: "tools.allow", label: "工具白名单", type: "string[]" },
  { path: "tools.alsoAllow", label: "工具追加允许", type: "string[]" },
  { path: "tools.deny", label: "工具拒绝", type: "string[]" },
  { path: "tools.web.search.enabled", label: "联网搜索", type: "boolean" },
  { path: "tools.web.fetch.enabled", label: "网页抓取", type: "boolean" },
  { path: "plugins.entries", label: "插件开关", type: "object" },
  // gateway 会在启动/重启后把插件自带技能写回 skills.entries（实测 block-kit、slack），
  // 因此这里只做键级合并：模板里的键强制生效，租户多出来的键不算漂移。
  { path: "skills.entries", label: "技能开关", type: "object", mode: "merge-keys" },
  { path: "mcp.servers", label: "MCP Servers", type: "object" },
  { path: "memory.search", label: "向量记忆", type: "object" },
  { path: "ui.prefs", label: "UI 偏好", type: "object" },
  { path: "gateway.auth.trustedProxy", label: "网关代理认证", type: "object" },
];

/** 模板管控的人设文件（USER.md 是用户档案，属数据面，不入模板） */
export const TEMPLATE_PERSONA_FILES = ["AGENTS.md", "IDENTITY.md", "SOUL.md"] as const;
export type TemplatePersonaFile = (typeof TEMPLATE_PERSONA_FILES)[number];

export const PERSONA_LABELS: Record<string, string> = {
  "AGENTS.md": "工作区约定 AGENTS",
  "IDENTITY.md": "身份 IDENTITY",
  "SOUL.md": "人设 SOUL",
};

export interface TemplateFiles {
  /** 管控字段集（按路径组织的嵌套树；未包含的路径 = 下发时从租户删除） */
  openclaw: Record<string, unknown>;
  /** 人设文件内容（文件名 → 全文） */
  personas: Record<string, string>;
}

export interface TemplateRow {
  name: string;
  version: number;
  files: TemplateFiles;
  filesHash: string;
  note: string | null;
  createdBy: string;
  createdAt: string;
}

// ---------- JSON path 工具 ----------

function getPath(obj: Record<string, unknown> | undefined, p: string): unknown {
  let cur: unknown = obj;
  for (const k of p.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

function setPath(obj: Record<string, unknown>, p: string, value: unknown): void {
  const keys = p.split(".");
  let cur: Record<string, unknown> = obj;
  for (const k of keys.slice(0, -1)) {
    const next = cur[k];
    if (next == null || typeof next !== "object" || Array.isArray(next)) {
      cur[k] = {};
    }
    cur = cur[k] as Record<string, unknown>;
  }
  cur[keys[keys.length - 1]] = value;
}

function deletePath(obj: Record<string, unknown>, p: string): void {
  const keys = p.split(".");
  let cur: unknown = obj;
  for (const k of keys.slice(0, -1)) {
    if (cur == null || typeof cur !== "object") return;
    cur = (cur as Record<string, unknown>)[k];
  }
  if (cur == null || typeof cur !== "object") return;
  delete (cur as Record<string, unknown>)[keys[keys.length - 1]];
}

/** 递归排序对象键（MySQL JSON 列读回后键序与写入时不同，比较必须与键序无关） */
function stable(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stable);
  if (v != null && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) o[k] = stable((v as Record<string, unknown>)[k]);
    return o;
  }
  return v;
}

const eq = (a: unknown, b: unknown) => JSON.stringify(stable(a)) === JSON.stringify(stable(b));

/** 只接受纯对象（数组/null 返回 null），用于键级合并语义 */
function asRecord(v: unknown): Record<string, unknown> | null {
  return v != null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

// ---------- 校验（保存前置，第 12 点） ----------

function typeMatches(v: unknown, t: ManagedPath["type"]): boolean {
  switch (t) {
    case "object":
      return v != null && typeof v === "object" && !Array.isArray(v);
    case "string[]":
      return Array.isArray(v) && v.every((x) => typeof x === "string");
    case "string":
      return typeof v === "string";
    case "boolean":
      return typeof v === "boolean";
    case "number":
      return typeof v === "number";
  }
}

/** 校验模板内容；返回错误列表（path 级），空数组 = 通过 */
export function validateTemplateFiles(files: unknown): string[] {
  const errs: string[] = [];
  if (files == null || typeof files !== "object" || Array.isArray(files)) {
    return ["模板必须是对象（files）"];
  }
  const f = files as Record<string, unknown>;
  const oc = f.openclaw;
  if (oc == null || typeof oc !== "object" || Array.isArray(oc)) {
    errs.push("openclaw 必须是 JSON 对象（管控字段集）");
  } else {
    for (const mp of MANAGED_PATHS) {
      const v = getPath(oc as Record<string, unknown>, mp.path);
      if (v === undefined) continue; // 模板不含该路径 = 下发时删除，合法
      if (!typeMatches(v, mp.type)) {
        errs.push(`openclaw.${mp.path}（${mp.label}）类型错误：期望 ${mp.type}，实际 ${Array.isArray(v) ? "array" : typeof v}`);
      }
    }
    // 人设文件之外不允许未知顶层键（防误存整份租户配置进来）
    const knownTop = new Set(MANAGED_PATHS.map((m) => m.path.split(".")[0]));
    for (const k of Object.keys(oc)) {
      if (!knownTop.has(k)) errs.push(`openclaw.${k} 不是管控字段（模板只允许管控路径）`);
    }
    // 模型密钥不得明文入模板（模板 JSON 会随版本历史长期留存）
    const keyErr = checkNoPlaintextModelKey(oc);
    if (keyErr) errs.push(keyErr);
  }
  const personas = f.personas;
  if (personas != null) {
    if (typeof personas !== "object" || Array.isArray(personas)) {
      errs.push("personas 必须是对象（文件名 → 内容）");
    } else {
      for (const [name, content] of Object.entries(personas as Record<string, unknown>)) {
        if (!(TEMPLATE_PERSONA_FILES as readonly string[]).includes(name)) {
          errs.push(`personas.${name} 不在模板人设文件清单内`);
          continue;
        }
        if (typeof content !== "string") {
          errs.push(`personas.${name} 内容必须是字符串`);
        } else if (content.length > 64 * 1024) {
          errs.push(`personas.${name} 超过 64KB 上限`);
        }
      }
    }
  }
  return errs;
}

/** 模板内容 hash：按键序无关的稳定序列化计算（MySQL JSON 列读回键序与写入不同，
 * 否则导出→导入往返 hash 不一致，seed 幂等查重会失效） */
export function templateHash(files: TemplateFiles): string {
  return crypto.createHash("sha256").update(JSON.stringify(stable(files))).digest("hex");
}

// ---------- 模板 CRUD（AgentTemplate 表） ----------

function toRow(r: { name: string; version: number; files: unknown; filesHash: string; note: string | null; createdBy: string; createdAt: Date }): TemplateRow {
  return {
    name: r.name,
    version: r.version,
    files: r.files as TemplateFiles,
    filesHash: r.filesHash,
    note: r.note,
    createdBy: r.createdBy,
    createdAt: r.createdAt.toISOString(),
  };
}

// ---------- 活跃模板指针（oc_setting，同 active_image 模式） ----------

const ACTIVE_TEMPLATE_KEY = "agent_template.active";
export const DEFAULT_TEMPLATE_NAME = "default";

/** 模板标识校验：1~64 字符，允许中英文/数字/下划线/连字符/点，不含空白 */
export function sanitizeTemplateName(v: unknown): string {
  const s = String(v ?? "").trim();
  if (!s) throw new Error("缺少模板名称");
  if (!/^[\w.\-\u4e00-\u9fa5]{1,64}$/u.test(s)) throw new Error("模板名称只能含中英文、数字、下划线、连字符、点（≤64 字符）");
  return s;
}

/** 当前活跃模板名（缺省 default） */
export async function activeTemplateName(): Promise<string> {
  const s = await prisma.ocSetting.findUnique({ where: { key: ACTIVE_TEMPLATE_KEY } });
  return s?.value || DEFAULT_TEMPLATE_NAME;
}

/** 设活跃模板（必须已存在）；切换后需显式同步租户，不自动下发 */
export async function setActiveTemplate(name: string): Promise<string> {
  const n = sanitizeTemplateName(name);
  const exists = await prisma.agentTemplate.findFirst({ where: { name: n }, select: { id: true } });
  if (!exists) throw new Error(`模板 ${n} 不存在`);
  await prisma.ocSetting.upsert({
    where: { key: ACTIVE_TEMPLATE_KEY },
    update: { value: n },
    create: { key: ACTIVE_TEMPLATE_KEY, value: n },
  });
  log("agent_template.active ->", n);
  return n;
}

/** 当前活跃模板的最新版本（5 个表单模板模式 getter 共用，跟随活跃指针） */
export async function getCurrentTemplate(): Promise<TemplateRow | null> {
  const name = await activeTemplateName();
  const r = await prisma.agentTemplate.findFirst({ where: { name }, orderBy: { version: "desc" } });
  return r ? toRow(r) : null;
}

/** 指定模板的最新版本（同步页选模板下发用） */
export async function getTemplateByName(name: string): Promise<TemplateRow | null> {
  const n = sanitizeTemplateName(name);
  const r = await prisma.agentTemplate.findFirst({ where: { name: n }, orderBy: { version: "desc" } });
  return r ? toRow(r) : null;
}

export interface TemplateListRow {
  version: number;
  note: string | null;
  createdBy: string;
  createdAt: string;
}

/** 某模板的版本历史（缺省活跃模板） */
export async function listTemplates(name?: string): Promise<TemplateListRow[]> {
  const n = name ? sanitizeTemplateName(name) : await activeTemplateName();
  const rows = await prisma.agentTemplate.findMany({
    where: { name: n },
    orderBy: { version: "desc" },
    select: { version: true, note: true, createdBy: true, createdAt: true },
  });
  return rows.map((r) => ({ version: r.version, note: r.note, createdBy: r.createdBy, createdAt: r.createdAt.toISOString() }));
}

export interface TemplateNameRow {
  name: string;
  latestVersion: number;
  versions: number;
  active: boolean;
  updatedAt: string;
}

/** 全部模板名列表（含各自最新版本/版本数/是否活跃） */
export async function listTemplateNames(): Promise<TemplateNameRow[]> {
  const active = await activeTemplateName();
  const rows = await prisma.agentTemplate.findMany({
    orderBy: [{ name: "asc" }, { version: "desc" }],
    select: { name: true, version: true, createdAt: true },
  });
  const map = new Map<string, TemplateNameRow>();
  for (const r of rows) {
    const cur = map.get(r.name);
    if (!cur) {
      map.set(r.name, { name: r.name, latestVersion: r.version, versions: 1, active: r.name === active, updatedAt: r.createdAt.toISOString() });
    } else {
      cur.versions += 1;
    }
  }
  return [...map.values()];
}

/** 取指定版本（缺省活跃模板） */
export async function getTemplateByVersion(version: number, name?: string): Promise<TemplateRow | null> {
  const n = name ? sanitizeTemplateName(name) : await activeTemplateName();
  const r = await prisma.agentTemplate.findUnique({ where: { name_version: { name: n, version } } });
  return r ? toRow(r) : null;
}

/** 保存新版本（校验不过 throw，带具体 path 信息）；name 缺省 = 活跃模板 */
export async function saveTemplate(files: TemplateFiles, note: string | null, createdBy: string, name?: string): Promise<TemplateRow> {
  const errs = validateTemplateFiles(files);
  if (errs.length) throw new Error(`模板校验失败：${errs.join("；")}`);
  const n = name ? sanitizeTemplateName(name) : await activeTemplateName();
  const last = await prisma.agentTemplate.findFirst({ where: { name: n }, orderBy: { version: "desc" }, select: { version: true } });
  const version = (last?.version ?? 0) + 1;
  const r = await prisma.agentTemplate.create({
    data: { name: n, version, files: files as object, filesHash: templateHash(files), note, createdBy },
  });
  log(`模板 ${n} v${version} 已保存（hash=${r.filesHash.slice(0, 8)}）`);
  return toRow(r);
}

/** 新建模板：从某模板某版本复制 files 作 v1（缺省从活跃模板最新版复制） */
export async function createTemplate(name: string, createdBy: string, fromName?: string, fromVersion?: number): Promise<TemplateRow> {
  const n = sanitizeTemplateName(name);
  const dup = await prisma.agentTemplate.findFirst({ where: { name: n }, select: { id: true } });
  if (dup) throw new Error(`模板 ${n} 已存在`);
  const src = fromVersion
    ? await getTemplateByVersion(fromVersion, fromName)
    : fromName
      ? await getTemplateByName(fromName)
      : await getCurrentTemplate();
  if (!src) throw new Error("没有可复制的源模板（请先建立基线模板）");
  return saveTemplate(src.files, `从 ${src.name} v${src.version} 复制`, createdBy, n);
}

/** 删除模板（全部版本）；活跃模板须先切换 */
export async function deleteTemplate(name: string): Promise<void> {
  const n = sanitizeTemplateName(name);
  const active = await activeTemplateName();
  if (n === active) throw new Error("不能删除当前活跃模板，请先切换到其它模板");
  await prisma.agentTemplate.deleteMany({ where: { name: n } });
  log(`模板 ${n} 已删除`);
}

/** 导出模板 JSON（交付/备份载体；不含真实密钥，配置仅 ${NAME} 引用） */
export async function exportTemplate(name?: string): Promise<{ name: string; version: number; note: string | null; files: TemplateFiles; filesHash: string; exportedAt: string }> {
  const tpl = name ? await getTemplateByName(name) : await getCurrentTemplate();
  if (!tpl) throw new Error("模板不存在，无法导出");
  // hash 按导出内容重算：历史版本存的是写入前键序的旧 hash，与读回内容不一致；
  // 重算后导出包自洽（导入方 saveTemplate 用同一算法，往返一致）
  return { name: tpl.name, version: tpl.version, note: tpl.note, files: tpl.files, filesHash: templateHash(tpl.files), exportedAt: new Date().toISOString() };
}

/** 导入模板 JSON：校验 → 落库（同名追加新版本，异名建 v1） */
export async function importTemplate(json: unknown, createdBy: string, name?: string): Promise<TemplateRow> {
  if (json == null || typeof json !== "object") throw new Error("导入内容必须是 JSON 对象");
  const j = json as Record<string, unknown>;
  const files = (j.files ?? j) as TemplateFiles; // 兼容完整导出包（含 files）或直接传 files
  const targetName = name ? sanitizeTemplateName(name) : j.name ? sanitizeTemplateName(j.name) : DEFAULT_TEMPLATE_NAME;
  const note = typeof j.note === "string" ? j.note.slice(0, 200) : null;
  return saveTemplate(files, note ?? `导入模板 ${targetName}`, createdBy, targetName);
}

/** 从某租户当前配置提取初始模板（首次建立模板的 seedFrom 基线） */
export async function extractTemplateFromTenant(tenantId: string): Promise<TemplateFiles> {
  const { config } = await loadTenantConfig(tenantId);
  const openclaw: Record<string, unknown> = {};
  for (const mp of MANAGED_PATHS) {
    const v = getPath(config as Record<string, unknown>, mp.path);
    if (v !== undefined) setPath(openclaw, mp.path, v);
  }
  const stateDir = await resolveStateDir(tenantId, stateRootDir());
  const ws = path.join(stateDir, "workspace");
  const personas: Record<string, string> = {};
  for (const name of TEMPLATE_PERSONA_FILES) {
    try {
      personas[name] = await fsp.readFile(path.join(ws, name), "utf8");
    } catch {
      personas[name] = "";
    }
  }
  return { openclaw, personas };
}

// ---------- 同步（快照 → merge → restart → 探活） ----------

const inflight = new Set<string>();

/**
 * 归一化模板里的 identity.avatar。
 * 历史模板（v7 存 /ui/...，v8/v9 存 http 绝对 URL）员工端都渲染不出来，
 * 下发/对账前统一换成 data URI；无法识别则按未设置处理，不阻断其它字段。
 */
function normalizedTemplateOpenclaw(files: TemplateFiles): Record<string, unknown> {
  const oc = structuredClone(files.openclaw ?? {}) as Record<string, unknown>;
  const identity = getPath(oc, "agents.entries.main.identity");
  if (identity && typeof identity === "object") {
    const id = identity as Record<string, unknown>;
    if (typeof id.avatar === "string" && id.avatar.trim()) {
      try {
        id.avatar = normalizeAvatarValue(id.avatar);
      } catch (e) {
        log(`模板头像无法归一化，按未设置处理：${errMsg(e)}`);
        delete id.avatar;
      }
    }
  }
  return oc;
}

/** 同步单租户：openclaw 管控字段 merge（整体替换）+ 人设整体下发 */
export async function syncTenant(
  tenantId: string,
  files: TemplateFiles,
  restart: ConfigRestartMode,
): Promise<"saved" | "saved+restarted"> {
  if (inflight.has(tenantId)) throw new Error(`租户 ${tenantId} 同步进行中，请稍候`);
  inflight.add(tenantId);
  try {
    const { config } = await loadTenantConfig(tenantId);
    const cfg = config as Record<string, unknown>;
    const tpl = normalizedTemplateOpenclaw(files);
    for (const mp of MANAGED_PATHS) {
      const v = getPath(tpl, mp.path);
      if (mp.mode === "merge-keys") {
        const want = asRecord(v);
        if (!want) continue; // 模板不含该路径 = 不干预租户现状
        const merged = { ...(asRecord(getPath(cfg, mp.path)) ?? {}) };
        for (const [k, kv] of Object.entries(want)) merged[k] = kv;
        setPath(cfg, mp.path, merged);
        continue;
      }
      if (v === undefined) deletePath(cfg, mp.path);
      else setPath(cfg, mp.path, v);
    }
    const status = await saveTenantConfig(tenantId, cfg, restart);

    // 人设文件（模板有内容才下发；空串 = 清空文件）
    const stateDir = await resolveStateDir(tenantId, stateRootDir());
    const ws = path.join(stateDir, "workspace");
    await fsp.mkdir(ws, { recursive: true });
    for (const name of Object.keys(files.personas ?? {})) {
      if (!(TEMPLATE_PERSONA_FILES as readonly string[]).includes(name)) continue;
      const f = path.join(ws, name);
      try {
        await fsp.copyFile(f, `${f}.pre-edit-${Date.now()}`); // 覆盖前留现场（回滚用）
      } catch {
        /* 首次写入无备份 */
      }
      await fsp.writeFile(f, String(files.personas[name] ?? ""), "utf8");
      await run("chown", ["1000:1000", f], 10_000).catch(() => undefined);
    }
    log(`租户 ${tenantId} 模板已同步（restart=${restart}）`);
    return status as "saved" | "saved+restarted";
  } finally {
    inflight.delete(tenantId);
  }
}

export interface BulkSyncResult {
  applied: string[];
  failed: Array<{ id: string; error: string }>;
}

/** 批量同步并记录各租户状态（OcTenantSync）；templateName 缺省 = 活跃模板 */
export async function syncTemplateBulk(
  tenantIds: string[],
  files: TemplateFiles,
  version: number,
  restart: ConfigRestartMode,
  templateName?: string,
): Promise<BulkSyncResult> {
  const tplName = templateName ? sanitizeTemplateName(templateName) : await activeTemplateName();
  const applied: string[] = [];
  const failed: BulkSyncResult["failed"] = [];
  for (const id of tenantIds) {
    try {
      await syncTenant(id, files, restart);
      applied.push(id);
      await prisma.ocTenantSync.upsert({
        where: { tenantId: id },
        update: { templateName: tplName, templateVersion: version, status: "synced", detail: Prisma.DbNull, syncedAt: new Date() },
        create: { tenantId: id, templateName: tplName, templateVersion: version, status: "synced", syncedAt: new Date() },
      });
    } catch (e) {
      failed.push({ id, error: errMsg(e) });
      await prisma.ocTenantSync.upsert({
        where: { tenantId: id },
        update: { templateName: tplName, status: "failed", detail: { error: errMsg(e) } as object },
        create: { tenantId: id, templateName: tplName, templateVersion: version, status: "failed", detail: { error: errMsg(e) } as object },
      });
    }
  }
  log(`模板 ${tplName} v${version} 批量同步完成：成功 ${applied.length}，失败 ${failed.length}`);
  return { applied, failed };
}

// ---------- 对账（模板 vs 租户，逐管控路径 diff） ----------

export interface ConfigDiff {
  file: string; // "openclaw.json" | "AGENTS.md" | ...
  path?: string; // 仅 openclaw.json 有
  label: string;
  template: unknown;
  tenant: unknown;
}

const brief = (v: unknown, n = 80): string => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s == null ? "(空)" : s.length > n ? s.slice(0, n) + "…" : s;
};

/** 单租户对账：管控字段逐路径 + 人设文件比对 */
export async function diffTenant(tenantId: string, files: TemplateFiles): Promise<ConfigDiff[]> {
  const diffs: ConfigDiff[] = [];
  const { config } = await loadTenantConfig(tenantId);
  const cfg = config as Record<string, unknown>;
  const tpl = normalizedTemplateOpenclaw(files);
  for (const mp of MANAGED_PATHS) {
    const tv = getPath(tpl, mp.path);
    const cv = getPath(cfg, mp.path);
    if (mp.mode === "merge-keys") {
      const want = asRecord(tv);
      if (!want) continue;
      const has = asRecord(cv) ?? {};
      const drift: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(want)) {
        if (!eq(v, has[k])) drift[k] = has[k];
      }
      if (Object.keys(drift).length) {
        diffs.push({
          file: "openclaw.json",
          path: mp.path,
          label: mp.label,
          template: brief(want),
          tenant: brief(drift),
        });
      }
      continue;
    }
    if (!eq(tv, cv)) {
      diffs.push({
        file: "openclaw.json",
        path: mp.path,
        label: mp.label,
        template: brief(tv),
        tenant: brief(cv),
      });
    }
  }
  const stateDir = await resolveStateDir(tenantId, stateRootDir());
  const ws = path.join(stateDir, "workspace");
  for (const name of TEMPLATE_PERSONA_FILES) {
    const tv = files.personas?.[name] ?? "";
    let cv = "";
    try {
      cv = await fsp.readFile(path.join(ws, name), "utf8");
    } catch {
      /* 文件不存在 → 空串参与比较 */
    }
    if (tv !== cv) {
      diffs.push({
        file: name,
        label: PERSONA_LABELS[name] ?? name,
        template: brief(tv),
        tenant: brief(cv),
      });
    }
  }
  return diffs;
}

export interface TenantSyncStatus {
  tenantId: string;
  label: string;
  status: "synced" | "drifted" | "failed" | "pending";
  reason: string | null;
  lastSyncedTemplateName: string | null;
  lastSyncedVersion: number | null;
  lastSyncedAt: string | null;
  checkedAt: string;
  diffCount: number;
  diffs: ConfigDiff[];
}

/** 全租户对账：内容 diff 为唯一真相（版本号仅展示），结果回写 OcTenantSync；name/version 缺省 = 活跃模板最新版 */
export async function computeSyncStatus(name?: string, version?: number): Promise<{ template: TemplateRow | null; tenants: TenantSyncStatus[] }> {
  const template = version
    ? await getTemplateByVersion(version, name)
    : name
      ? await getTemplateByName(name)
      : await getCurrentTemplate();
  const tenants = await prisma.tenant.findMany({ select: { id: true, label: true }, orderBy: { createdAt: "asc" } });
  const out: TenantSyncStatus[] = [];
  for (const t of tenants) {
    const row = await prisma.ocTenantSync.findUnique({ where: { tenantId: t.id } });
    let diffs: ConfigDiff[] = [];
    if (template) {
      try {
        diffs = await diffTenant(t.id, template.files);
      } catch (e) {
        // 读不到配置（state 缺失等）：标记 failed
        out.push({
          tenantId: t.id,
          label: t.label || t.id,
          status: "failed",
          reason: `读取租户配置失败：${errMsg(e)}`,
          lastSyncedTemplateName: row?.templateName ?? null,
          lastSyncedVersion: row?.templateVersion ?? null,
          lastSyncedAt: row?.syncedAt?.toISOString() ?? null,
          checkedAt: new Date().toISOString(),
          diffCount: 0,
          diffs: [],
        });
        await prisma.ocTenantSync.upsert({
          where: { tenantId: t.id },
          update: { status: "failed", detail: { error: errMsg(e) } as object, checkedAt: new Date() },
          create: { tenantId: t.id, templateVersion: 0, status: "failed", detail: { error: errMsg(e) } as object, checkedAt: new Date() },
        });
        continue;
      }
    }
    const clean = diffs.length === 0;
    let status: TenantSyncStatus["status"];
    let reason: string | null;
    if (!template) {
      status = "pending";
      reason = "模板尚未建立";
    } else if (clean) {
      status = "synced";
      reason = null;
    } else if (row?.status === "failed") {
      status = "failed";
      reason = `上次同步失败后仍存在 ${diffs.length} 处差异`;
    } else {
      status = "drifted";
      reason = row?.syncedAt
        ? `同步后被改动或模板已更新：${diffs.length} 处差异`
        : `从未同步：${diffs.length} 处差异`;
    }
    const now = new Date();
    out.push({
      tenantId: t.id,
      label: t.label || t.id,
      status,
      reason,
      lastSyncedTemplateName: row?.templateName ?? null,
      lastSyncedVersion: row?.templateVersion ?? null,
      lastSyncedAt: row?.syncedAt?.toISOString() ?? null,
      checkedAt: now.toISOString(),
      diffCount: diffs.length,
      diffs,
    });
    await prisma.ocTenantSync.upsert({
      where: { tenantId: t.id },
      update: { status, checkedAt: now },
      create: { tenantId: t.id, templateVersion: 0, status, checkedAt: now },
    });
  }
  return { template, tenants: out };
}

// ---------- 回滚（恢复最近一次写入前的现场） ----------

async function latestBackup(dir: string, base: string): Promise<string | null> {
  let names: string[] = [];
  try {
    names = (await fsp.readdir(dir)).filter((n) => n.startsWith(`${base}.pre-edit-`));
  } catch {
    return null;
  }
  if (!names.length) return null;
  names.sort(); // 时间戳后缀字典序 = 时间序
  return names[names.length - 1];
}

/** 回滚单租户：openclaw.json + 人设文件恢复各自最新 .pre-edit-* 备份，重启探活 */
export async function rollbackTenant(tenantId: string): Promise<{ restored: string[]; status: string }> {
  if (inflight.has(tenantId)) throw new Error(`租户 ${tenantId} 同步进行中，请稍候`);
  inflight.add(tenantId);
  try {
    const stateDir = await resolveStateDir(tenantId, stateRootDir());
    const restored: string[] = [];
    // openclaw.json
    const cfgBackup = await latestBackup(stateDir, "openclaw.json");
    if (cfgBackup) {
      await fsp.copyFile(path.join(stateDir, cfgBackup), path.join(stateDir, "openclaw.json"));
      restored.push("openclaw.json");
    }
    // 人设文件
    const ws = path.join(stateDir, "workspace");
    for (const name of TEMPLATE_PERSONA_FILES) {
      const b = await latestBackup(ws, name);
      if (b) {
        await fsp.copyFile(path.join(ws, b), path.join(ws, name));
        restored.push(name);
      }
    }
    if (!restored.length) throw new Error("没有可用的 .pre-edit 备份（从未写入过配置）");
    await run("chown", ["-R", "1000:1000", stateDir], 30_000).catch(() => undefined);

    // 容器运行中 → 重启 + 探活（回滚的配置立即生效验证）
    const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant) throw new Error(`租户 ${tenantId} 不存在`);
    const name = resolveContainerName(tenant);
    let status = "restored";
    if ((await containerState(name)) === "running") {
      const { code, stderr } = await run("docker", ["restart", name], 90_000);
      if (code !== 0) throw new Error(`docker restart failed: ${stderr.slice(-300)}`);
      await waitForGateway(resolveContainerIp(tenant), 18789, 180_000);
      status = "restored+restarted";
    }
    log(`租户 ${tenantId} 已回滚：${restored.join(", ")}（${status}）`);
    return { restored, status };
  } finally {
    inflight.delete(tenantId);
  }
}

// ---------- 「所有租户」模板模式（2026-11-30：功能表单直改模板的读写映射） ----------
//
// 语义：管理端功能表单选「所有租户」= 模板修改模式——
//   GET  ?tenant=__all__ → 从模板读对应段（映射到表单原有数据形状）；
//   POST tenant=__all__  → 写入模板对应管控路径，经 saveTemplate 校验后落库为新版本
//                         （不碰任何容器；下发在「配置同步」页执行）。
//   选具体租户 = 改个人配置（各 route 原有分支不变）。

/** 租户选择器的「所有租户」值（服务端共享常量，与 TenantSelector.ALL_TENANTS 一致） */
export const TEMPLATE_TENANT_ID = "__all__";

/** 模板人设文件展示行（形状与 agent-config.getPersona 一致，但仅模板 3 文件） */
export interface TemplatePersonaRow {
  file: string;
  label: string;
  hint: string;
  content: string | null;
}

const TEMPLATE_PERSONA_HINTS: Record<string, string> = {
  "AGENTS.md": "对全部租户生效的工作区协作约定",
  "IDENTITY.md": "智能体对外身份介绍",
  "SOUL.md": "性格、语气、行为准则",
};

async function firstTenantId(): Promise<string | null> {
  const t = await prisma.tenant.findFirst({ orderBy: { createdAt: "asc" }, select: { id: true } });
  return t?.id ?? null;
}

/** 取第一个运行中的容器租户（extensions 等需容器 CLI 清单的模板模式数据源） */
export async function pickRunningTenantId(): Promise<string | null> {
  const tenants = await prisma.tenant.findMany({ orderBy: { createdAt: "asc" }, select: { id: true, label: true } });
  for (const t of tenants) {
    const full = await prisma.tenant.findUnique({ where: { id: t.id } });
    if (full && (await containerState(resolveContainerName(full))) === "running") return t.id;
  }
  return null;
}

/**
 * 写模板某一段的公共骨架：取当前模板（无则从第一个租户自动播种基线），
 * 套用修改，经 saveTemplate 校验（不过不落库）后存为新版本。
 */
async function saveTemplateSection(
  section: string,
  note: string | null,
  createdBy: string,
  mutate: (files: TemplateFiles) => void,
): Promise<TemplateRow> {
  const cur = await getCurrentTemplate();
  let files: TemplateFiles;
  if (cur) {
    files = JSON.parse(JSON.stringify(cur.files)) as TemplateFiles;
  } else {
    const seedId = await firstTenantId();
    if (!seedId) throw new Error("模板尚未建立且没有可用租户，无法生成基线");
    files = await extractTemplateFromTenant(seedId);
  }
  mutate(files);
  return saveTemplate(files, note ?? `「${section}」表单保存`, createdBy);
}

// ---------- MCP（模板 mcp.servers） ----------

export async function getTemplateMcpServers(): Promise<Record<string, McpServerInput>> {
  const tpl = await getCurrentTemplate();
  return normalizeMcpServers(getPath(tpl?.files.openclaw ?? {}, "mcp.servers"));
}

/** 整体替换模板 mcp.servers（清洗逻辑与 saveMcpServers 一致） */
export async function saveTemplateMcpServers(
  servers: Record<string, McpServerInput>,
  note: string | null,
  createdBy: string,
): Promise<TemplateRow> {
  return saveTemplateSection("MCP 管理", note, createdBy, (files) => {
    const oc = (files.openclaw ??= {});
    const clean: Record<string, McpServerInput> = {};
    for (const [name, s] of Object.entries(servers)) {
      const key = String(name).trim();
      if (!key) continue;
      clean[key] = { ...(s || {}) };
    }
    if (Object.keys(clean).length) setPath(oc, "mcp.servers", clean);
    else deletePath(oc, "mcp.servers");
  });
}

// ---------- 智能体设置 / 工具策略（模板 agents.* / tools.* + 人设） ----------

/** 读模板映射为表单形状（identity/primaryModel/联网/工具策略 + 模板人设 3 文件） */
export async function getTemplateAgentSettings(): Promise<{
  settings: {
    identity: { name: string; emoji: string; theme: string; avatar: string };
    primaryModel: string;
    webSearchEnabled: boolean | null;
    webFetchEnabled: boolean | null;
    toolPolicy: { profile: string | null; alsoAllow: string[]; deny: string[]; allow: string[] };
  };
  persona: TemplatePersonaRow[];
}> {
  const tpl = await getCurrentTemplate();
  const oc = (tpl?.files.openclaw ?? {}) as Record<string, unknown>;
  const id = (getPath(oc, "agents.entries.main.identity") ?? {}) as Record<string, unknown>;
  const ws = getPath(oc, "tools.web.search.enabled");
  const wf = getPath(oc, "tools.web.fetch.enabled");
  return {
    settings: {
      identity: {
        name: String(id.name ?? ""),
        emoji: String(id.emoji ?? ""),
        theme: String(id.theme ?? ""),
        avatar: String(id.avatar ?? ""),
      },
      // 模板管控路径是 agents.defaults.model.primary（单租户表单写 entries.main，二者在
      // openclaw 语义中 defaults 为全局默认；模板模式读写管控路径，同步后即生效）
      primaryModel: String(getPath(oc, "agents.defaults.model.primary") ?? ""),
      webSearchEnabled: typeof ws === "boolean" ? ws : null,
      webFetchEnabled: typeof wf === "boolean" ? wf : null,
      toolPolicy: getToolPolicy(oc),
    },
    persona: TEMPLATE_PERSONA_FILES.map((name) => ({
      file: name,
      label: PERSONA_LABELS[name] ?? name,
      hint: TEMPLATE_PERSONA_HINTS[name] ?? "",
      content: tpl?.files.personas?.[name] ?? "",
    })),
  };
}

/**
 * 写模板智能体设置段（settings 映射管控路径；persona 只接受模板 3 文件）。
 * 写侧清洗逻辑与 saveAgentSettings/saveToolPolicy 保持一致。
 */
export async function saveTemplateAgentSettings(
  input: AgentSettingsInput,
  persona: Record<string, string> | undefined,
  note: string | null,
  createdBy: string,
): Promise<TemplateRow> {
  return saveTemplateSection("智能体设置", note, createdBy, (files) => {
    const oc = (files.openclaw ??= {});

    if (input.identity) {
      const cur = (getPath(oc, "agents.entries.main.identity") ?? {}) as Record<string, unknown>;
      const next = { ...cur };
      for (const k of ["name", "emoji", "theme", "avatar"] as const) {
        let v = input.identity[k];
        if (v === undefined) continue;
        // 模板也存 data URI：同步到租户后员工端 control-ui 才渲染得出来
        if (k === "avatar" && typeof v === "string") v = normalizeAvatarValue(v);
        if (v) next[k] = v;
        else delete next[k];
      }
      setPath(oc, "agents.entries.main.identity", next);
    }

    if (input.primaryModel !== undefined) {
      if (input.primaryModel) setPath(oc, "agents.defaults.model.primary", input.primaryModel);
      else deletePath(oc, "agents.defaults.model.primary");
    }

    if (input.webSearchEnabled !== undefined) {
      if (input.webSearchEnabled === null) deletePath(oc, "tools.web.search.enabled");
      else setPath(oc, "tools.web.search.enabled", input.webSearchEnabled);
    }
    if (input.webFetchEnabled !== undefined) {
      if (input.webFetchEnabled === null) deletePath(oc, "tools.web.fetch.enabled");
      else setPath(oc, "tools.web.fetch.enabled", input.webFetchEnabled);
    }

    if (input.toolPolicy) {
      const p = input.toolPolicy;
      const clean = (a?: string[]) => [...new Set((a || []).map((s) => String(s).trim()).filter(Boolean))];
      const known = new Set(["minimal", "coding", "messaging", "full"]);
      if (p.profile !== undefined) {
        if (p.profile && !known.has(p.profile)) throw new Error(`未知工具预设 ${p.profile}`);
        if (p.profile) {
          setPath(oc, "tools.profile", p.profile);
          deletePath(oc, "tools.allow"); // 预设模式：custom 白名单失效
        } else if (p.allow && p.allow.length) {
          deletePath(oc, "tools.profile");
          setPath(oc, "tools.allow", clean(p.allow));
        } else {
          deletePath(oc, "tools.profile");
          deletePath(oc, "tools.allow");
        }
      } else if (p.allow) {
        if (p.allow.length) setPath(oc, "tools.allow", clean(p.allow));
        else deletePath(oc, "tools.allow");
      }
      if (p.alsoAllow !== undefined) {
        const a = clean(p.alsoAllow);
        if (a.length) setPath(oc, "tools.alsoAllow", a);
        else deletePath(oc, "tools.alsoAllow");
      }
      if (p.deny !== undefined) {
        const d = clean(p.deny);
        if (d.length) setPath(oc, "tools.deny", d);
        else deletePath(oc, "tools.deny");
      }
    }

    if (persona) {
      const ps = (files.personas ??= {});
      for (const [name, content] of Object.entries(persona)) {
        if (!(TEMPLATE_PERSONA_FILES as readonly string[]).includes(name)) continue;
        ps[name] = String(content ?? "");
      }
    }
  });
}

// ---------- 容器配置（模板 openclaw 整树，仅管控字段） ----------

export async function getTemplateConfig(): Promise<{ path: string; config: unknown }> {
  const tpl = await getCurrentTemplate();
  return { path: "出厂模板 AgentTemplate.files.openclaw（管控字段集）", config: tpl?.files.openclaw ?? {} };
}

/** 整体替换模板 openclaw 树（校验只允许管控顶层键，personas 段保留现状） */
export async function saveTemplateConfig(
  openclaw: Record<string, unknown>,
  note: string | null,
  createdBy: string,
): Promise<TemplateRow> {
  const cur = await getCurrentTemplate();
  const files: TemplateFiles = { openclaw, personas: cur?.files.personas ?? {} };
  return saveTemplate(files, note ?? "容器配置（模板）保存", createdBy);
}

// ---------- 插件/技能开关（模板 plugins.entries / skills.entries） ----------

/** 读模板某 kind 的显式开关图（仅含模板中显式设置 enabled 的条目） */
export async function getTemplateExtensionSwitches(kind: "plugins" | "skills"): Promise<Record<string, boolean>> {
  const tpl = await getCurrentTemplate();
  const entries = getPath(tpl?.files.openclaw ?? {}, kind === "plugins" ? "plugins.entries" : "skills.entries") as
    | Record<string, unknown>
    | undefined;
  const out: Record<string, boolean> = {};
  for (const [id, e] of Object.entries(entries ?? {})) {
    if (e && typeof e === "object" && typeof (e as Record<string, unknown>).enabled === "boolean") {
      out[id] = (e as Record<string, unknown>).enabled as boolean;
    }
  }
  return out;
}

/** 整图写入模板某 kind 的开关（保留条目的额外 config 段；未入图的条目移除） */
export async function saveTemplateExtensionSwitches(
  kind: "plugins" | "skills",
  map: Record<string, boolean>,
  note: string | null,
  createdBy: string,
): Promise<TemplateRow> {
  return saveTemplateSection(kind === "plugins" ? "插件开关" : "技能开关", note, createdBy, (files) => {
    const oc = (files.openclaw ??= {});
    const p = kind === "plugins" ? "plugins.entries" : "skills.entries";
    const old = (getPath(oc, p) ?? {}) as Record<string, unknown>;
    const entries: Record<string, unknown> = {};
    for (const [id, enabled] of Object.entries(map)) {
      const key = String(id).trim();
      if (!key) continue;
      const prev = old[key];
      const e: Record<string, unknown> = {};
      if (prev && typeof prev === "object" && (prev as Record<string, unknown>).config != null) e.config = (prev as Record<string, unknown>).config; // 保留插件额外配置段
      e.enabled = enabled === true;
      entries[key] = e;
    }
    if (Object.keys(entries).length) setPath(oc, p, entries);
    else deletePath(oc, p);
  });
}
