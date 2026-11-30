/**
 * 智能体配置模板（2026-11-30 一期：厂家统一管控）
 *
 * 唯一事实来源 = AgentTemplate 表（版本化保存，历史可回溯）。
 * 同步面（正向清单，同步/对账只碰这里）：
 *   - openclaw.json 的管控字段路径表（MANAGED_PATHS）
 *   - workspace/AGENTS.md、IDENTITY.md、SOUL.md（人设/身份，整体下发）
 * 语义约定：
 *   - 管控路径的值【整体替换】（不做深递归合并）→ diff 与 sync 完全对称，
 *     同步后对账必然 clean；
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

const log = (...a: unknown[]) => console.log("[agent-template]", ...a);

// ---------- 管控字段路径表 ----------

export interface ManagedPath {
  path: string;
  label: string;
  /** 期望的 JSON 值类型（校验用） */
  type: "object" | "string[]" | "string" | "boolean" | "number";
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
  { path: "skills.entries", label: "技能开关", type: "object" },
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

export function templateHash(files: TemplateFiles): string {
  return crypto.createHash("sha256").update(JSON.stringify(files)).digest("hex");
}

// ---------- 模板 CRUD（AgentTemplate 表） ----------

function toRow(r: { version: number; files: unknown; filesHash: string; note: string | null; createdBy: string; createdAt: Date }): TemplateRow {
  return {
    version: r.version,
    files: r.files as TemplateFiles,
    filesHash: r.filesHash,
    note: r.note,
    createdBy: r.createdBy,
    createdAt: r.createdAt.toISOString(),
  };
}

export async function getCurrentTemplate(): Promise<TemplateRow | null> {
  const r = await prisma.agentTemplate.findFirst({ orderBy: { version: "desc" } });
  return r ? toRow(r) : null;
}

export interface TemplateListRow {
  version: number;
  note: string | null;
  createdBy: string;
  createdAt: string;
}

export async function listTemplates(): Promise<TemplateListRow[]> {
  const rows = await prisma.agentTemplate.findMany({
    orderBy: { version: "desc" },
    select: { version: true, note: true, createdBy: true, createdAt: true },
  });
  return rows.map((r) => ({ version: r.version, note: r.note, createdBy: r.createdBy, createdAt: r.createdAt.toISOString() }));
}

export async function getTemplateByVersion(version: number): Promise<TemplateRow | null> {
  const r = await prisma.agentTemplate.findUnique({ where: { version } });
  return r ? toRow(r) : null;
}

/** 保存新版本（校验不过 throw，带具体 path 信息） */
export async function saveTemplate(files: TemplateFiles, note: string | null, createdBy: string): Promise<TemplateRow> {
  const errs = validateTemplateFiles(files);
  if (errs.length) throw new Error(`模板校验失败：${errs.join("；")}`);
  const last = await prisma.agentTemplate.findFirst({ orderBy: { version: "desc" }, select: { version: true } });
  const version = (last?.version ?? 0) + 1;
  const r = await prisma.agentTemplate.create({
    data: { version, files: files as object, filesHash: templateHash(files), note, createdBy },
  });
  log(`模板 v${version} 已保存（hash=${r.filesHash.slice(0, 8)}）`);
  return toRow(r);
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
    const tpl = files.openclaw ?? {};
    for (const mp of MANAGED_PATHS) {
      const v = getPath(tpl, mp.path);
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

/** 批量同步并记录各租户状态（OcTenantSync） */
export async function syncTemplateBulk(
  tenantIds: string[],
  files: TemplateFiles,
  version: number,
  restart: ConfigRestartMode,
): Promise<BulkSyncResult> {
  const applied: string[] = [];
  const failed: BulkSyncResult["failed"] = [];
  for (const id of tenantIds) {
    try {
      await syncTenant(id, files, restart);
      applied.push(id);
      await prisma.ocTenantSync.upsert({
        where: { tenantId: id },
        update: { templateVersion: version, status: "synced", detail: Prisma.DbNull, syncedAt: new Date() },
        create: { tenantId: id, templateVersion: version, status: "synced", syncedAt: new Date() },
      });
    } catch (e) {
      failed.push({ id, error: errMsg(e) });
      await prisma.ocTenantSync.upsert({
        where: { tenantId: id },
        update: { status: "failed", detail: { error: errMsg(e) } as object },
        create: { tenantId: id, templateVersion: version, status: "failed", detail: { error: errMsg(e) } as object },
      });
    }
  }
  log(`模板 v${version} 批量同步完成：成功 ${applied.length}，失败 ${failed.length}`);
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
  const tpl = files.openclaw ?? {};
  for (const mp of MANAGED_PATHS) {
    const tv = getPath(tpl, mp.path);
    const cv = getPath(cfg, mp.path);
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
  lastSyncedVersion: number | null;
  lastSyncedAt: string | null;
  checkedAt: string;
  diffCount: number;
  diffs: ConfigDiff[];
}

/** 全租户对账：内容 diff 为唯一真相（版本号仅展示），结果回写 OcTenantSync */
export async function computeSyncStatus(): Promise<{ template: TemplateRow | null; tenants: TenantSyncStatus[] }> {
  const template = await getCurrentTemplate();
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
      await waitForGateway(resolveContainerIp(tenant), 18789, 90_000);
      status = "restored+restarted";
    }
    log(`租户 ${tenantId} 已回滚：${restored.join(", ")}（${status}）`);
    return { restored, status };
  } finally {
    inflight.delete(tenantId);
  }
}
