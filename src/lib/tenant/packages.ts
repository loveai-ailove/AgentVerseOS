/**
 * 标准插件/技能包清单 + 批量下发（2026-12-01）
 *
 * 模型：
 *   oc_package          平台维护「所有租户该装哪些插件/技能」（统一管控）
 *   oc_package_install  租户 × 条目 的安装状态（installed | pending | failed）
 *
 * 下发语义（deliverPackages）：
 *   - 运行中租户：立即安装；插件整批装完只重启一次，技能无需重启
 *   - 休眠租户：只记 pending，等下次 ensureTenantFor 启动时由 fillPendingPackages 补装
 *   - 新建租户：state 卷为空，首次开通 / 启动后同样走 fillPendingPackages 自动装
 *   - 幂等：已 installed 且 spec 快照未变则跳过；spec 改了会自动重装
 *
 * 自带 bundled 插件/技能不在此处卸载，用「智能体配置 → 插件与技能」的模板开关统一停用。
 */
import { prisma } from "@/lib/prisma";
import { containerState, errMsg, resolveContainerName } from "./docker";
import { detectSource, installPluginRaw, installSkill, restartTenant } from "./clawhub";

export type PackageKind = "plugin" | "skill";

export interface PackageStats {
  installed: number;
  pending: number;
  failed: number;
}

export interface PackageRow {
  id: number;
  kind: PackageKind;
  spec: string;
  sourceType: string;
  displayName: string | null;
  version: string | null;
  note: string | null;
  enabled: boolean;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
  stats: PackageStats;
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
  const [rows, grouped, totalTenants] = await Promise.all([
    prisma.ocPackage.findMany({ orderBy: [{ kind: "asc" }, { id: "asc" }] }),
    prisma.ocPackageInstall.groupBy({ by: ["packageId", "status"], _count: { _all: true } }),
    prisma.tenant.count({ where: { status: "ACTIVE" } }),
  ]);
  const stat = new Map<number, PackageStats>();
  for (const g of grouped) {
    const s = stat.get(g.packageId) ?? { installed: 0, pending: 0, failed: 0 };
    if (g.status === "installed") s.installed += g._count._all;
    else if (g.status === "failed") s.failed += g._count._all;
    else s.pending += g._count._all;
    stat.set(g.packageId, s);
  }
  const items = rows.map((r) => ({
    ...r,
    kind: r.kind === "skill" ? ("skill" as const) : ("plugin" as const),
    stats: stat.get(r.id) ?? { installed: 0, pending: 0, failed: 0 },
  }));
  return { items, totalTenants };
}

export async function createPackage(input: {
  kind: unknown;
  spec: unknown;
  sourceType?: unknown;
  displayName?: unknown;
  version?: unknown;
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
      note: String(input.note || "").trim().slice(0, 500) || null,
      createdBy: input.createdBy ?? null,
    },
  });
  return { ...row, kind, stats: { installed: 0, pending: 0, failed: 0 } };
}

export async function updatePackage(
  id: number,
  patch: { enabled?: unknown; displayName?: unknown; note?: unknown; version?: unknown },
): Promise<PackageRow> {
  const data: Record<string, unknown> = {};
  if (patch.enabled !== undefined) data.enabled = Boolean(patch.enabled);
  if (patch.displayName !== undefined) data.displayName = String(patch.displayName || "").trim().slice(0, 191) || null;
  if (patch.version !== undefined) data.version = String(patch.version || "").trim().slice(0, 64) || null;
  if (patch.note !== undefined) data.note = String(patch.note || "").trim().slice(0, 500) || null;
  if (!Object.keys(data).length) throw new Error("没有要更新的字段");
  const row = await prisma.ocPackage.update({ where: { id }, data });
  return { ...row, kind: row.kind === "skill" ? "skill" : "plugin", stats: { installed: 0, pending: 0, failed: 0 } };
}

/** 删除清单条目（oc_package_install 随外键 CASCADE 一起删；已装到容器的产物保留） */
export async function deletePackage(id: number): Promise<void> {
  await prisma.ocPackage.delete({ where: { id } });
}

/** 导出标准清单 JSON（交付/备份载体；不含安装状态，新服务器下发时重建） */
export async function exportPackages(): Promise<{
  items: Array<{ kind: PackageKind; spec: string; sourceType: string; displayName: string | null; version: string | null; note: string | null; enabled: boolean }>;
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

/** 单条安装 + 落库（不重启） */
async function installOne(tenantId: string, p: { id: number; kind: string; spec: string }): Promise<{ ok: boolean; error?: string }> {
  const kind: PackageKind = p.kind === "skill" ? "skill" : "plugin";
  try {
    if (kind === "skill") await installSkill(tenantId, p.spec, { force: true });
    else await installPluginRaw(tenantId, p.spec, { force: true });
    await prisma.ocPackageInstall.upsert({
      where: { tenantId_packageId: { tenantId, packageId: p.id } },
      create: { tenantId, packageId: p.id, kind, spec: p.spec, status: "installed", installedAt: new Date() },
      update: { kind, spec: p.spec, status: "installed", error: null, installedAt: new Date() },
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

type PkgLike = { id: number; kind: string; spec: string };

/**
 * 对单个租户执行一批条目的安装判定。
 * recordPendingWhenStopped=true（手动下发）时休眠租户写 pending 待办；
 * false（启动补装，容器刚起来）只返回 pending 不写库。
 */
async function installForTenant(
  tenantId: string,
  pkgs: PkgLike[],
  opts: { recordPendingWhenStopped: boolean; force?: boolean },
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
  const todo: PkgLike[] = [];
  for (const p of pkgs) {
    const e = cur.get(p.id);
    // force=强制重装（技能包更新/上游新版本场景；2026-12-04）
    if (!opts.force && e?.status === "installed" && e.spec === p.spec) {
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
    todo.push(p);
  }
  if (!todo.length) return out;

  let pluginInstalled = false;
  for (const p of todo) {
    const r = await installOne(tenantId, p);
    if (r.ok) {
      out.push(base(p, "installed"));
      if (p.kind !== "skill") pluginInstalled = true;
    } else {
      out.push(base(p, "failed", r.error));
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
  const rows = await enqueue(tenantId, () => installForTenant(tenantId, pkgs, { recordPendingWhenStopped: false }));
  return {
    installed: rows.filter((r) => r.status === "installed").map((r) => r.spec),
    failed: rows.filter((r) => r.status === "failed").map((r) => ({ spec: r.spec, error: r.error })),
  };
}
