/**
 * 标准插件/技能包清单 + 批量下发（2026-12-01）
 *
 * 模型：
 *   oc_package          平台维护「所有租户该装哪些插件/技能」（统一管控）
 *   oc_package_install  租户 × 条目 的安装状态（installed | pending | failed | removed）
 *     removed = 管理员卸载过：启动补装/立即补装不再自动装回，重新「下发」才会再装
 *
 * 下发语义（deliverPackages）：
 *   - 运行中租户：立即安装；插件整批装完只重启一次，技能无需重启
 *   - 休眠租户：只记 pending，等下次 ensureTenantFor 启动时由 fillPendingPackages 补装
 *   - 新建租户：state 卷为空，首次开通 / 启动后同样走 fillPendingPackages 自动装
 *   - 幂等：已 installed 且 spec、版本快照都未变则跳过；清单改了 spec / 指定版本、自研技能包重新上传后会自动重装
 *
 * 版本锁定（2026-12-10）：
 *   - ClawHub 技能按清单指定的版本安装（--version），清单没填版本时装上游最新版；升级 = 改清单版本后下发
 *   - 自研技能以当前上传的包为准，按源目录内容指纹判断租户里是否为旧包
 *   - 清单页的「待更新 N」= 已安装但 spec / 版本快照与当前应装值不一致的租户数（下次下发或启动补装会自动重装）
 */
import { prisma } from "@/lib/prisma";
import { containerState, errMsg, resolveContainerName } from "./docker";
import { detectSource, installPluginRaw, installSkill, removeSkillDirs, restartTenant } from "./clawhub";
import { localSkillFingerprint } from "./local-skills";
import { readSkillRequirementsFile, sanitizeDeps } from "./skill-deps";

export type PackageKind = "plugin" | "skill";

export interface PackageStats {
  installed: number;
  pending: number;
  failed: number;
  /** 已安装但版本落后于清单的租户数 */
  outdated: number;
}

export interface PackageRow {
  id: number;
  kind: PackageKind;
  spec: string;
  sourceType: string;
  displayName: string | null;
  version: string | null;
  /** 技能依赖声明（requirements.txt 写法）；自研技能宿主目录有 requirements.txt 时以文件为准 */
  deps: string | null;
  note: string | null;
  enabled: boolean;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
  stats: PackageStats;
  /** 版本落后于清单的租户（stats.outdated > 0 时有值，仅启用中的租户） */
  outdatedTenants: string[];
}

export interface DeliverResultItem {
  tenantId: string;
  packageId: number;
  kind: PackageKind;
  spec: string;
  /** installed=本次装上 / pending=休眠记待办 / skipped=已是该版本 / failed=失败 */
  status: "installed" | "pending" | "skipped" | "failed";
  error?: string;
}

export function normalizeKind(v: unknown): PackageKind {
  return String(v || "").trim() === "skill" ? "skill" : "plugin";
}

/** spec 校验：去空白、不允许空格（CLI 按单个参数透传） */
export function sanitizeSpec(v: unknown): string {
  const s = String(v || "").trim();
  if (!s) throw new Error("缺少 spec");
  if (/\s/.test(s)) throw new Error("spec 不能包含空格");
  if (s.length > 255) throw new Error("spec 过长（≤255）");
  return s;
}

/** 同租户安装串行化（启动补装 / 手动下发 / 新建自动装可能并发） */
const tenantQueue = new Map<string, Promise<unknown>>();
function enqueue<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
  const prev = tenantQueue.get(tenantId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  tenantQueue.set(
    tenantId,
    next.catch(() => undefined),
  );
  return next;
}

/** 清单列表（含覆盖率统计） */
export async function listPackages(): Promise<{ items: PackageRow[]; totalTenants: number }> {
  const [rows, active] = await Promise.all([
    prisma.ocPackage.findMany({ orderBy: [{ kind: "asc" }, { id: "asc" }] }),
    prisma.tenant.findMany({ where: { status: "ACTIVE" }, select: { id: true } }),
  ]);
  const activeIds = active.map((t) => t.id);
  // 覆盖率只统计启用中的租户：已彻底清理/停用的租户留下的安装记录不计入（否则会出现「已装 4/3」）
  const grouped = activeIds.length
    ? await prisma.ocPackageInstall.groupBy({
        by: ["packageId", "status"],
        where: { tenantId: { in: activeIds } },
        _count: { _all: true },
      })
    : [];
  const stat = new Map<number, PackageStats>();
  for (const g of grouped) {
    const s = stat.get(g.packageId) ?? { installed: 0, pending: 0, failed: 0, outdated: 0 };
    if (g.status === "installed") s.installed += g._count._all;
    else if (g.status === "failed") s.failed += g._count._all;
    else if (g.status === "pending") s.pending += g._count._all;
    stat.set(g.packageId, s);
  }
  // 待更新：已安装、但 spec 或版本快照与当前应装值不一致（与下发 / 启动补装的跳过判断同一口径）
  const installedRows = activeIds.length
    ? await prisma.ocPackageInstall.findMany({
        where: { tenantId: { in: activeIds }, status: "installed" },
        select: { packageId: true, tenantId: true, spec: true, version: true, status: true },
      })
    : [];
  const outdatedTenants = new Map<number, string[]>();
  for (const r of rows) {
    const s = stat.get(r.id);
    if (!s) continue;
    const version = await targetVersion(r);
    const behind = installedRows.filter((e) => e.packageId === r.id && !isInstallCurrent(e, r.spec, version));
    s.outdated = behind.length;
    if (behind.length) outdatedTenants.set(r.id, behind.map((e) => e.tenantId));
  }
  const items = rows.map((r) => ({
    ...r,
    kind: r.kind === "skill" ? ("skill" as const) : ("plugin" as const),
    stats: stat.get(r.id) ?? { installed: 0, pending: 0, failed: 0, outdated: 0 },
    outdatedTenants: outdatedTenants.get(r.id) ?? [],
  }));
  return { items, totalTenants: activeIds.length };
}

export async function createPackage(input: {
  kind: unknown;
  spec: unknown;
  sourceType?: unknown;
  displayName?: unknown;
  version?: unknown;
  deps?: unknown;
  note?: unknown;
  createdBy?: string | null;
}): Promise<PackageRow> {
  const kind = normalizeKind(input.kind);
  const spec = sanitizeSpec(input.spec);
  const dup = await prisma.ocPackage.findUnique({ where: { kind_spec: { kind, spec } } });
  if (dup) throw new Error("该条目已在标准清单中");
  const sourceType = String(input.sourceType || "").trim() || detectSource(kind, spec);
  const row = await prisma.ocPackage.create({
    data: {
      kind,
      spec,
      sourceType,
      displayName: String(input.displayName || "").trim().slice(0, 191) || null,
      version: String(input.version || "").trim().slice(0, 64) || null,
      deps: kind === "skill" ? sanitizeDeps(input.deps) || null : null,
      note: String(input.note || "").trim().slice(0, 500) || null,
      createdBy: input.createdBy ?? null,
    },
  });
  return { ...row, kind, stats: { installed: 0, pending: 0, failed: 0, outdated: 0 }, outdatedTenants: [] };
}

export async function updatePackage(
  id: number,
  patch: { enabled?: unknown; displayName?: unknown; note?: unknown; version?: unknown; deps?: unknown },
): Promise<PackageRow> {
  const data: Record<string, unknown> = {};
  if (patch.enabled !== undefined) data.enabled = Boolean(patch.enabled);
  if (patch.displayName !== undefined) data.displayName = String(patch.displayName || "").trim().slice(0, 191) || null;
  if (patch.version !== undefined) data.version = String(patch.version || "").trim().slice(0, 64) || null;
  if (patch.note !== undefined) data.note = String(patch.note || "").trim().slice(0, 500) || null;
  if (patch.deps !== undefined) {
    const row = await prisma.ocPackage.findUnique({ where: { id } });
    if (row?.kind !== "skill") throw new Error("只有技能条目可以设置依赖声明");
    if (row.sourceType === "path" && readSkillRequirementsFile(specToSkillName(row.spec)) != null) {
      throw new Error("该自研技能的宿主目录里有 requirements.txt，以文件为准：请修改文件或重新上传技能包");
    }
    data.deps = sanitizeDeps(patch.deps) || null;
  }
  if (!Object.keys(data).length) throw new Error("没有要更新的字段");
  const row = await prisma.ocPackage.update({ where: { id }, data });
  return {
    ...row,
    kind: row.kind === "skill" ? "skill" : "plugin",
    stats: { installed: 0, pending: 0, failed: 0, outdated: 0 },
    outdatedTenants: [],
  };
}

/** 删除清单条目的结果 */
export interface DeletePackageResult {
  /** 技能：各租户的卸载结果（keepInstalled 或插件时为空数组） */
  uninstall: UninstallResultItem[];
  /** 无法按条目确定技能目录名等提示（此时只移除清单） */
  warning?: string;
}

/**
 * 删除清单条目（oc_package_install 随外键 CASCADE 一起删）。
 * 技能默认同时从全部租户卸载（删除技能目录，容器停止也能执行）；
 * keepInstalled=true 时只移除清单，租户里已装的技能保留。
 * 插件只移除清单：插件卸载依赖容器内的命令，请到具体租户的插件页操作。
 */
export async function deletePackage(
  id: number,
  opts: { keepInstalled?: boolean } = {},
): Promise<DeletePackageResult> {
  const row = await prisma.ocPackage.findUnique({ where: { id } });
  if (!row) throw new Error(`清单条目不存在：#${id}`);
  const uninstall: UninstallResultItem[] = [];
  let warning: string | undefined;
  if (row.kind === "skill" && !opts.keepInstalled) {
    const name = specToSkillName(row.spec);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(name)) {
      warning = `无法确定技能目录名，租户里的技能未卸载，如需卸载请用「按技能名卸载」：${row.spec}`;
    } else {
      // 卸载范围取全部租户（不限状态）：休眠/停用租户里的技能目录也一并清掉
      const tenants = await prisma.tenant.findMany({ select: { id: true }, orderBy: { id: "asc" } });
      for (const t of tenants) {
        const rows = await enqueue(t.id, async () => {
          try {
            const removed = await removeSkillDirs(t.id, name);
            return [
              {
                tenantId: t.id,
                name,
                status: removed.length ? ("uninstalled" as const) : ("absent" as const),
              },
            ];
          } catch (e) {
            return [{ tenantId: t.id, name, status: "failed" as const, error: errMsg(e).slice(0, 490) }];
          }
        });
        uninstall.push(...rows);
      }
    }
  }
  await prisma.ocPackage.delete({ where: { id } });
  return { uninstall, warning };
}

/** spec → 容器内的技能目录名：ClawHub 的 @owner/slug 取 slug，本地路径取最后一段 */
export function specToSkillName(spec: string): string {
  const s = String(spec || "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/^@[^/]+\//, "");
  return s.split("/").pop() || "";
}

export interface UninstallResultItem {
  tenantId: string;
  /** 技能目录名（容器内 workspace/skills/<name>） */
  name: string;
  /** uninstalled=本次删除 / absent=该租户本来就没装 / failed=失败 */
  status: "uninstalled" | "absent" | "failed";
  error?: string;
}

/**
 * 批量卸载技能：删除各租户 state 卷里的技能目录，容器停止也能直接执行。
 * - packageIds：标准清单里的技能条目
 * - names：按技能目录名卸载，用于已从标准清单删除、但租户里还留着的技能；
 *   名称与清单里某个技能条目对应时，按该条目处理
 * 卸载后安装记录标记为 removed：启动补装/立即补装不再自动装回，重新「下发」才会再装。
 * 仅支持技能；插件卸载依赖容器内的命令，请到具体租户的插件页操作。
 */
export async function uninstallPackages(input: {
  packageIds?: number[];
  names?: string[];
  targets: string[] | "all";
}): Promise<{ results: UninstallResultItem[]; tenants: number }> {
  const [skillPkgs, pluginPkgs] = await Promise.all([
    prisma.ocPackage.findMany({ where: { kind: "skill" }, orderBy: { id: "asc" } }),
    prisma.ocPackage.findMany({ where: { kind: "plugin" } }),
  ]);
  const byName = new Map(skillPkgs.map((p) => [specToSkillName(p.spec), p]));
  const items: Array<{ packageId: number | null; name: string; spec: string }> = [];
  for (const raw of input.packageIds || []) {
    const id = Number(raw);
    const p = skillPkgs.find((x) => x.id === id) || pluginPkgs.find((x) => x.id === id);
    if (!p) throw new Error(`清单条目不存在：#${id}`);
    if (p.kind !== "skill") throw new Error(`仅支持卸载技能，插件请到具体租户的插件页卸载：${p.spec}`);
    items.push({ packageId: p.id, name: specToSkillName(p.spec), spec: p.spec });
  }
  for (const raw of input.names || []) {
    const name = String(raw || "").trim();
    if (!name) continue;
    const p = byName.get(name);
    items.push(p ? { packageId: p.id, name, spec: p.spec } : { packageId: null, name, spec: name });
  }
  if (!items.length) throw new Error("请选择要卸载的技能");
  const uniq = new Map<string, { packageId: number | null; name: string; spec: string }>();
  for (const it of items) uniq.set(it.name, it);
  for (const it of uniq.values()) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(it.name)) {
      throw new Error(`无法确定技能目录名：${it.spec}（请改用「按技能名卸载」）`);
    }
  }

  const tenantIds =
    input.targets === "all"
      ? (await prisma.tenant.findMany({ where: { status: "ACTIVE" }, select: { id: true }, orderBy: { id: "asc" } })).map((t) => t.id)
      : (
          await prisma.tenant.findMany({
            where: { id: { in: [...new Set(input.targets.map((t) => String(t).trim()).filter(Boolean))] } },
            select: { id: true },
            orderBy: { id: "asc" },
          })
        ).map((t) => t.id);
  if (!tenantIds.length) throw new Error("没有可操作的租户");

  const results: UninstallResultItem[] = [];
  for (const tenantId of tenantIds) {
    const rows = await enqueue(tenantId, async () => {
      const out: UninstallResultItem[] = [];
      for (const it of uniq.values()) {
        try {
          const removed = await removeSkillDirs(tenantId, it.name);
          if (it.packageId !== null) {
            await prisma.ocPackageInstall.upsert({
              where: { tenantId_packageId: { tenantId, packageId: it.packageId } },
              create: { tenantId, packageId: it.packageId, kind: "skill", spec: it.spec, status: "removed" },
              update: { status: "removed", error: null },
            });
          }
          out.push({ tenantId, name: it.name, status: removed.length ? "uninstalled" : "absent" });
        } catch (e) {
          out.push({ tenantId, name: it.name, status: "failed", error: errMsg(e).slice(0, 490) });
        }
      }
      return out;
    });
    results.push(...rows);
  }
  return { results, tenants: tenantIds.length };
}

/** 导出标准清单 JSON（交付/备份载体；不含安装状态，新服务器下发时重建） */
export async function exportPackages(): Promise<{
  items: Array<{ kind: PackageKind; spec: string; sourceType: string; displayName: string | null; version: string | null; deps: string | null; note: string | null; enabled: boolean }>;
  exportedAt: string;
}> {
  const rows = await prisma.ocPackage.findMany({ orderBy: [{ kind: "asc" }, { id: "asc" }] });
  return {
    items: rows.map((r) => ({
      kind: r.kind === "skill" ? ("skill" as const) : ("plugin" as const),
      spec: r.spec,
      sourceType: r.sourceType,
      displayName: r.displayName,
      version: r.version,
      deps: r.deps,
      note: r.note,
      enabled: r.enabled,
    })),
    exportedAt: new Date().toISOString(),
  };
}

/** 导入标准清单 JSON：逐条建（kind+spec 查重跳过）；不触发下发，装到容器需另点「下发全部」 */
export async function importPackages(
  json: unknown,
  createdBy?: string | null,
): Promise<{ created: number; skipped: number; failed: Array<{ spec: string; error: string }> }> {
  if (json == null || typeof json !== "object") throw new Error("导入内容必须是 JSON 对象");
  const items = (json as Record<string, unknown>).items;
  if (!Array.isArray(items)) throw new Error("缺少 items 数组（清单内容）");
  let created = 0;
  let skipped = 0;
  const failed: Array<{ spec: string; error: string }> = [];
  for (const raw of items) {
    const spec = raw != null && typeof raw === "object" ? String((raw as Record<string, unknown>).spec ?? "") : "?";
    try {
      if (raw == null || typeof raw !== "object") throw new Error("条目必须是对象");
      const it = raw as Record<string, unknown>;
      const kind = normalizeKind(it.kind);
      const s = sanitizeSpec(it.spec);
      const dup = await prisma.ocPackage.findUnique({ where: { kind_spec: { kind, spec: s } } });
      if (dup) {
        skipped += 1;
        continue;
      }
      const row = await createPackage({
        kind,
        spec: s,
        sourceType: it.sourceType,
        displayName: it.displayName,
        version: it.version,
        deps: it.deps,
        note: it.note,
        createdBy: createdBy ?? null,
      });
      if (it.enabled === false) await updatePackage(row.id, { enabled: false });
      created += 1;
    } catch (e) {
      failed.push({ spec, error: errMsg(e).slice(0, 200) });
    }
  }
  return { created, skipped, failed };
}

/** 单条安装 + 落库（不重启）；version=本次应装的版本标识，装成功后记为安装记录的版本快照 */
async function installOne(
  tenantId: string,
  p: PkgLike,
  version: string | null,
): Promise<{ ok: boolean; error?: string }> {
  const kind: PackageKind = p.kind === "skill" ? "skill" : "plugin";
  try {
    // --version 只对 ClawHub 来源有效；自研技能的 version 是内容指纹，只用于比对，不传给 CLI
    if (kind === "skill") {
      await installSkill(tenantId, p.spec, { force: true, version: p.sourceType === "clawhub" ? (version ?? undefined) : undefined });
    } else await installPluginRaw(tenantId, p.spec, { force: true });
    await prisma.ocPackageInstall.upsert({
      where: { tenantId_packageId: { tenantId, packageId: p.id } },
      create: { tenantId, packageId: p.id, kind, spec: p.spec, version, status: "installed", installedAt: new Date() },
      update: { kind, spec: p.spec, version, status: "installed", error: null, installedAt: new Date() },
    });
    return { ok: true };
  } catch (e) {
    const msg = errMsg(e).slice(0, 490);
    await prisma.ocPackageInstall
      .upsert({
        where: { tenantId_packageId: { tenantId, packageId: p.id } },
        create: { tenantId, packageId: p.id, kind, spec: p.spec, status: "failed", error: msg },
        update: { kind, spec: p.spec, status: "failed", error: msg },
      })
      .catch(() => undefined);
    return { ok: false, error: msg };
  }
}

type PkgLike = { id: number; kind: string; spec: string; version: string | null; sourceType: string };

/**
 * 条目当前应装的版本标识（与安装记录里的版本快照比较，不一致则重装）：
 *   ClawHub 技能 = 清单指定的版本（空 = 不指定，装上游最新版）
 *   自研技能     = 源目录内容指纹（重新上传后变化）
 *   其余         = null，不参与判断（沿用只比 spec 的逻辑）
 */
export async function targetVersion(p: PkgLike): Promise<string | null> {
  if (p.kind !== "skill") return null;
  if (p.sourceType === "clawhub") return p.version;
  if (p.sourceType === "path") return localSkillFingerprint(specToSkillName(p.spec));
  return null;
}

/** 安装记录是否已经是当前应装的版本（已安装、spec 与版本快照都一致）；旧记录没有版本快照时返回 false，重装一次补上 */
export function isInstallCurrent(
  e: { status: string; spec: string; version: string | null } | undefined,
  spec: string,
  version: string | null,
): boolean {
  return e?.status === "installed" && e.spec === spec && e.version === version;
}

/**
 * 对单个租户执行一批条目的安装判定。
 * recordPendingWhenStopped=true（手动下发）时休眠租户写 pending 待办；
 * false（启动补装，容器刚起来）只返回 pending 不写库。
 * skipRemoved=true（启动补装/立即补装）时跳过已卸载（removed）的条目；手动下发不带该标记，重新下发即恢复安装。
 */
async function installForTenant(
  tenantId: string,
  pkgs: PkgLike[],
  opts: { recordPendingWhenStopped: boolean; force?: boolean; skipRemoved?: boolean },
): Promise<DeliverResultItem[]> {
  const t = await prisma.tenant.findUnique({ where: { id: tenantId } });
  const base = (p: PkgLike, status: DeliverResultItem["status"], error?: string): DeliverResultItem => ({
    tenantId,
    packageId: p.id,
    kind: p.kind === "skill" ? "skill" : "plugin",
    spec: p.spec,
    status,
    error,
  });
  if (!t) return pkgs.map((p) => base(p, "failed", "租户不存在"));

  const running = (await containerState(resolveContainerName(t))) === "running";
  const existing = await prisma.ocPackageInstall.findMany({
    where: { tenantId, packageId: { in: pkgs.map((p) => p.id) } },
  });
  const cur = new Map(existing.map((e) => [e.packageId, e]));

  const out: DeliverResultItem[] = [];
  const todo: Array<{ p: PkgLike; version: string | null }> = [];
  for (const p of pkgs) {
    const e = cur.get(p.id);
    // 已卸载的条目：补装不再自动装回（管理员重新「下发」才会再装）
    if (opts.skipRemoved && e?.status === "removed") {
      out.push(base(p, "skipped"));
      continue;
    }
    // 已装且版本快照一致则跳过；force=强制重装（兜底，版本或自研技能包变化不需要它，会自动重装）
    const version = await targetVersion(p);
    if (!opts.force && isInstallCurrent(e, p.spec, version)) {
      out.push(base(p, "skipped"));
      continue;
    }
    if (!running) {
      if (opts.recordPendingWhenStopped) {
        await prisma.ocPackageInstall.upsert({
          where: { tenantId_packageId: { tenantId, packageId: p.id } },
          create: { tenantId, packageId: p.id, kind: p.kind, spec: p.spec, status: "pending" },
          update: { kind: p.kind, spec: p.spec, status: "pending", error: null },
        });
      }
      out.push(base(p, "pending"));
      continue;
    }
    todo.push({ p, version });
  }
  if (!todo.length) return out;

  let pluginInstalled = false;
  for (const t of todo) {
    const r = await installOne(tenantId, t.p, t.version);
    if (r.ok) {
      out.push(base(t.p, "installed"));
      if (t.p.kind !== "skill") pluginInstalled = true;
    } else {
      out.push(base(t.p, "failed", r.error));
    }
  }
  // 插件安装需重启才加载；整批只重启一次
  if (pluginInstalled) {
    try {
      await restartTenant(tenantId);
    } catch (e) {
      const msg = `已安装但重启失败：${errMsg(e).slice(0, 300)}`;
      for (const item of out) if (item.status === "installed" && item.kind === "plugin") item.error = msg;
    }
  }
  return out;
}

/**
 * 批量下发：运行中立即装、休眠记 pending。
 * targets="all" → 全部 ACTIVE 租户。
 */
export async function deliverPackages(
  packageIds: number[],
  targets: string[] | "all",
  opts: { force?: boolean } = {},
): Promise<{ results: DeliverResultItem[]; tenants: number }> {
  const ids = [...new Set(packageIds.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))];
  if (!ids.length) throw new Error("请选择要下发的条目");
  const pkgs = await prisma.ocPackage.findMany({ where: { id: { in: ids } }, orderBy: [{ kind: "asc" }, { id: "asc" }] });
  if (!pkgs.length) throw new Error("清单条目不存在");
  const off = pkgs.filter((p) => !p.enabled);
  if (off.length) throw new Error(`条目已停用，不能下发：${off.map((p) => p.spec).join("、")}`);

  const tenantIds =
    targets === "all"
      ? (await prisma.tenant.findMany({ where: { status: "ACTIVE" }, select: { id: true }, orderBy: { id: "asc" } })).map((t) => t.id)
      : [...new Set(targets.map((t) => String(t).trim()).filter(Boolean))];
  if (!tenantIds.length) throw new Error("没有可下发的租户");

  const results: DeliverResultItem[] = [];
  for (const tenantId of tenantIds) {
    const rows = await enqueue(tenantId, () => installForTenant(tenantId, pkgs, { recordPendingWhenStopped: true, force: opts.force }));
    results.push(...rows);
  }
  return { results, tenants: tenantIds.length };
}

/**
 * 启动/开通后补装：按清单对齐该租户，装完插件重启一次。
 * 由 ensureTenantFor 在容器就绪后 fire-and-forget 调用（内部有串行队列）。
 */
export async function fillPendingPackages(tenantId: string): Promise<{
  installed: string[];
  failed: Array<{ spec: string; error?: string }>;
}> {
  const pkgs = await prisma.ocPackage.findMany({
    where: { enabled: true },
    orderBy: [{ kind: "asc" }, { id: "asc" }],
  });
  if (!pkgs.length) return { installed: [], failed: [] };
  const rows = await enqueue(tenantId, () => installForTenant(tenantId, pkgs, { recordPendingWhenStopped: false, skipRemoved: true }));
  return {
    installed: rows.filter((r) => r.status === "installed").map((r) => r.spec),
    failed: rows.filter((r) => r.status === "failed").map((r) => ({ spec: r.spec, error: r.error })),
  };
}
