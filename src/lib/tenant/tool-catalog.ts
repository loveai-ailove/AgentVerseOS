/**
 * 工具目录与工具策略（2026-11-26）
 *
 * 背景：OpenClaw 工具有 4 种预设 profile（minimal/coding/messaging/full），
 * 配合 tools.alsoAllow（预设外额外放行）与 tools.deny（显式拒绝）做细粒度控制；
 * tools.allow 存在且非空时视为 custom（完全白名单）。
 *
 * 工具清单不从管理端硬编码（随镜像版本漂移），而是运行时从租户容器内读取
 * OpenClaw 自带的 tool-catalog 模块（dist/tool-catalog-*.mjs，含分组的完整
 * 工具 id/标签/描述 + 每工具的默认 profile），保证与容器版本严格一致。
 *
 * 容器内探测需要容器在线（node 模块在容器 /app/dist 里）；
 * 写配置走 saveTenantConfig（留 .pre-edit 备份，if-running 不唤醒休眠容器）。
 */
import { run, containerState, resolveContainerName } from "./docker";
import { loadTenantConfig, saveTenantConfig, type ConfigRestartMode } from "./ops";

export const TOOL_PROFILES = [
  { id: "minimal", label: "Minimal 最小", hint: "只读与回答：read/grep/web 等，无文件写、无命令执行" },
  { id: "coding", label: "Coding 编码", hint: "文件读写 + 命令执行 + 搜索（写代码场景）" },
  { id: "messaging", label: "Messaging 消息", hint: "消息/会话/定时/浏览器等协作类" },
  { id: "full", label: "Full 完整", hint: "全部核心工具" },
] as const;

export interface CatalogTool {
  id: string;
  label: string;
  description: string;
}
export interface CatalogSection {
  id: string;
  label: string;
  tools: CatalogTool[];
}
export interface ToolCatalog {
  profiles: string[];
  /** 每个 profile 包含的工具 id 列表（full = ["*"] 展开为全部；其他 = 显式 allow 白名单减 deny） */
  profileTools: Record<string, string[]>;
  sections: CatalogSection[];
}

/** 容器内执行的探测脚本：动态定位 tool-catalog chunk 并导出 JSON */
const CATALOG_SCRIPT = `
const fs = require("node:fs");
(async () => {
  const files = fs.readdirSync("/app/dist").filter(f => f.startsWith("tool-catalog-") && f.endsWith(".mjs"));
  if (!files.length) { console.error("NO_CATALOG_CHUNK"); process.exit(3); }
  const m = await import("/app/dist/" + files[0]);
  let sections = null, profiles = null;
  const isSectionsArr = (a) => Array.isArray(a) && a.length > 0 && a.every(x => x && typeof x === "object" && typeof x.id === "string" && typeof x.label === "string" && Array.isArray(x.tools) && x.tools.length > 0 && x.tools.every(t => t && typeof t.id === "string"));
  for (const v of Object.values(m)) {
    if (isSectionsArr(v)) { if (!sections) sections = v; continue; }
    if (Array.isArray(v) && v.length >= 2 && v.length <= 8 && v.every(x => x && typeof x === "object" && typeof x.id === "string" && typeof x.label === "string") && v.some(x => x.id === "minimal")) {
      if (!profiles) profiles = v;
    }
    if (typeof v === "function") {
      try {
        const s = v();
        if (!sections && isSectionsArr(s)) sections = s;
      } catch {}
    }
  }
  if (!sections || !profiles) { console.error("MISSING_EXPORTS"); process.exit(4); }
  const toolIds = sections.flatMap(s => s.tools.map(t => t.id));
  // profile 策略函数严格识别：对每个 profile id，返回值必须是含 allow/deny 数组的对象。
  // （该版本 OpenClaw 中 full = {allow:["*"]}，其他 profile = 显式白名单；不存在 per-tool 的 profile 列表。）
  const profIds = profiles.map(p => p.id);
  let profPolicy = null;
  for (const v of Object.values(m)) {
    if (typeof v !== "function") continue;
    const ok = profIds.every(id => {
      try {
        const r = v(id);
        return r && typeof r === "object" && !Array.isArray(r) && (Array.isArray(r.allow) || Array.isArray(r.deny));
      } catch { return false; }
    });
    if (ok) { profPolicy = v; break; }
  }
  const profileTools = {};
  for (const pid of profIds) {
    let r = {};
    if (profPolicy) { try { r = profPolicy(pid) || {}; } catch {}
    }
    const allow = Array.isArray(r.allow) ? r.allow : [];
    const deny = new Set(Array.isArray(r.deny) ? r.deny : []);
    const ids = (allow.includes("*") ? toolIds.slice() : allow.filter(id => toolIds.includes(id))).filter(id => !deny.has(id));
    profileTools[pid] = ids;
  }
  const out = {
    profiles: profIds,
    profileTools,
    sections: sections.map(s => ({
      id: s.id,
      label: s.label,
      tools: s.tools.map(t => ({
        id: t.id,
        label: t.label,
        description: String(t.description || "").slice(0, 200),
      })),
    })),
  };
  process.stdout.write(JSON.stringify(out));
})().catch(e => { console.error("ERR " + e.message); process.exit(1); });
`;

/** 进程内缓存（容器镜像不变时目录不变；key = image） */
const catalogCache = new Map<string, { at: number; data: ToolCatalog }>();
const CATALOG_TTL_MS = 10 * 60 * 1000;

/**
 * 获取某租户容器的工具目录（= 该平台镜像内置的全部核心工具）。
 * 同一镜像的目录对所有租户一致，首次探测后缓存 10 分钟。
 * 注意：插件贡献的工具不在核心目录里（插件页单独管理）。
 */
export async function getToolCatalog(tenantId: string, useCache = true): Promise<ToolCatalog> {
  // 先找任意"同镜像且在线"的租户容器来探测（目标租户自己休眠也不阻塞）
  const { prisma } = await import("@/lib/prisma");
  const target = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!target) throw new Error(`租户 ${tenantId} 不存在`);

  const all = await prisma.tenant.findMany();
  const candidates = [target, ...all.filter((t) => t.id !== tenantId)];
  const tried = new Set<string>();
  for (const row of candidates) {
    if (tried.has(row.id)) continue;
    tried.add(row.id);
    const name = resolveContainerName(row);
    if ((await containerState(name)) !== "running") continue;
    const { code, stdout, stderr } = await run(
      "docker",
      ["exec", "--user", "node", name, "node", "-e", CATALOG_SCRIPT],
      30_000,
    );
    if (code !== 0) throw new Error(`工具目录探测失败（${name}）: ${stderr.slice(-200)}`);
    const data = JSON.parse(stdout || "{}") as ToolCatalog;
    if (!data.sections?.length) throw new Error("工具目录为空（镜像异常？）");
    if (!data.profiles?.length || !data.profileTools) throw new Error("工具目录格式异常（profileTools 缺失）");
    if (useCache) catalogCache.set(row.id, { at: Date.now(), data });
    return data;
  }
  // 目标租户离线时回退缓存（任意租户的，同镜像一致）
  for (const c of catalogCache.values()) {
    if (Date.now() - c.at < CATALOG_TTL_MS * 6) return c.data;
  }
  throw new Error("没有在线的租户容器可探测工具目录，且无缓存。请启动任一容器后重试。");
}

export function invalidateCatalogCache(): void {
  catalogCache.clear();
}

// ---------- 工具策略读写 ----------

export interface ToolPolicy {
  profile: string | null; // "minimal"|"coding"|"messaging"|"full" | null(=custom/未设)
  alsoAllow: string[]; // 预设外额外放行
  deny: string[]; // 显式拒绝（优先）
  allow: string[]; // custom 白名单（profile=null 且非空时生效）
}

export function getToolPolicy(config: Record<string, any>): ToolPolicy {
  const tools = (config?.tools ?? {}) as Record<string, any>;
  const arr = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
  return {
    profile: typeof tools.profile === "string" && tools.profile ? tools.profile : null,
    alsoAllow: arr(tools.alsoAllow),
    deny: arr(tools.deny),
    allow: arr(tools.allow),
  };
}

/**
 * 写入工具策略。
 * @param policy profile 非空 → 写 tools.profile，删 tools.allow（预设模式）
 *               profile 空且 allow 非空 → 写 tools.allow（custom 白名单）
 *               allow 空 → 删 tools.allow（完全默认）
 * alsoAllow/deny 各自存在才写，空数组删除。
 */
export async function saveToolPolicy(
  tenantId: string,
  policy: ToolPolicy,
  restart: ConfigRestartMode,
): Promise<string> {
  const { config } = await loadTenantConfig(tenantId);
  const tools = (config.tools ??= {});
  const known = new Set<string>(TOOL_PROFILES.map((p) => p.id));
  if (policy.profile && !known.has(policy.profile)) {
    throw new Error(`未知工具预设 ${policy.profile}（可选 ${[...known, "custom"].join("/")}）`);
  }
  const clean = (a: string[]) => [...new Set(a.map((s) => s.trim()).filter(Boolean))];

  if (policy.profile) {
    tools.profile = policy.profile;
    delete tools.allow; // 预设模式：custom 白名单失效
  } else if (policy.allow.length) {
    delete tools.profile;
    tools.allow = clean(policy.allow);
  } else {
    delete tools.profile;
    delete tools.allow;
  }
  tools.alsoAllow = clean(policy.alsoAllow);
  if (!tools.alsoAllow.length) delete tools.alsoAllow;
  tools.deny = clean(policy.deny);
  if (!tools.deny.length) delete tools.deny;

  const status = await saveTenantConfig(tenantId, config, restart);
  return status;
}

/** 便捷：某租户当前工具策略 */
export async function getTenantToolPolicy(tenantId: string): Promise<ToolPolicy> {
  const { config } = await loadTenantConfig(tenantId);
  return getToolPolicy(config);
}
