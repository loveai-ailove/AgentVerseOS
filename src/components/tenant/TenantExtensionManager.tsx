"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Modal } from "@/components/ui/Modal";
import { Pagination } from "@/components/ui/Pagination";
import { adminFetch, downloadAdminJson, fmtBytes } from "@/lib/tenant/api-client";
import { ALL_TENANTS, templateTenant, type TenantOpt } from "./TenantSelector";
import { TenantToolsPanel } from "./TenantToolsPanel";
import { TenantSecretManager } from "./TenantSecretManager";

interface MissingInfo {
  bins?: string[];
  anyBins?: string[];
  env?: string[];
  config?: string[];
  os?: string[];
}
/** 技能声明全集（SKILL.md metadata.openclaw，2026-12-01） */
interface SkillDecl {
  name: string;
  filePath?: string;
  baseDir?: string;
  requires?: MissingInfo;
  primaryEnv?: string;
  homepage?: string;
  frontmatter?: string;
}
/** 插件声明的密钥字段（后端 listPluginSecretNeeds，5 分钟缓存） */
interface PluginSecretField {
  path: string;
  label?: string;
  help?: string;
  env: string;
}
interface Item {
  id?: string;
  name: string;
  description: string;
  version?: string;
  source?: string;
  trust?: string;
  emoji?: string;
  bundled?: boolean;
  eligible?: boolean;
  enabled: boolean;
  hasConfig?: boolean;
  /** 技能：apiKey 映射的 primaryEnv / 不可用原因（2026-12-01） */
  primaryEnv?: string;
  missing?: MissingInfo;
  homepage?: string;
}
interface HubItem {
  name: string;
  displayName: string;
  summary: string;
  version: string;
  owner: string;
  kind: "plugin" | "skill";
  spec: string;
}
/** 标准清单条目（oc_package + 安装覆盖率） */
interface PkgRow {
  id: number;
  kind: "plugin" | "skill";
  spec: string;
  sourceType: string;
  displayName: string | null;
  version: string | null;
  /** 技能依赖声明（requirements.txt 写法）；自研技能宿主目录有 requirements.txt 时以文件为准 */
  deps: string | null;
  note: string | null;
  enabled: boolean;
  createdBy: string | null;
  stats: { installed: number; pending: number; failed: number; outdated: number };
  /** 已安装但版本落后于清单的租户 */
  outdatedTenants: string[];
}
interface DeliverResult {
  status: "installed" | "pending" | "skipped" | "failed";
  tenantId: string;
  spec: string;
  kind: "plugin" | "skill";
  error?: string;
}
/** 批量卸载技能的结果（服务端 uninstallPackages） */
interface UninstallResult {
  tenantId: string;
  name: string;
  status: "uninstalled" | "absent" | "failed";
  error?: string;
}
/** 本地技能包（自研技能，2026-12-04） */
interface LocalSkillRow {
  slug: string;
  name?: string;
  version?: string;
  files: number;
  bytes: number;
  mtime: string;
  deps?: string;
}
/** 技能依赖总览（/api/admin/skill-deps，2026-12-11） */
interface DepsRelease {
  id: string;
  createdAt: string;
  status: "building" | "verified" | "failed";
  active: boolean;
  pythonVersion?: string;
  packages: number;
  sizeBytes: number;
  isolated: string[];
  error?: string;
  verifyProblems?: string[];
  migrated?: boolean;
}
interface DepsJob {
  id: string;
  status: "running" | "done" | "failed";
  startedAt: string;
  finishedAt?: string;
  lines: string[];
  error?: string;
  releaseId?: string;
}
interface DepsSkill {
  packageId: number;
  name: string;
  deps: string;
  source: "file" | "list";
  mode: "none" | "shared" | "isolated";
  state: "ok" | "stale" | "unbuilt";
  missing: string[];
}
interface DepsOverview {
  dir: string;
  base: string;
  settings: { indexUrl: string };
  active: string | null;
  releases: DepsRelease[];
  job: DepsJob | null;
  upToDate: boolean;
  changed: string[];
  skills: DepsSkill[];
  needsMigration: boolean;
  issues: string[];
}

const PAGE_SIZE = 10;

/** 点路径读写（插件 config 字段如 webSearch.apiKey） */
function readPath(obj: Record<string, any>, path: string): unknown {
  return path.split(".").reduce<any>((o, k) => (o && typeof o === "object" ? o[k] : undefined), obj);
}
function writePath(obj: Record<string, any>, path: string, value: unknown): void {
  const keys = path.split(".");
  let cur = obj;
  for (const k of keys.slice(0, -1)) {
    if (!cur[k] || typeof cur[k] !== "object") cur[k] = {};
    cur = cur[k];
  }
  cur[keys[keys.length - 1]] = value;
}

type Kind = "tools" | "plugins" | "skills";
type View = "installed" | "hub" | "secrets";

/** 当前模式由「智能体配置」页头选择器统一控制：ALL_TENANTS=模板修改模式，否则为具体租户 */
export function TenantExtensionManager({ tenant }: { tenant: string }) {
  const [tenants, setTenants] = useState<TenantOpt[]>([]);
  const [kind, setKind] = useState<Kind>("tools");
  const [view, setView] = useState<View>("installed");
  const [policyMap, setPolicyMap] = useState<Record<string, boolean>>({}); // 「所有租户」模式：当前 kind 的开关状态（读自模板）
  const [policyDirty, setPolicyDirty] = useState(false);
  const [policySaving, setPolicySaving] = useState(false);

  const [items, setItems] = useState<Item[]>([]);
  const [running, setRunning] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(false);
  const [starting, setStarting] = useState(false);
  const [q, setQ] = useState("");
  const [onlyDisabled, setOnlyDisabled] = useState(false);
  const [page, setPage] = useState(1);
  /** 每页条数（列表分页条可切） */
  const [pageSize, setPageSize] = useState(PAGE_SIZE);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState<string | null>(null);

  // 多选批量（2026-12-01）
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [batchBusy, setBatchBusy] = useState(false);

  // 广场
  const [hubQ, setHubQ] = useState("");
  const [hubItems, setHubItems] = useState<HubItem[]>([]);
  const [hubLoading, setHubLoading] = useState(false);
  const [hubSearched, setHubSearched] = useState(false);
  const [hubErr, setHubErr] = useState("");
  // 标准清单（平台统一管控，2026-12-01）
  const [pkgs, setPkgs] = useState<PkgRow[]>([]);
  const [pkgTotalTenants, setPkgTotalTenants] = useState(0);
  const [pkgLoading, setPkgLoading] = useState(false);
  const [pkgSelected, setPkgSelected] = useState<Set<number>>(new Set());
  const [pkgBusy, setPkgBusy] = useState<string | null>(null);
  const [pkgTarget, setPkgTarget] = useState<string>("all");
  const [pkgForce, setPkgForce] = useState(false);
  const pkgFileRef = useRef<HTMLInputElement>(null);
  const [pkgCustom, setPkgCustom] = useState("");
  const [deliverResult, setDeliverResult] = useState<{ summary: Record<string, number>; results: DeliverResult[]; depsNotices?: string[] } | null>(null);
  /** 卸载不在标准清单里的技能：技能目录名（逗号分隔） */
  const [pkgRemoveNames, setPkgRemoveNames] = useState("");
  const [uninstallResult, setUninstallResult] = useState<{ summary: Record<string, number>; results: UninstallResult[] } | null>(null);
  /** 删除技能条目的确认弹窗（默认同时从全部租户卸载）；插件删除仍用 confirm */
  const [pkgDeleteRow, setPkgDeleteRow] = useState<PkgRow | null>(null);
  const [pkgDeleteUninstall, setPkgDeleteUninstall] = useState(true);
  // 自研技能（local-skills，2026-12-04）
  const [localSkills, setLocalSkills] = useState<LocalSkillRow[]>([]);
  const [localSkillsDir, setLocalSkillsDir] = useState("");
  const [localBusy, setLocalBusy] = useState<string | null>(null);
  const localFileRef = useRef<HTMLInputElement>(null);
  // 技能依赖（版本化的公共依赖 + 技能专属依赖，2026-12-11）
  const [deps, setDeps] = useState<DepsOverview | null>(null);
  const [depsBusy, setDepsBusy] = useState<string | null>(null);
  const [depsBaseDraft, setDepsBaseDraft] = useState("");
  const [depsBaseDirty, setDepsBaseDirty] = useState(false);
  const [depsIndexDraft, setDepsIndexDraft] = useState("");
  const [depsEditor, setDepsEditor] = useState<PkgRow | null>(null);
  const [depsEditorText, setDepsEditorText] = useState("");
  const depsPollRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 配置编辑
  const [configItem, setConfigItem] = useState<Item | null>(null);
  const [configText, setConfigText] = useState("{}");
  const [configLoading, setConfigLoading] = useState(false);
  const [configSaving, setConfigSaving] = useState(false);
  const [configErr, setConfigErr] = useState("");
  /** 插件密钥字段表单（configUiHints.sensitive 自动识别，2026-12-01） */
  const [configMode, setConfigMode] = useState<"form" | "json">("form");
  const [pluginHints, setPluginHints] = useState<Record<string, { label?: string; help?: string; sensitive?: boolean; placeholder?: string }>>({});
  /** 插件元信息全文（hints + configJsonSchema），供「声明来源」展示 */
  const [pluginMeta, setPluginMeta] = useState<{ hints: Record<string, { label?: string; help?: string; sensitive?: boolean; placeholder?: string; advanced?: boolean }>; schema: unknown } | null>(null);
  /** 通配/数组类敏感字段（如 accounts.*.password）：不适合表单，提示走 JSON */
  const [pluginWildcard, setPluginWildcard] = useState<string[]>([]);
  const [pluginBound, setPluginBound] = useState<Record<string, string>>({});
  const [pluginValues, setPluginValues] = useState<Record<string, string>>({});
  /** 技能密钥绑定弹窗（2026-12-01） */
  const [secretItem, setSecretItem] = useState<Item | null>(null);
  const [secretInputs, setSecretInputs] = useState<Record<string, string>>({});
  const [secretKnown, setSecretKnown] = useState<Record<string, boolean>>({});
  const [secretSaving, setSecretSaving] = useState(false);
  const [secretErr, setSecretErr] = useState("");
  /** 技能声明（列表常显 + 投配置弹窗「声明来源」，2026-12-01） */
  const [decls, setDecls] = useState<Record<string, SkillDecl>>({});
  const [skillDecl, setSkillDecl] = useState<SkillDecl | null>(null);
  const [declOpen, setDeclOpen] = useState(false);
  /** 插件密钥需求（列表标记，不点进配置也能看到） */
  const [pluginSecrets, setPluginSecrets] = useState<Record<string, PluginSecretField[]>>({});
  /** 上述字段里尚未填写的（后端比对 openclaw.json；已启用且待配置的排最前） */
  const [pluginTodo, setPluginTodo] = useState<Record<string, string[]>>({});

  useEffect(() => {
    (async () => {
      try {
        const d = await adminFetch<{ tenants: TenantOpt[] }>("/api/admin/tenants");
        setTenants(d.tenants);
        // 默认保持「所有租户」（ALL_TENANTS）
      } catch (e) {
        setError((e as Error).message);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const isAll = tenant === ALL_TENANTS;
  const tpl = templateTenant(tenants);
  // 清单/开关/工具面板走 __all__（API 侧映射模板；清单由服务端挑运行中容器）；
  // 需要真实容器的操作（启动容器）用 cliTenant
  const effTenant = isAll ? ALL_TENANTS : tenant;
  const cliTenant = isAll ? tpl?.id ?? "" : tenant;

  const load = useCallback(async (id: string, k: Kind) => {
    if (!id || k === "tools") return;
    setLoading(true);
    setError("");
    setMsg("");
    try {
      // 技能：声明全集与清单并行请求（两个 docker exec 各 1~4s，串行会叠加）
      const declP = k === "skills"
        ? adminFetch<{ declarations: Record<string, SkillDecl> }>(
            `/api/admin/tenants/extensions?tenant=${encodeURIComponent(id)}&kind=skills&what=declarations`,
          ).catch(() => null)
        : Promise.resolve(null);
      const d = await adminFetch<{ running: boolean; items: Item[]; secrets?: Record<string, PluginSecretField[]>; todo?: Record<string, string[]> }>(
        `/api/admin/tenants/extensions?tenant=${encodeURIComponent(id)}&kind=${k}`,
      );
      setRunning(d.running);
      setItems(d.items);
      setPluginSecrets(k === "plugins" ? d.secrets || {} : {});
      setPluginTodo(k === "plugins" ? d.todo || {} : {});
      const dd = await declP;
      setDecls(dd?.declarations ?? {});
    } catch (e) {
      setError((e as Error).message);
      setRunning(null);
      setItems([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (view === "installed" && kind !== "tools") {
      void load(effTenant, kind);
    }
  }, [effTenant, kind, view, load]);

  // 「所有租户」模式：清单的 enabled 已由 API 覆盖为模板开关值（未入模板的条目保持清单实际值）
  useEffect(() => {
    if (!isAll || kind === "tools") return;
    const map: Record<string, boolean> = {};
    for (const it of items) {
      const id = kind === "skills" ? it.name : it.id || it.name;
      map[id] = it.enabled;
    }
    setPolicyMap(map);
  }, [isAll, kind, items]);

  // 切换租户/类型时清空广场结果与多选
  useEffect(() => {
    setHubItems([]);
    setHubSearched(false);
    setHubErr("");
    setSelected(new Set());
    setPkgSelected(new Set());
    setDeliverResult(null);
    setUninstallResult(null);
  }, [tenant, kind]);

  /** 批量开关：一次写配置 + 一次重启（模板模式只改本地开关图） */
  const bulkSet = async (enabled: boolean) => {
    if (!selected.size) return;
    const ids = [...selected];
    if (isAll) {
      setPolicyMap((prev) => {
        const next = { ...prev };
        for (const id of ids) next[id] = enabled;
        return next;
      });
      setPolicyDirty(true);
      setSelected(new Set());
      setMsg(`已把 ${ids.length} 项设为${enabled ? "启用" : "禁用"}（本地待保存），点「保存为统一模板」生效`);
      return;
    }
    setBatchBusy(true);
    setError("");
    setMsg("");
    try {
      const batch: Record<string, boolean> = {};
      for (const id of ids) batch[id] = enabled;
      const d = await adminFetch<{ status: string }>("/api/admin/tenants/extensions", {
        body: { tenant, kind, batch, restart: "if-running" },
      });
      setItems((prev) =>
        prev.map((x) => {
          const id = kind === "skills" ? x.name : x.id || x.name;
          return batch[id] !== undefined ? { ...x, enabled: batch[id] } : x;
        }),
      );
      setMsg(`批量完成：${ids.length} 项已${enabled ? "启用" : "禁用"}（一次写入、一次重启）：${d.status}`);
      setSelected(new Set());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBatchBusy(false);
    }
  };

  const toggle = async (item: Item) => {
    const id = kind === "skills" ? item.name : item.id || item.name;
    if (isAll) {
      // 「所有租户」模式：只改本地开关图，点「保存为统一模板」写入出厂模板
      const cur = policyMap[id] ?? item.enabled;
      setPolicyMap((prev) => ({ ...prev, [id]: !cur }));
      setPolicyDirty(true);
      setMsg(`「${item.name}」已${cur ? "设为禁用" : "设为启用"}（本地待保存），点「保存为统一模板」生效`);
      return;
    }
    setBusy(id);
    setError("");
    setMsg("");
    try {
      const d = await adminFetch<{ status?: string; failed?: Array<{ error: string }> }>(
        "/api/admin/tenants/extensions",
        { body: { tenant, kind, id, enabled: !item.enabled, restart: "if-running" } },
      );
      if (d.failed && d.failed.length) throw new Error(d.failed[0].error);
      setItems((prev) =>
        prev.map((x) => (kind === "skills" ? x.name : x.id || x.name) === id ? { ...x, enabled: !item.enabled } : x),
      );
      setMsg(`${kind === "skills" ? "技能" : "插件"} ${id} 已${item.enabled ? "禁用" : "启用"}，已保存`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const startContainer = async () => {
    setStarting(true);
    setError("");
    setMsg("启动容器中（首次可能需 1-2 分钟）…");
    try {
      const d = await adminFetch<{ status: string }>("/api/admin/tenants", {
        body: { tenantId: cliTenant, action: "start" },
      });
      setMsg(`容器操作结果：${d.status}，重新加载清单…`);
      await load(effTenant, kind);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setStarting(false);
    }
  };

  const bulkApply = async (item: Item) => {
    if (!confirm(`将 ${kind === "skills" ? "技能" : "插件"} ${item.name} 设为「${item.enabled ? "禁用" : "启用"}」并应用到全部 ${tenants.length} 个租户？`)) return;
    const id = kind === "skills" ? item.name : item.id || item.name;
    setBusy(id);
    setError("");
    setMsg("");
    try {
      // 单租户页「全部应用」仍走统一策略（直改全部容器；同步页可反向对账）
      const map: Record<string, boolean> = {};
      for (const it of items) {
        const iid = kind === "skills" ? it.name : it.id || it.name;
        map[iid] = it.enabled;
      }
      map[id] = !item.enabled;
      const d = await doPostPolicy(map);
      setMsg(
        `批量完成：成功 ${d.applied.length}，失败 ${d.failed.length}` +
          (d.failed.length ? `（${d.failed.map((f) => `${f.id}: ${f.error}`).join("；")}` : ""),
      );
      setItems((prev) =>
        prev.map((x) => (kind === "skills" ? x.name : x.id || x.name) === id ? { ...x, enabled: !item.enabled } : x),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  // 单租户页「全部应用」：把当前 kind 的完整开关图写入统一策略并直改全部容器
  const doPostPolicy = async (map: Record<string, boolean>): Promise<{ applied: string[]; failed: Array<{ id: string; error: string }> }> => {
    const seedId = templateTenant(tenants)?.id ?? "";
    const p = await adminFetch<{ policy: Record<string, any> | null }>("/api/admin/tenants/policy");
    const ex = (p.policy ?? {}) as Record<string, any>;
    const policy = {
      toolPolicy: ex.toolPolicy ?? { profile: null, alsoAllow: [], deny: [], allow: [] },
      webSearchEnabled: ex.webSearchEnabled ?? null,
      webFetchEnabled: ex.webFetchEnabled ?? null,
      plugins: kind === "plugins" ? map : ((ex.plugins ?? {}) as Record<string, boolean>),
      skills: kind === "skills" ? map : ((ex.skills ?? {}) as Record<string, boolean>),
      mcp: (ex.mcp ?? {}) as Record<string, any>,
    };
    return adminFetch<{ applied: string[]; failed: Array<{ id: string; error: string }> }>(
      "/api/admin/tenants/policy",
      {
        body: { policy, seedFrom: seedId, tenantIds: [], restart: "if-running" },
      },
    );
  };

  // 「所有租户」模式：开关图写入出厂模板（覆盖保存，不碰容器）
  const savePolicy = async () => {
    if (
      !confirm(
        `将把${kind === "plugins" ? "插件" : "技能"}开关（${Object.keys(policyMap).length} 项）保存并覆盖统一模板？\n保存后到「配置同步」页下发到全部租户。`,
      )
    )
      return;
    setPolicySaving(true);
    setError("");
    setMsg("");
    try {
      const d = await adminFetch<{ status: string; template?: { name: string } }>(
        "/api/admin/tenants/extensions",
        { body: { tenant: ALL_TENANTS, kind: kind === "skills" ? "skills" : "plugins", entries: policyMap } },
      );
      setPolicyDirty(false);
      setMsg(
        d.template
          ? `已保存到模板 ${d.template.name}（未下发，请到「配置同步」页执行同步）`
          : `已保存：${d.status}`,
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPolicySaving(false);
    }
  };

  // ---------- 广场 ----------
  const searchHub = async (qq?: string) => {
    const query = (qq ?? hubQ).trim();
    setHubLoading(true);
    setHubErr("");
    setHubSearched(true);
    try {
      const d = await adminFetch<{ items: HubItem[]; running?: boolean; error?: string }>(
        `/api/admin/tenants/hub?tenant=${encodeURIComponent(effTenant)}&kind=${kind === "skills" ? "skills" : "plugins"}${query ? `&q=${encodeURIComponent(query)}` : ""}`,
      );
      if (d.running === false) throw new Error("CONTAINER_NOT_RUNNING");
      if (d.error) throw new Error(d.error);
      setHubItems(d.items || []);
    } catch (e) {
      const m = (e as Error).message;
      if (m === "CONTAINER_NOT_RUNNING") {
        setHubErr("容器当前休眠，广场搜索需要容器在线。请先在「容器列表」启动该容器。");
      } else {
        setHubErr(m);
      }
      setHubItems([]);
    } finally {
      setHubLoading(false);
    }
  };

  /** 直接安装一个 spec 到当前租户（广场搜索结果 / 自定义来源共用） */
  const installSpecToTenant = async (spec: string, label?: string) => {
    if (!confirm(`从外部源安装${kind === "skills" ? "技能" : "插件"} ${label || spec}（${spec}）到 ${effTenant}？\n${kind === "skills" ? "技能安装后即时生效。" : "插件安装后会重启容器生效。"}\n非 ClawHub 源（npm:/git:/本地路径）会自动加 --force 确认。`)) return;
    setBusy("hub:" + spec);
    setError("");
    setMsg(`正在安装 ${label || spec} …（安装+校验可能需要 1-2 分钟）`);
    try {
      await adminFetch("/api/admin/tenants/hub", {
        body: { tenant: effTenant, action: "install", kind: kind === "skills" ? "skills" : "plugins", spec },
      });
      setMsg(`${kind === "skills" ? "技能" : "插件"} ${label || spec} 安装完成`);
      await load(effTenant, kind);
    } catch (e) {
      setMsg("");
      setError(`安装失败：${(e as Error).message}`);
    } finally {
      setBusy(null);
    }
  };

  const installFromHub = async (item: HubItem) => installSpecToTenant(item.spec, item.displayName);

  // ---------- 标准清单（统一管控） ----------
  const loadPackages = useCallback(async () => {
    setPkgLoading(true);
    try {
      const d = await adminFetch<{ items: PkgRow[]; totalTenants: number }>("/api/admin/packages");
      setPkgs(d.items || []);
      setPkgTotalTenants(d.totalTenants || 0);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPkgLoading(false);
    }
  }, []);

  const pkgKind: "plugin" | "skill" = kind === "skills" ? "skill" : "plugin";
  const pkgList = pkgs.filter((p) => p.kind === pkgKind);

  useEffect(() => {
    if (view === "hub" && isAll) void loadPackages();
  }, [view, isAll, loadPackages]);

  /** 加入标准清单（不是立即安装） */
  const addToPackage = async (specRaw: string, displayName?: string, version?: string, deps?: string) => {
    const spec = specRaw.trim();
    if (!spec) return;
    setPkgBusy("add:" + spec);
    setError("");
    setMsg("");
    try {
      await adminFetch("/api/admin/packages", {
        body: { action: "create", kind: pkgKind, spec, displayName, version, deps },
      });
      setPkgCustom("");
      await loadPackages();
      setMsg(`已加入标准清单：${spec}（选中后下发：运行中租户立即安装，休眠租户记待办）`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPkgBusy(null);
    }
  };

  const setPkgEnabled = async (row: PkgRow, enabled: boolean) => {
    setPkgBusy("toggle:" + row.id);
    setError("");
    setMsg("");
    try {
      await adminFetch("/api/admin/packages", { body: { action: "update", id: row.id, enabled } });
      setPkgs((prev) => prev.map((p) => (p.id === row.id ? { ...p, enabled } : p)));
      setMsg(`条目 ${row.spec} 已${enabled ? "启用" : "停用"}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPkgBusy(null);
    }
  };

  /** 改 ClawHub 技能的指定版本（仅 ClawHub 来源支持）；改完要点「下发」，各租户才更新到该版本 */
  const changePkgVersion = async (row: PkgRow) => {
    const input = prompt(
      `设置 ${row.spec} 的指定版本\n当前：${row.version ? `v${row.version}` : "未指定（安装上游最新版）"}\n\n填版本号（如 2.2.8）；留空 = 不指定版本、安装上游最新版。\n修改后请点「下发」，各租户才会更新到该版本。`,
      row.version || "",
    );
    if (input === null) return;
    const version = input.trim();
    if (/\s/.test(version) || version.length > 64) {
      setError("版本号不能含空格，且不超过 64 个字符");
      return;
    }
    if (version === (row.version || "")) return;
    setPkgBusy("version:" + row.id);
    setError("");
    setMsg("");
    try {
      await adminFetch("/api/admin/packages", { body: { action: "update", id: row.id, version } });
      await loadPackages();
      setMsg(`已把 ${row.spec} 的指定版本改为 ${version ? `v${version}` : "不指定（上游最新）"}；点「下发」后各租户更新到该版本`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPkgBusy(null);
    }
  };

  /** 点「删除」：技能弹确认框（默认同时从全部租户卸载）；插件只移除清单 */
  const askRemoveFromPackage = (row: PkgRow) => {
    if (row.kind === "skill") {
      setPkgDeleteUninstall(true);
      setPkgDeleteRow(row);
      return;
    }
    if (!confirm(`从标准清单删除插件 ${row.spec}？\n只移除清单条目，租户里已装的插件不会被卸载；需要卸载请到具体租户的插件页操作。`)) return;
    void removeFromPackage(row, true);
  };

  /** keepInstalled=true：仅移除清单，租户里已装的技能保留（插件固定如此） */
  const removeFromPackage = async (row: PkgRow, keepInstalled: boolean) => {
    setPkgBusy("del:" + row.id);
    setError("");
    setMsg("");
    try {
      const d = await adminFetch<{ summary: Record<string, number>; results: UninstallResult[]; warning?: string }>("/api/admin/packages", {
        body: { action: "delete", id: row.id, keepInstalled },
      });
      setPkgDeleteRow(null);
      setPkgSelected((prev) => {
        const n = new Set(prev);
        n.delete(row.id);
        return n;
      });
      await loadPackages();
      if (keepInstalled) {
        setMsg(`已从标准清单移除 ${row.spec}（租户里已装的${row.kind === "skill" ? "技能" : "插件"}保留）`);
      } else {
        setUninstallResult({ summary: d.summary || {}, results: d.results || [] });
        setMsg(
          `已删除 ${row.spec}：已从标准清单移除，并从全部租户卸载（删除 ${d.summary?.uninstalled ?? 0} 个，本来未装 ${d.summary?.absent ?? 0} 个，失败 ${d.summary?.failed ?? 0} 个）` +
            (d.warning ? `；${d.warning}` : ""),
        );
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPkgBusy(null);
    }
  };

  /** 下发选中条目：全部租户 或 指定租户 */
  const deliverSelected = async () => {
    const ids = [...pkgSelected];
    if (!ids.length) return;
    const tgt = pkgTarget === "all" ? `全部 ${pkgTotalTenants} 个租户` : pkgTarget;
    if (!confirm(`将 ${ids.length} 项${pkgKind === "skill" ? "技能" : "插件"} 下发到 ${tgt}？\n运行中租户立即安装（插件整批重启一次），休眠租户记为待办、下次启动自动补装。${pkgForce ? "\n已勾选「强制」：已装条目也会重装（一般用不到：清单改了版本、自研技能包有更新时会自动重装）。" : "\n（未勾「强制」：已装且与清单版本一致的条目会跳过；清单改了版本、自研技能包有更新的会自动重装）"}`)) return;
    setPkgBusy("deliver");
    setError("");
    setMsg("正在下发…（逐个租户串行安装，可能需要 1-3 分钟）");
    setDeliverResult(null);
    try {
      const d = await adminFetch<{ summary: Record<string, number>; results: DeliverResult[]; depsNotices?: string[] }>("/api/admin/packages", {
        body: { action: "deliver", ids, targets: pkgTarget === "all" ? "all" : [pkgTarget], force: pkgForce },
      });
      setDeliverResult({ summary: d.summary || {}, results: d.results || [], depsNotices: d.depsNotices });
      setMsg(
        `下发完成：安装 ${d.summary?.installed ?? 0}，待办 ${d.summary?.pending ?? 0}，已是最新 ${d.summary?.skipped ?? 0}，失败 ${d.summary?.failed ?? 0}` +
          (d.depsNotices?.length ? `。依赖提示 ${d.depsNotices.length} 条（见下方结果）` : ""),
      );
      setPkgSelected(new Set());
      await loadPackages();
    } catch (e) {
      setMsg("");
      setError((e as Error).message);
    } finally {
      setPkgBusy(null);
    }
  };

  /** 批量卸载技能：names 为空时卸载清单里选中的条目；否则按技能目录名卸载（清单外技能）。容器停止也能执行 */
  const uninstallSkills = async (names: string[]) => {
    const ids = names.length ? [] : [...pkgSelected];
    const labels = names.length
      ? names
      : pkgList.filter((p) => ids.includes(p.id)).map((p) => p.displayName || p.spec);
    if (!labels.length) return;
    const tgt = pkgTarget === "all" ? `全部 ${pkgTotalTenants} 个租户` : pkgTarget;
    if (!confirm(`从 ${tgt} 卸载以下 ${labels.length} 个技能？\n${labels.join("、")}\n\n将删除租户里的技能目录（不可恢复），容器停止时也会立即执行。\n清单里的条目卸载后不会再自动补装，需要时重新「下发」。`)) return;
    setPkgBusy("uninstall");
    setError("");
    setMsg("");
    setUninstallResult(null);
    try {
      const d = await adminFetch<{ summary: Record<string, number>; results: UninstallResult[] }>("/api/admin/packages", {
        body: { action: "uninstall", ids, names, targets: pkgTarget === "all" ? "all" : [pkgTarget] },
      });
      setUninstallResult({ summary: d.summary || {}, results: d.results || [] });
      setMsg(
        `卸载完成：删除 ${d.summary?.uninstalled ?? 0}，本来未装 ${d.summary?.absent ?? 0}，失败 ${d.summary?.failed ?? 0}`,
      );
      setPkgSelected(new Set());
      setPkgRemoveNames("");
      await loadPackages();
    } catch (e) {
      setMsg("");
      setError(`卸载失败：${(e as Error).message}`);
    } finally {
      setPkgBusy(null);
    }
  };

  /** 运维兜底：立即对齐目标租户清单（等价于启动时补装） */
  const fillTargetTenant = async () => {
    if (pkgTarget === "all") return;
    setPkgBusy("fill");
    setError("");
    setMsg(`正在对齐 ${pkgTarget} 的清单…`);
    try {
      const d = await adminFetch<{ installed: string[]; failed: Array<{ spec: string; error?: string }> }>(
        "/api/admin/packages",
        { body: { action: "fill", tenant: pkgTarget } },
      );
      setMsg(
        `补装完成：新装 ${d.installed?.length ?? 0}，失败 ${d.failed?.length ?? 0}` +
          (d.failed?.length ? `（${d.failed.map((f) => f.spec).join("、")}）` : ""),
      );
      await loadPackages();
    } catch (e) {
      setMsg("");
      setError((e as Error).message);
    } finally {
      setPkgBusy(null);
    }
  };

  /** 导出标准清单 JSON（交付/备份；不含安装状态，新服务器下发时重建） */
  const exportPackagesJson = async () => {
    setPkgBusy("export");
    setError("");
    try {
      await downloadAdminJson("/api/admin/packages?export=1", "packages.json");
      setMsg("标准清单已导出 packages.json（新服务器导入后选中条目下发，重建安装状态）");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPkgBusy(null);
    }
  };

  /** 导入标准清单 JSON：逐条建（查重跳过），不触发下发 */
  const importPackagesJson = async (file: File) => {
    setPkgBusy("import");
    setError("");
    setMsg("");
    try {
      const json = JSON.parse(await file.text()) as { items?: unknown };
      const d = await adminFetch<{ created: number; skipped: number; failed: Array<{ spec: string; error: string }> }>(
        "/api/admin/packages",
        { body: { action: "import", items: json.items } },
      );
      await loadPackages();
      setMsg(
        `清单导入完成：新增 ${d.created}，查重跳过 ${d.skipped}，失败 ${d.failed.length}` +
          (d.failed.length ? `（${d.failed.map((f) => `${f.spec}: ${f.error}`).join("；")}）` : "") +
          "。选中条目后点「下发选中」安装到租户。",
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPkgBusy(null);
    }
  };

  // ---------- 技能依赖 ----------
  const loadDeps = useCallback(async () => {
    const d = await adminFetch<DepsOverview>("/api/admin/skill-deps");
    setDeps(d);
    if (!depsBaseDirty) setDepsBaseDraft(d.base);
    setDepsIndexDraft((prev) => prev || d.settings.indexUrl);
    if (depsPollRef.current) clearTimeout(depsPollRef.current);
    // 生成任务在后台执行：进行中时每 3 秒刷新一次进度
    if (d.job?.status === "running") depsPollRef.current = setTimeout(() => void loadDeps(), 3000);
  }, [depsBaseDirty]);

  useEffect(() => {
    if (view === "hub" && isAll && kind === "skills") void loadDeps().catch((e) => setError((e as Error).message));
    return () => {
      if (depsPollRef.current) clearTimeout(depsPollRef.current);
    };
  }, [view, isAll, kind, loadDeps]);

  const depsAction = async (action: string, body: Record<string, unknown> = {}): Promise<boolean> => {
    setDepsBusy(action + (body.id ? ":" + String(body.id) : ""));
    setError("");
    setMsg("");
    try {
      await adminFetch("/api/admin/skill-deps", { body: { action, ...body } });
      await loadDeps();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setDepsBusy(null);
    }
  };

  const saveDepsBase = async () => {
    if (await depsAction("saveBase", { base: depsBaseDraft })) {
      setDepsBaseDirty(false);
      setMsg("基础依赖清单已保存；点「生成新版本」并校验通过后才对各租户生效");
    }
  };

  const openDepsEditor = (row: PkgRow) => {
    setDepsEditor(row);
    setDepsEditorText(row.deps || "");
  };

  /** 打开中的依赖声明弹窗是否以技能包里的 requirements.txt 为准（是则只读） */
  const depsEditorFileSourced = !!depsEditor && deps?.skills.find((x) => x.packageId === depsEditor.id)?.source === "file";

  const saveDepsEditor = async () => {
    const row = depsEditor;
    if (!row) return;
    setPkgBusy("deps:" + row.id);
    setError("");
    setMsg("");
    try {
      await adminFetch("/api/admin/packages", { body: { action: "update", id: row.id, deps: depsEditorText } });
      setDepsEditor(null);
      await loadPackages();
      await loadDeps();
      setMsg(`已保存 ${row.spec} 的依赖声明；到「技能依赖」点「生成新版本」后生效`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPkgBusy(null);
    }
  };

  /** 标准清单里的依赖状态标记 */
  const depsBadge = (p: PkgRow) => {
    const s = deps?.skills.find((x) => x.packageId === p.id);
    if (!s) return <span className="text-xs text-gray-400">无</span>;
    const detail = s.missing.length ? `缺少：${s.missing.join("、")}` : s.deps.split("\n").join("、");
    if (s.state !== "ok") {
      return (
        <span className="cursor-help rounded bg-amber-50 px-1.5 py-0.5 text-xs text-amber-600" title={detail}>
          {s.state === "unbuilt" ? "未生成" : "待生成"}
          {s.missing.length ? `（缺 ${s.missing.length}）` : ""}
        </span>
      );
    }
    return s.mode === "isolated" ? (
      <span className="cursor-help rounded bg-orange-50 px-1.5 py-0.5 text-xs text-orange-600" title={`与公共依赖版本冲突，使用专属依赖。${detail}`}>
        独立环境
      </span>
    ) : (
      <span className="cursor-help rounded bg-emerald-50 px-1.5 py-0.5 text-xs text-emerald-600" title={detail}>
        公共依赖
      </span>
    );
  };

  // ---------- 自研技能（local-skills，2026-12-04） ----------
  const loadLocalSkills = useCallback(async () => {
    try {
      const d = await adminFetch<{ items: LocalSkillRow[]; dir: string }>("/api/admin/local-skills");
      setLocalSkills(d.items || []);
      setLocalSkillsDir(d.dir || "");
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    if (view === "hub" && isAll && kind === "skills") void loadLocalSkills();
  }, [view, isAll, kind, loadLocalSkills]);

  const uploadLocalSkill = async (file: File) => {
    setLocalBusy("upload");
    setError("");
    setMsg("");
    try {
      const fd = new FormData();
      fd.append("file", file);
      const r = await fetch("/api/admin/local-skills", { method: "POST", body: fd });
      const d = (await r.json().catch(() => ({}))) as { slug?: string; version?: string; files?: number; error?: string; deps?: string; depsIssues?: string[] };
      if (!r.ok || !d.slug) throw new Error(d.error || `HTTP ${r.status}`);
      await loadLocalSkills();
      setMsg(
        `自研技能 ${d.slug} 导入完成（${d.files ?? 0} 文件${d.version ? `，v${d.version}` : ""}）。` +
          `容器挂载路径 /opt/local-skills/${d.slug}：新技能点下方「加入标准清单」再选中下发；已在清单里的技能直接选中下发即可更新到各租户（不用勾「强制」）。` +
          (d.deps
            ? ` 依赖声明（${d.deps.split("\n").length} 行）已随技能包读入；该技能的依赖状态见「技能依赖」面板，缺依赖时在那里点「生成新版本」。`
            : "") +
          (d.depsIssues?.length ? ` 注意：${d.depsIssues.join("；")}` : ""),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLocalBusy(null);
    }
  };

  const addLocalToPackage = (s: LocalSkillRow) => {
    void addToPackage(`/opt/local-skills/${s.slug}`, s.name || s.slug, s.version, s.deps);
  };

  const removeLocalSkillRow = async (s: LocalSkillRow) => {
    if (!confirm(`删除自研技能 ${s.slug}？\n宿主 <local-skills>/${s.slug} 的文件会被删除（不可恢复）；标准清单条目和已装到容器的副本不受影响，需自行清理。`)) return;
    setLocalBusy("del:" + s.slug);
    setError("");
    setMsg("");
    try {
      await adminFetch("/api/admin/local-skills", { body: { action: "remove", slug: s.slug } });
      await loadLocalSkills();
      setMsg(`自研技能 ${s.slug} 已删除（宿主文件）`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLocalBusy(null);
    }
  };

  const uninstall = async (item: Item) => {
    const id = kind === "skills" ? item.name : item.id || item.name;
    if (!confirm(`从 ${tenant} 卸载${kind === "skills" ? "技能" : "插件"} ${item.name}（${id}）？\n${kind === "skills" ? "将删除容器内的技能目录（不可恢复）。" : "插件卸载后会重启容器。"}`)) return;
    setBusy("un:" + id);
    setError("");
    setMsg(`正在卸载 ${item.name} …`);
    try {
      await adminFetch("/api/admin/tenants/hub", {
        body: { tenant: effTenant, action: "uninstall", kind: kind === "skills" ? "skills" : "plugins", id },
      });
      setMsg(`${kind === "skills" ? "技能" : "插件"} ${item.name} 已卸载`);
      setItems((prev) => prev.filter((x) => (kind === "skills" ? x.name : x.id || x.name) !== id));
    } catch (e) {
      setMsg("");
      setError(`卸载失败：${(e as Error).message}`);
    } finally {
      setBusy(null);
    }
  };

  // ---------- 配置编辑 ----------
  /** 技能需要的环境变量名：CLI 缺什么 + primaryEnv */
  const needEnvs = (it: Item): string[] => {
    const s = new Set<string>();
    for (const e of it.missing?.env || []) s.add(e);
    if (it.primaryEnv) s.add(it.primaryEnv);
    return [...s];
  };

  /** 插件敏感字段默认 env 名：优先取 help 里的 fallback 变量名 */
  const guessEnvName = (pluginId: string, path: string, help?: string): string => {
    const afterFallback = (help || "").split(/fallback:/i)[1] || "";
    const m = /([A-Z][A-Z0-9_]{2,})/.exec(afterFallback) || /([A-Z][A-Z0-9_]{3,}(?:_API_KEY|_KEY|_TOKEN))/.exec(help || "");
    if (m) return m[1];
    const last = path.split(".").pop() || "API_KEY";
    return `OC_PLUGIN_${pluginId.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_${last.replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase()}`;
  };

  /**
   * 打开配置：技能 = skills.entries（JSON）；插件 = 密钥字段表单（configUiHints.sensitive 自动识别）+ JSON 备选
   */
  const openConfig = async (item: Item) => {
    const id = kind === "skills" ? item.name : item.id || item.name;
    setConfigItem(item);
    setConfigLoading(true);
    setConfigErr("");
    setConfigText("{}");
    setPluginHints({});
    setPluginMeta(null);
    setPluginWildcard([]);
    setPluginValues({});
    setPluginBound({});
    setSkillDecl(null);
    setDeclOpen(false);
    setConfigMode(kind === "plugins" ? "form" : "json");
    try {
      const base = `/api/admin/tenants/extensions?tenant=${encodeURIComponent(effTenant)}&kind=${kind === "skills" ? "skills" : "plugins"}&id=${encodeURIComponent(id)}`;
      const d = await adminFetch<{ config: Record<string, unknown> }>(`${base}&what=config`);
      const cfg = d.config ?? {};
      setConfigText(JSON.stringify(cfg, null, 2));
      if (kind === "skills") {
        // 声明来源（SKILL.md 的 metadata.openclaw），拿不到不阻塞配置编辑
        try {
          const dd = await adminFetch<{ declaration: SkillDecl }>(`${base}&what=declaration`);
          setSkillDecl(dd.declaration);
        } catch {
          setSkillDecl(decls[id] ?? null);
        }
      }
      if (kind === "plugins") {
        try {
          const m = await adminFetch<{ meta: { hints: Record<string, { label?: string; help?: string; sensitive?: boolean; placeholder?: string; advanced?: boolean }>; schema: unknown } }>(`${base}&what=meta`);
          setPluginMeta({ hints: m.meta?.hints || {}, schema: m.meta?.schema ?? null });
          const sens: Record<string, { label?: string; help?: string; sensitive?: boolean; placeholder?: string }> = {};
          const wild: string[] = [];
          for (const [k, v] of Object.entries(m.meta?.hints || {})) {
            if (!v?.sensitive) continue;
            if (k.includes("*")) wild.push(k); // 数组/通配字段无法按点路径写入，交给 JSON 编辑器
            else sens[k] = v;
          }
          setPluginHints(sens);
          setPluginWildcard(wild);
          const bound: Record<string, string> = {};
          for (const k of Object.keys(sens)) {
            const v = readPath(cfg, k);
            if (typeof v === "string" && /^\$\{[A-Z][A-Z0-9_]*\}$/.test(v.trim())) bound[k] = v.trim();
          }
          setPluginBound(bound);
          if (!Object.keys(sens).length) setConfigMode("json");
        } catch {
          setConfigMode("json"); // 容器离线或插件无 hints → 退回 JSON 全文
        }
      }
    } catch (e) {
      setConfigErr((e as Error).message);
    } finally {
      setConfigLoading(false);
    }
  };

  /** 插件密钥表单保存：新值 → 凭据库（加密）+ 配置只写 ${NAME} 引用 → 重建容器注入 env */
  const savePluginSecrets = async () => {
    if (!configItem) return;
    const id = configItem.id || configItem.name;
    setConfigSaving(true);
    setConfigErr("");
    try {
      // 重新拉一次最新 config，避免覆盖其他管理员的改动
      const d = await adminFetch<{ config: Record<string, unknown> }>(
        `/api/admin/tenants/extensions?tenant=${encodeURIComponent(effTenant)}&kind=plugins&id=${encodeURIComponent(id)}&what=config`,
      );
      const cfg = JSON.parse(JSON.stringify(d.config ?? {})) as Record<string, any>;
      const refs: string[] = [];
      for (const [path, hint] of Object.entries(pluginHints)) {
        const val = (pluginValues[path] || "").trim();
        if (!val) continue;
        const env = guessEnvName(id, path, hint.help);
        const list = await adminFetch<{ secrets: Array<{ id: number; name: string }> }>("/api/admin/secrets");
        const cur = list.secrets.find((s) => s.name === env);
        await adminFetch("/api/admin/secrets", {
          body: cur
            ? { id: cur.id, value: val, category: "plugin", note: `插件 ${id} · ${path}` }
            : { name: env, value: val, category: "plugin", note: `插件 ${id} · ${path}` },
        });
        writePath(cfg, path, `\${${env}}`);
        refs.push(`${path} → \${${env}}`);
      }
      await adminFetch("/api/admin/tenants/extensions", {
        body: { tenant: effTenant, kind: "plugins", id, config: cfg, restart: "never" },
      });
      setConfigItem(null);
      setMsg(refs.length ? `已写入密钥引用：${refs.join("；")}；正在重建容器注入环境变量…` : "配置已保存（无新增密钥）");
      if (refs.length) {
        const r = await adminFetch<{ applied: string[]; skipped: string[]; failed: Array<{ id: string; error: string }> }>("/api/admin/secrets", {
          body: { action: "apply", tenant: effTenant },
        });
        setMsg(
          `完成：${r.applied.length ? "容器已重建并注入密钥" : "容器已含所需环境变量"}` +
            (r.failed.length ? `（失败：${r.failed.map((f) => `${f.id}: ${f.error}`).join("；")}）` : ""),
        );
        await load(effTenant, kind);
      }
    } catch (e) {
      setConfigErr((e as Error).message);
    } finally {
      setConfigSaving(false);
    }
  };

  const saveConfig = async () => {
    if (!configItem) return;
    let obj: unknown;
    try {
      obj = configText.trim() ? JSON.parse(configText) : null;
    } catch {
      setConfigErr("JSON 格式错误，请检查");
      return;
    }
    const id = kind === "skills" ? configItem.name : configItem.id || configItem.name;
    setConfigSaving(true);
    setConfigErr("");
    try {
      const d = await adminFetch<{ status: string }>("/api/admin/tenants/extensions", {
        body: { tenant: effTenant, kind, id, config: obj, restart: "if-running" },
      });
      setMsg(`配置已保存：${d.status}`);
      setConfigItem(null);
    } catch (e) {
      setConfigErr((e as Error).message);
    } finally {
      setConfigSaving(false);
    }
  };

  // ---------- 技能密钥绑定 ----------
  /** 技能声明的 env 全集（优先 SKILL.md 声明，其次 CLI 缺失项 + primaryEnv） */
  const declEnvsOf = (it: Item): string[] => {
    const env = decls[it.name]?.requires?.env;
    return env && env.length ? env : needEnvs(it);
  };

  const openSecretBind = async (item: Item) => {
    setSecretItem(item);
    setSecretErr("");
    setSecretInputs({});
    setSecretKnown({});
    try {
      const l = await adminFetch<{ secrets: Array<{ name: string }> }>("/api/admin/secrets");
      const known: Record<string, boolean> = {};
      for (const n of declEnvsOf(item)) known[n] = l.secrets.some((s) => s.name === n);
      setSecretKnown(known);
    } catch {
      // 凭据库不可用时不阻塞弹窗
    }
  };

  const saveSecretBind = async () => {
    if (!secretItem) return;
    const entries = Object.entries(secretInputs).filter(([, v]) => v.trim());
    setSecretSaving(true);
    setSecretErr("");
    try {
      const l = await adminFetch<{ secrets: Array<{ id: number; name: string }> }>("/api/admin/secrets");
      let n = 0;
      for (const [name, value] of entries) {
        const cur = l.secrets.find((s) => s.name === name);
        await adminFetch("/api/admin/secrets", {
          body: cur
            ? { id: cur.id, value: value.trim(), category: "skill", note: `技能 ${secretItem.name}` }
            : { name, value: value.trim(), category: "skill", note: `技能 ${secretItem.name}` },
        });
        n++;
      }
      setSecretItem(null);
      if (!n) {
        setMsg("未填写新密钥（已有凭据保持生效）");
        return;
      }
      setMsg(`已保存 ${n} 个密钥，正在重建容器注入环境变量…`);
      const r = await adminFetch<{ applied: string[]; failed: Array<{ id: string; error: string }> }>("/api/admin/secrets", {
        body: { action: "apply", tenant },
      });
      setMsg(
        `完成：${r.applied.length ? "容器已重建并注入密钥" : "容器已含所需环境变量"}` +
          (r.failed.length ? `（失败：${r.failed.map((f) => `${f.id}: ${f.error}`).join("；")}）` : ""),
      );
      await load(effTenant, kind);
    } catch (e) {
      setSecretErr((e as Error).message);
    } finally {
      setSecretSaving(false);
    }
  };

  /** 列表里的启用态（模板模式以本地开关图覆盖） */
  const isOn = (x: Item) => {
    const id = kind === "skills" ? x.name : x.id || x.name;
    return isAll ? policyMap[id] ?? x.enabled : x.enabled;
  };

  const filtered = items.filter((x) => {
    if (onlyDisabled && isOn(x)) return false;
    if (!q) return true;
    const s = q.toLowerCase();
    return (
      x.name.toLowerCase().includes(s) ||
      (x.id || "").toLowerCase().includes(s) ||
      x.description.toLowerCase().includes(s)
    );
  });

  /** 是否还缺配置：技能看 CLI 的 missing.env/missing.config；插件看密钥字段是否已填 */
  const needCfg = (x: Item): boolean => {
    if (kind === "skills") return Boolean(x.missing?.env?.length || x.missing?.config?.length);
    if (kind === "plugins") return (pluginTodo[x.id || x.name]?.length ?? 0) > 0;
    return false;
  };
  /** 排序权重：已启用(+2) > 待配置(+1)，同级按名称 */
  const sortRank = (x: Item) => (isOn(x) ? 2 : 0) + (needCfg(x) ? 1 : 0);
  const sorted = [...filtered].sort((a, b) => sortRank(b) - sortRank(a) || a.name.localeCompare(b.name));
  const todoCount = sorted.filter((x) => isOn(x) && needCfg(x)).length;
  const totalPages = Math.max(1, Math.ceil(sorted.length / pageSize));
  const curPage = Math.min(page, totalPages);
  const paged = sorted.slice((curPage - 1) * pageSize, curPage * pageSize);

  const kindLabel = kind === "skills" ? "技能" : kind === "plugins" ? "插件" : "工具";

  return (
    <div className="space-y-4">
      {error && <div className="rounded-lg bg-red-50 px-4 py-2 text-sm text-red-600">{error}</div>}
      {msg && <div className="rounded-lg bg-emerald-50 px-4 py-2 text-sm text-emerald-700">{msg}</div>}

      <div className="flex flex-wrap items-center gap-3">
        <div className="flex overflow-hidden rounded-lg border border-gray-200">
          {(["tools", "plugins", "skills"] as const).map((k) => (
            <button
              key={k}
              onClick={() => setKind(k)}
              className={`px-4 py-2 text-sm font-medium ${
                kind === k ? "bg-blue-600 text-white" : "bg-white text-gray-600 hover:bg-gray-50"
              }`}
            >
              {k === "plugins" ? "插件" : k === "skills" ? "技能" : "工具"}
            </button>
          ))}
        </div>
        {kind !== "tools" && (
          <div className="flex overflow-hidden rounded-lg border border-gray-200">
            {(["installed", "hub", "secrets"] as const).map((v) => (
              <button
                key={v}
                title={
                  v === "hub"
                    ? isAll
                      ? "标准清单：统一维护「该装哪些」，一键批量下发（休眠租户下次启动补装）"
                      : "ClawHub 插件/技能广场（含自定义来源）"
                    : v === "secrets"
                      ? "统一凭据库（技能/插件/MCP 的 API Key，AES-GCM 加密）"
                      : undefined
                }
                onClick={() => setView(v)}
                className={`px-4 py-2 text-sm font-medium ${
                  view === v ? "bg-indigo-600 text-white" : "bg-white text-gray-600 hover:bg-gray-50"
                }`}
              >
                {v === "installed" ? "已安装" : v === "hub" ? (isAll ? "标准清单" : "广场") : "凭据库"}
              </button>
            ))}
          </div>
        )}
        {kind === "tools" && (
          <button
            onClick={() => setView(view === "secrets" ? "installed" : "secrets")}
            title="统一凭据库（技能/插件/MCP 的 API Key，AES-GCM 加密）"
            className={`rounded-lg px-4 py-2 text-sm font-medium ${view === "secrets" ? "bg-indigo-600 text-white" : "bg-white text-gray-600 ring-1 ring-gray-200 hover:bg-gray-50"}`}
          >
            {view === "secrets" ? "返回工具" : "凭据库"}
          </button>
        )}
        {view === "installed" && kind !== "tools" && (
          <>
            <input
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
                setPage(1);
              }}
              placeholder="搜索名称 / 描述"
              className="w-48 rounded-lg border border-gray-200 px-3 py-2 text-sm"
            />
            <label className="flex items-center gap-1.5 text-xs text-gray-600">
              <input
                type="checkbox"
                checked={onlyDisabled}
                onChange={(e) => {
                  setOnlyDisabled(e.target.checked);
                  setPage(1);
                }}
              />
              只看已禁用
            </label>
            <button
              disabled={loading || !effTenant}
              onClick={() => load(effTenant, kind)}
              className="rounded-lg bg-gray-100 px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-200 disabled:opacity-50"
            >
              刷新
            </button>
          </>
        )}
      </div>

      {isAll && kind !== "tools" && (
        <div className="rounded-xl border border-blue-100 bg-blue-50/60 px-4 py-2.5 text-xs text-blue-800">
          「所有租户」= 模板修改模式：开关状态读自统一模板，变更先记录在本地，点「保存为统一模板」覆盖写入出厂模板（不碰容器），
          到「配置同步」页统一下发到全部 {tenants.length} 个租户。「标准清单」页管「该装哪些插件/技能」：运行中租户立即装，休眠租户下次启动补装。
        </div>
      )}
      {isAll && kind !== "tools" && (
        <div className="flex items-center justify-between rounded-xl border border-gray-200 bg-white px-4 py-2.5 shadow-sm">
          <span className="text-xs text-gray-500">
            {policyDirty ? "有未保存的开关变更" : "开关状态与统一模板一致（无未保存变更）"}
          </span>
          <button
            disabled={policySaving || !effTenant || !policyDirty}
            onClick={savePolicy}
            className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
          >
            {policySaving ? "保存中…" : "保存为统一模板"}
          </button>
        </div>
      )}

      {/* ---------- 工具（并入本页统一管理） ---------- */}
      {kind === "tools" && view !== "secrets" && (
        <TenantToolsPanel tenantId={effTenant} isAll={isAll} templateId={effTenant} restart="if-running" />
      )}

      {/* ---------- 凭据库（全局资源，不受租户选择器影响） ---------- */}
      {view === "secrets" && <TenantSecretManager />}

      {/* ---------- 多选批量条 ---------- */}
      {view === "installed" && kind !== "tools" && selected.size > 0 && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-indigo-200 bg-indigo-50 px-4 py-2.5">
          <span className="text-sm font-medium text-indigo-800">已选 {selected.size} 项</span>
          <button
            disabled={batchBusy}
            onClick={() => bulkSet(true)}
            className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
          >
            批量启用
          </button>
          <button
            disabled={batchBusy}
            onClick={() => bulkSet(false)}
            className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-50"
          >
            批量禁用
          </button>
          {!isAll && (
            <button
              disabled={batchBusy}
              onClick={async () => {
                const r = await adminFetch<{ secrets: Array<{ name: string }> }>("/api/admin/secrets");
                const names = r.secrets.map((s) => s.name);
                setMsg(
                  names.length
                    ? `凭据库现有：${names.join("、")}（已启用凭据会自动注入容器；插件字段引用需在单条「配置」里绑定）`
                    : "凭据库为空，请到「凭据库」页新建，或点单条条目的「配置」自动创建",
                );
              }}
              className="rounded-lg bg-white px-3 py-1.5 text-xs font-medium text-indigo-700 ring-1 ring-indigo-200 hover:bg-indigo-100"
            >
              查看可用凭据
            </button>
          )}
          <span className="text-xs text-indigo-500">
            {isAll ? "批量修改仅改本地开关图，保存为模板后生效" : "批量开关 = 一次写配置、一次重启"}
          </span>
          <button onClick={() => setSelected(new Set())} className="ml-auto text-xs text-gray-500 hover:underline">
            清除选择
          </button>
        </div>
      )}

      {running === false && view === "installed" && kind !== "tools" && (
        <div className="flex items-center justify-between rounded-xl border border-amber-200 bg-amber-50 px-4 py-3">
          <span className="text-sm text-amber-800">
            容器当前未运行（休眠中），清单需要容器在线才能获取。配置类开关对休眠租户仍可保存（下次启动生效）。
          </span>
          <button
            onClick={startContainer}
            disabled={starting}
            className="rounded-lg bg-amber-500 px-4 py-2 text-sm font-medium text-white hover:bg-amber-600 disabled:opacity-50"
          >
            {starting ? "启动中…" : "启动容器"}
          </button>
        </div>
      )}

      {/* ---------- 已安装 ---------- */}
      {view === "installed" && kind !== "tools" && (
        <div className="rounded-2xl bg-white shadow-sm ring-1 ring-gray-100">
          <div className="flex items-center justify-between border-b border-gray-100 px-4 py-3 text-xs text-gray-400">
            <span>
              {loading
                ? "加载清单中…"
                : `已启用 ${items.filter((x) => isOn(x)).length}${todoCount ? `，待配置 ${todoCount}` : ""}，共 ${sorted.length} 条`}
            </span>
            <label className="flex cursor-pointer items-center gap-1.5 text-gray-500">
              <input
                type="checkbox"
                checked={paged.length > 0 && paged.every((x) => selected.has(kind === "skills" ? x.name : x.id || x.name))}
                onChange={(e) => {
                  setSelected((prev) => {
                    const next = new Set(prev);
                    for (const x of paged) {
                      const id = kind === "skills" ? x.name : x.id || x.name;
                      if (e.target.checked) next.add(id);
                      else next.delete(id);
                    }
                    return next;
                  });
                }}
              />
              本页全选
            </label>
          </div>
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-gray-100 text-xs text-gray-400">
                <th className="w-10 px-3 py-2 font-medium" />
                <th className="px-4 py-2 font-medium">名称 / 依赖</th>
                <th className="hidden px-4 py-2 font-medium lg:table-cell">描述</th>
                <th className="hidden px-4 py-2 font-medium md:table-cell">来源</th>
                <th className="px-4 py-2 text-right font-medium">状态</th>
                <th className="px-4 py-2 text-right font-medium">操作</th>
              </tr>
            </thead>
            <tbody>
              {paged.map((x) => {
                const id = kind === "skills" ? x.name : x.id || x.name;
                const enabled = isAll ? (policyMap[id] ?? x.enabled) : x.enabled;
                const miss = x.missing;
                const hasMiss = !!miss && Boolean(miss.env?.length || miss.bins?.length || miss.anyBins?.length || miss.os?.length || miss.config?.length);
                const needEnv = kind === "skills" ? needEnvs(x) : [];
                // 声明全集优先（SKILL.md），拿不到就退回 CLI 的 missing/primaryEnv
                const decl = kind === "skills" ? decls[x.name] : undefined;
                const declEnv = decl?.requires?.env?.length ? decl.requires.env : needEnv;
                const missEnv = new Set(miss?.env ?? []);
                const missBins = new Set(miss?.bins ?? []);
                const declBins = decl?.requires?.bins ?? [];
                const showDecl = kind === "skills" && (declEnv.length > 0 || declBins.length > 0 || Boolean(decl?.homepage));
                return (
                  <tr key={id} className={`border-b border-gray-50 hover:bg-gray-50/50 ${selected.has(id) ? "bg-indigo-50/40" : ""}`}>
                    <td className="px-3 py-2.5 align-top">
                      <input
                        type="checkbox"
                        checked={selected.has(id)}
                        onChange={(e) =>
                          setSelected((prev) => {
                            const next = new Set(prev);
                            if (e.target.checked) next.add(id);
                            else next.delete(id);
                            return next;
                          })
                        }
                      />
                    </td>
                    <td className="px-4 py-2.5">
                      <div className="flex items-center gap-2">
                        {x.emoji && <span>{x.emoji}</span>}
                        <div>
                          <div className="font-medium text-gray-800">{x.name}</div>
                          <div className="font-mono text-xs text-gray-400">
                            {x.id && x.id !== x.name ? x.id : ""} {x.version ? `· v${x.version}` : ""}
                          </div>
                        </div>
                        {kind === "skills" && x.eligible === false && (
                          <span className="rounded bg-gray-100 px-1.5 py-0.5 text-xs text-gray-500" title="依赖缺失，暂不可用">
                            依赖未就绪
                          </span>
                        )}
                      </div>
                      {showDecl && (
                        <div className="mt-1 flex flex-wrap items-center gap-1">
                          {declEnv.map((e) =>
                            missEnv.has(e) ? (
                              <span key={e} className="rounded bg-rose-50 px-1.5 py-0.5 text-[11px] text-rose-600" title="技能已声明但容器环境里没有">
                                缺 Key：{e}
                              </span>
                            ) : (
                              <span key={e} className="rounded bg-emerald-50 px-1.5 py-0.5 text-[11px] text-emerald-700" title="已声明且容器环境已具备">
                                需 Key：{e} ✓
                              </span>
                            ),
                          )}
                          {/* 已声明的命令只在缺时告警，避免噪音 */}
                          {declBins
                            .filter((b) => missBins.has(b))
                            .map((b) => (
                              <span key={b} className="rounded bg-gray-100 px-1.5 py-0.5 text-[11px] text-gray-500">
                                缺命令：{b}
                              </span>
                            ))}
                          {decl?.homepage && (
                            <a
                              href={decl.homepage}
                              target="_blank"
                              rel="noreferrer"
                              className="text-[11px] text-indigo-500 hover:underline"
                            >
                              文档 ↗
                            </a>
                          )}
                        </div>
                      )}
                      {kind === "plugins" && (pluginSecrets[id]?.length ?? 0) > 0 && (
                        <div className="mt-1 flex flex-wrap items-center gap-1">
                          {pluginSecrets[id].map((f) => {
                            // 通配字段（accounts.*.password）后端无法按点路径判定是否已填，不做绿/黄表态
                            const wild = f.path.includes("*");
                            const todo = (pluginTodo[id] ?? []).includes(f.path);
                            return (
                              <button
                                key={f.path}
                                onClick={() => openConfig(x)}
                                title={`${f.help || f.label || f.path}（填入后加密存入凭据库，存为 ${f.env}）`}
                                className={`rounded px-1.5 py-0.5 text-[11px] ${
                                  wild
                                    ? "bg-gray-100 text-gray-500 hover:bg-gray-200"
                                    : todo
                                      ? "bg-amber-50 text-amber-700 hover:bg-amber-100"
                                      : "bg-emerald-50 text-emerald-700 hover:bg-emerald-100"
                                }`}
                              >
                                {wild ? `需密钥（JSON）：${f.path}` : todo ? `需密钥：${f.path}` : `已配：${f.path} ✓`} → {f.env}
                              </button>
                            );
                          })}
                        </div>
                      )}
                      {hasMiss && (
                        <div className="mt-1 flex flex-wrap gap-1">
                          {/* 未拿到声明时：退回显示 CLI 缺的 env */}
                          {!showDecl &&
                            miss?.env?.map((e) => (
                              <span key={e} className="rounded bg-rose-50 px-1.5 py-0.5 text-[11px] text-rose-600">
                                缺 Key：{e}
                              </span>
                            ))}
                          {!showDecl &&
                            miss?.bins?.map((b) => (
                              <span key={b} className="rounded bg-gray-100 px-1.5 py-0.5 text-[11px] text-gray-500">
                                缺命令：{b}
                              </span>
                            ))}
                          {miss?.anyBins?.length ? (
                            <span className="rounded bg-gray-100 px-1.5 py-0.5 text-[11px] text-gray-500">
                              缺其一：{miss.anyBins.join(" / ")}
                            </span>
                          ) : null}
                          {miss?.os?.length ? (
                            <span className="rounded bg-amber-50 px-1.5 py-0.5 text-[11px] text-amber-600">
                              仅 {miss.os.join(" / ")}
                            </span>
                          ) : null}
                          {miss?.config?.length ? (
                            <span className="rounded bg-gray-100 px-1.5 py-0.5 text-[11px] text-gray-500">
                              需配置：{miss.config.join("、")}
                            </span>
                          ) : null}
                        </div>
                      )}
                    </td>
                    <td className="hidden max-w-md px-4 py-2.5 lg:table-cell">
                      <span className="line-clamp-2 text-xs text-gray-500">{x.description}</span>
                    </td>
                    <td className="hidden px-4 py-2.5 md:table-cell">
                      <span className="font-mono text-xs text-gray-400">
                        {x.trust || (x.bundled ? "bundled" : "") || (x.source || "").split("/").slice(-2).join("/")}
                      </span>
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      <button
                        disabled={busy === id}
                        onClick={() => toggle(x)}
                        className={`relative h-5 w-9 rounded-full transition-colors ${
                          enabled ? "bg-emerald-500" : "bg-gray-300"
                        } disabled:opacity-50`}
                        title={isAll ? "修改后点「保存为统一模板」写入模板" : enabled ? "点击禁用" : "点击启用"}
                      >
                        <span
                          className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-all ${
                            enabled ? "left-[18px]" : "left-0.5"
                          }`}
                        />
                      </button>
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      <div className="flex items-center justify-end gap-2 whitespace-nowrap">
                        {!isAll && kind === "skills" && declEnv.length > 0 && (
                          <button
                            disabled={busy === id}
                            onClick={() => openSecretBind(x)}
                            className="text-xs text-rose-600 hover:underline disabled:opacity-50"
                            title={"绑定密钥（存入凭据库并注入容器环境变量）"}
                          >
                            绑定密钥
                          </button>
                        )}
                        {!isAll && (
                          <button
                            disabled={busy === id}
                            onClick={() => openConfig(x)}
                            className="text-xs text-indigo-600 hover:underline disabled:opacity-50"
                            title={kind === "skills" ? "编辑技能条目（skills.entries）" : "配置插件密钥字段（自动生成表单，写 ${ENV} 引用）"}
                          >
                            配置
                          </button>
                        )}
                        {!isAll && (
                          <button
                            disabled={busy === id}
                            onClick={() => bulkApply(x)}
                            className="text-xs text-blue-600 hover:underline disabled:opacity-50"
                          >
                            全部应用
                          </button>
                        )}
                        {!isAll && (
                          <button
                            disabled={busy === id}
                            onClick={() => uninstall(x)}
                            className="text-xs text-red-600 hover:underline disabled:opacity-50"
                          >
                            卸载
                          </button>
                        )}
                        {isAll && <span className="text-xs text-gray-300">选具体租户可配置/卸载</span>}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {!loading && filtered.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-4 py-10 text-center text-sm text-gray-400">
                    没有匹配的{kindLabel}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          <Pagination
            className="border-t border-gray-100 px-4 py-3"
            total={sorted.length}
            page={curPage}
            pageSize={pageSize}
            onChange={setPage}
            onPageSizeChange={(n) => {
              setPageSize(n);
              setPage(1);
            }}
          />
        </div>
      )}

      {/* ---------- 广场 / 标准清单 ---------- */}
      {view === "hub" && (
        <div className="space-y-3">
          {isAll && (
            <div className="space-y-3 rounded-2xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="text-sm font-semibold text-gray-800">标准{kindLabel}清单（统一管控）</div>
                  <div className="mt-0.5 text-xs text-gray-400">
                    平台维护「所有租户该装哪些」：运行中租户立即安装（插件整批只重启一次），休眠租户记待办、下次启动自动补装；新建租户开通即装。
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={pkgTarget}
                    onChange={(e) => setPkgTarget(e.target.value)}
                    className="rounded-lg border border-gray-200 px-2 py-1.5 text-sm"
                    title="下发目标"
                  >
                    <option value="all">全部租户（{pkgTotalTenants}）</option>
                    {tenants.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.id}
                      </option>
                    ))}
                  </select>
                  <button
                    disabled={!pkgSelected.size || pkgBusy === "deliver"}
                    onClick={deliverSelected}
                    className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
                  >
                    {pkgBusy === "deliver" ? "下发中…" : `下发选中（${pkgSelected.size}）`}
                  </button>
                  <label className="flex items-center gap-1.5 text-xs text-gray-500" title="兜底用：已装条目也会重装。清单版本变化、自研技能包更新后会自动重装，一般不需要勾选">
                    <input type="checkbox" checked={pkgForce} onChange={(e) => setPkgForce(e.target.checked)} />
                    强制
                  </label>
                  {pkgKind === "skill" && (
                    <button
                      disabled={!pkgSelected.size || !!pkgBusy}
                      onClick={() => uninstallSkills([])}
                      title="从目标租户删除选中的技能（容器停止也可执行）；卸载后不再自动补装"
                      className="rounded-lg bg-rose-600 px-4 py-2 text-sm font-medium text-white hover:bg-rose-700 disabled:opacity-50"
                    >
                      {pkgBusy === "uninstall" ? "卸载中…" : `卸载选中（${pkgSelected.size}）`}
                    </button>
                  )}
                  <button
                    disabled={pkgBusy === "fill" || pkgTarget === "all"}
                    onClick={fillTargetTenant}
                    title="对选中的单个租户立即对齐清单（不等下次启动）"
                    className="rounded-lg bg-gray-100 px-3 py-2 text-sm font-medium text-gray-600 hover:bg-gray-200 disabled:opacity-40"
                  >
                    {pkgBusy === "fill" ? "补装中…" : "立即补装"}
                  </button>
                  <button
                    disabled={pkgBusy === "export"}
                    onClick={exportPackagesJson}
                    title="导出清单为 packages.json（交付/备份；不含安装状态）"
                    className="rounded-lg bg-gray-100 px-3 py-2 text-sm font-medium text-gray-600 hover:bg-gray-200 disabled:opacity-40"
                  >
                    {pkgBusy === "export" ? "导出中…" : "导出清单"}
                  </button>
                  <button
                    disabled={pkgBusy === "import"}
                    onClick={() => pkgFileRef.current?.click()}
                    title="导入 packages.json：逐条建（查重跳过），再下发安装"
                    className="rounded-lg bg-gray-100 px-3 py-2 text-sm font-medium text-gray-600 hover:bg-gray-200 disabled:opacity-40"
                  >
                    {pkgBusy === "import" ? "导入中…" : "导入清单"}
                  </button>
                  <input
                    ref={pkgFileRef}
                    type="file"
                    accept="application/json,.json"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = "";
                      if (f) void importPackagesJson(f);
                    }}
                  />
                </div>
              </div>

              {pkgKind === "skill" && (
                <div className="flex flex-wrap items-center gap-2 border-t border-gray-100 pt-3 text-xs text-gray-500">
                  <span>卸载不在清单里的技能：</span>
                  <input
                    value={pkgRemoveNames}
                    onChange={(e) => setPkgRemoveNames(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void uninstallSkills(pkgRemoveNames.split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean));
                    }}
                    placeholder="技能目录名，多个用逗号分隔，例如 clawcall, excel-xlsx"
                    className="w-80 rounded-lg border border-gray-200 px-3 py-1.5 text-sm"
                  />
                  <button
                    disabled={!!pkgBusy || !pkgRemoveNames.trim()}
                    onClick={() => void uninstallSkills(pkgRemoveNames.split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean))}
                    className="rounded-lg bg-rose-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-rose-700 disabled:opacity-50"
                  >
                    按技能名卸载
                  </button>
                  <span>用于清单外的技能，或删除清单条目时保留了已装技能的情况；目标租户同上方选择</span>
                </div>
              )}

              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-gray-100 text-xs text-gray-400">
                      <th className="w-8 px-2 py-2">
                        <input
                          type="checkbox"
                          checked={!!pkgList.length && pkgSelected.size === pkgList.length}
                          onChange={(e) => setPkgSelected(e.target.checked ? new Set(pkgList.map((p) => p.id)) : new Set())}
                        />
                      </th>
                      <th className="px-4 py-2 font-medium">名称 / 来源</th>
                      <th className="hidden px-4 py-2 font-medium md:table-cell">覆盖率</th>
                      {pkgKind === "skill" && <th className="hidden px-4 py-2 font-medium md:table-cell">依赖</th>}
                      <th className="px-4 py-2 font-medium">状态</th>
                      <th className="px-4 py-2 text-right font-medium">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pkgLoading && (
                      <tr>
                        <td colSpan={pkgKind === "skill" ? 6 : 5} className="px-4 py-10 text-center text-sm text-gray-400">
                          加载清单…
                        </td>
                      </tr>
                    )}
                    {!pkgLoading && pkgList.length === 0 && (
                      <tr>
                        <td colSpan={pkgKind === "skill" ? 6 : 5} className="px-4 py-10 text-center text-sm text-gray-400">
                          清单为空：搜下方结果点「加入标准清单」，或直接填来源加入
                        </td>
                      </tr>
                    )}
                    {pkgList.map((p) => (
                      <tr key={p.id} className="border-b border-gray-50 hover:bg-gray-50/50">
                        <td className="px-2 py-2.5">
                          <input
                            type="checkbox"
                            checked={pkgSelected.has(p.id)}
                            onChange={(e) =>
                              setPkgSelected((prev) => {
                                const n = new Set(prev);
                                if (e.target.checked) n.add(p.id);
                                else n.delete(p.id);
                                return n;
                              })
                            }
                          />
                        </td>
                        <td className="px-4 py-2.5">
                          <div className="font-medium text-gray-800">{p.displayName || p.spec}</div>
                          <div className="font-mono text-xs text-gray-400">
                            {p.spec}
                            <span className="ml-2 rounded bg-gray-100 px-1.5 py-0.5 text-[10px] text-gray-500">{p.sourceType}</span>
                            {p.version ? (
                              <span className="ml-1 text-[10px] text-gray-400">v{p.version}</span>
                            ) : (
                              p.kind === "skill" &&
                              p.sourceType === "clawhub" && <span className="ml-1 text-[10px] text-amber-500">未指定版本（装上游最新）</span>
                            )}
                          </div>
                        </td>
                        <td className="hidden px-4 py-2.5 text-xs text-gray-500 md:table-cell">
                          <span className="text-emerald-600">已装 {p.stats.installed}/{pkgTotalTenants}</span>
                          <span className="mx-1 text-gray-300">·</span>
                          <span className={p.stats.pending ? "text-amber-600" : "text-gray-400"}>待办 {p.stats.pending}</span>
                          {p.stats.outdated > 0 && (
                            <span
                              className="ml-1 text-amber-600"
                              title={`已安装但版本与清单不一致，下次下发或启动时自动更新：${(p.outdatedTenants || []).join("、")}`}
                            >
                              待更新 {p.stats.outdated}
                            </span>
                          )}
                          {p.stats.failed > 0 && <span className="ml-1 text-red-500">失败 {p.stats.failed}</span>}
                          {pkgTotalTenants - p.stats.installed - p.stats.pending - p.stats.failed > 0 && (
                            <span className="ml-1 text-gray-400">未覆盖 {pkgTotalTenants - p.stats.installed - p.stats.pending - p.stats.failed}</span>
                          )}
                        </td>
                        {pkgKind === "skill" && <td className="hidden px-4 py-2.5 md:table-cell">{depsBadge(p)}</td>}
                        <td className="px-4 py-2.5">
                          <span
                            className={`rounded px-2 py-0.5 text-xs ${p.enabled ? "bg-emerald-50 text-emerald-600" : "bg-gray-100 text-gray-500"}`}
                          >
                            {p.enabled ? "启用" : "停用"}
                          </span>
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          <button
                            disabled={pkgBusy === "toggle:" + p.id}
                            onClick={() => setPkgEnabled(p, !p.enabled)}
                            className="text-xs text-indigo-600 hover:underline disabled:opacity-50"
                          >
                            {p.enabled ? "停用" : "启用"}
                          </button>
                          {p.kind === "skill" && p.sourceType === "clawhub" && (
                            <button
                              disabled={pkgBusy === "version:" + p.id}
                              onClick={() => changePkgVersion(p)}
                              title="指定安装的版本：改完后点「下发」，各租户更新到该版本"
                              className="ml-3 text-xs text-gray-600 hover:underline disabled:opacity-50"
                            >
                              改版本
                            </button>
                          )}
                          {p.kind === "skill" && (
                            <button
                              disabled={pkgBusy === "deps:" + p.id}
                              onClick={() => openDepsEditor(p)}
                              title="声明这个技能需要的 Python 包（每行一个，可带版本号）；留空 = 只用公共依赖"
                              className="ml-3 text-xs text-gray-600 hover:underline disabled:opacity-50"
                            >
                              依赖声明
                            </button>
                          )}
                          <button
                            disabled={pkgBusy === "del:" + p.id}
                            onClick={() => askRemoveFromPackage(p)}
                            title={p.kind === "skill" ? "从标准清单移除，并从所有租户卸载" : "从标准清单移除（不卸载租户里已装的插件）"}
                            className="ml-3 text-xs text-red-600 hover:underline disabled:opacity-50"
                          >
                            删除
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {deliverResult && (
                <div className="space-y-1 rounded-xl bg-gray-50 px-4 py-3 text-xs">
                  <div className="text-gray-600">
                    下发结果：安装 {deliverResult.summary.installed ?? 0}，待办 {deliverResult.summary.pending ?? 0}，已是最新{" "}
                    {deliverResult.summary.skipped ?? 0}，失败 {deliverResult.summary.failed ?? 0}
                  </div>
                  {deliverResult.results
                    .filter((r) => r.status === "failed" || r.status === "pending")
                    .slice(0, 20)
                    .map((r, i) => (
                      <div key={i} className={r.status === "failed" ? "text-red-600" : "text-amber-600"}>
                        {r.tenantId} · {r.spec} · {r.status === "failed" ? `失败：${r.error || "未知错误"}` : "休眠待办（下次启动补装）"}
                      </div>
                    ))}
                </div>
              )}

              {deliverResult?.depsNotices && deliverResult.depsNotices.length > 0 && (
                <div className="space-y-1 rounded-xl bg-amber-50 px-4 py-3 text-xs text-amber-700">
                  <div className="font-medium">技能已下发，但依赖还没准备好（技能运行时会找不到这些包）：</div>
                  {deliverResult.depsNotices.map((t, i) => (
                    <div key={i}>{t}</div>
                  ))}
                </div>
              )}

              {uninstallResult && (
                <div className="space-y-1 rounded-xl bg-gray-50 px-4 py-3 text-xs">
                  <div className="text-gray-600">
                    卸载结果：删除 {uninstallResult.summary.uninstalled ?? 0}，本来未装 {uninstallResult.summary.absent ?? 0}，失败{" "}
                    {uninstallResult.summary.failed ?? 0}
                  </div>
                  {uninstallResult.results
                    .filter((r) => r.status !== "absent")
                    .slice(0, 30)
                    .map((r, i) => (
                      <div key={i} className={r.status === "failed" ? "text-red-600" : "text-gray-600"}>
                        {r.tenantId} · {r.name} · {r.status === "failed" ? `失败：${r.error || "未知错误"}` : "已删除"}
                      </div>
                    ))}
                </div>
              )}
            </div>
          )}

          {isAll && kind === "skills" && (
            <div className="space-y-3 rounded-2xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="text-sm font-semibold text-gray-800">技能依赖</div>
                  <div className="mt-0.5 text-xs text-gray-400">
                    所有租户共用一份公共依赖（按版本生成、校验通过后启用，可回滚）；技能声明的依赖与公共依赖版本冲突时，该技能使用自己的专属依赖。修改基础清单或技能的依赖声明后点「生成新版本」，不用重启容器。
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs text-gray-500" title={deps?.dir}>
                    当前版本：<span className="font-mono">{deps?.active || "无"}</span>
                  </span>
                  <button
                    disabled={!deps || !!depsBusy || deps.needsMigration || deps.job?.status === "running"}
                    onClick={() => void depsAction("generate")}
                    title="按基础清单和各技能的依赖声明生成新版本：生成 → 在生效镜像里校验 → 自动启用"
                    className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
                  >
                    {deps?.job?.status === "running" ? "生成中…" : "生成新版本"}
                  </button>
                </div>
              </div>

              {deps?.needsMigration && (
                <div className="rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-600">
                  依赖目录还是旧结构（_deps/python 是实体目录，不是指向版本的链接），需要先迁移为版本目录，才能生成和切换版本。
                </div>
              )}

              {deps && !deps.upToDate && !deps.needsMigration && (
                <div className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-700">
                  {deps.active ? "依赖声明有变化，需要生成新版本：" : "还没有生成过依赖，生成后技能才能用到这些包："}
                  {deps.changed.join("、")}
                </div>
              )}

              {deps?.job && (
                <div className={`rounded-lg px-3 py-2 text-xs ${deps.job.status === "failed" ? "bg-red-50 text-red-600" : deps.job.status === "running" ? "bg-indigo-50 text-indigo-700" : "bg-gray-50 text-gray-600"}`}>
                    <div className="font-medium">
                      {deps.job.status === "running" ? "生成进度（每 3 秒刷新）" : deps.job.status === "failed" ? `生成失败：${deps.job.error || ""}` : deps.job.error ? `${deps.job.error}（版本 ${deps.job.releaseId}）` : `生成完成：已启用版本 ${deps.job.releaseId}`}
                    </div>
                    <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap font-mono text-[11px] leading-5">
                      {deps.job.lines.slice(-14).join("\n")}
                    </pre>
                  </div>
              )}

              {deps && (
                <div className="grid gap-4 border-t border-gray-100 pt-3 lg:grid-cols-2">
                  <div className="space-y-2">
                    <div className="text-xs font-medium text-gray-600">基础依赖清单（所有技能共用的包）</div>
                    <textarea
                      value={depsBaseDraft}
                      onChange={(e) => {
                        setDepsBaseDraft(e.target.value);
                        setDepsBaseDirty(true);
                      }}
                      rows={10}
                      spellCheck={false}
                      placeholder="每行一个 Python 包，可带版本要求，例如 pandas、openpyxl>=3.1"
                      className="w-full rounded-lg border border-gray-200 px-3 py-2 font-mono text-xs"
                    />
                    <div className="flex flex-wrap items-center gap-2 text-xs text-gray-400">
                      <button
                        disabled={!depsBaseDirty || !!depsBusy}
                        onClick={() => void saveDepsBase()}
                        className="rounded-lg bg-gray-100 px-3 py-1.5 font-medium text-gray-600 hover:bg-gray-200 disabled:opacity-40"
                      >
                        保存基础清单
                      </button>
                      <span>保存后不会立即生效，需点「生成新版本」</span>
                    </div>
                    <div className="pt-2 text-xs font-medium text-gray-600">pip 源地址（生成依赖时使用）</div>
                    <div className="flex gap-2">
                      <input
                        value={depsIndexDraft}
                        onChange={(e) => setDepsIndexDraft(e.target.value)}
                        className="w-full rounded-lg border border-gray-200 px-3 py-1.5 font-mono text-xs"
                      />
                      <button
                        disabled={!!depsBusy || depsIndexDraft === deps.settings.indexUrl}
                        onClick={() => void depsAction("saveSettings", { indexUrl: depsIndexDraft })}
                        className="rounded-lg bg-gray-100 px-3 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-200 disabled:opacity-40"
                      >
                        保存
                      </button>
                    </div>
                    {deps.issues.length > 0 && (
                      <div className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-700">
                        清单里有无法识别、已被忽略的行：{deps.issues.join("；")}
                      </div>
                    )}
                  </div>

                  <div className="space-y-3">
                    <div className="text-xs font-medium text-gray-600">版本（默认保留最近 3 个旧版本）</div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <thead>
                          <tr className="border-b border-gray-100 text-gray-400">
                            <th className="px-2 py-1.5 font-medium">版本</th>
                            <th className="px-2 py-1.5 font-medium">包 / 大小</th>
                            <th className="px-2 py-1.5 font-medium">状态</th>
                            <th className="px-2 py-1.5 text-right font-medium">操作</th>
                          </tr>
                        </thead>
                        <tbody>
                          {deps.releases.length === 0 && (
                            <tr>
                              <td colSpan={4} className="px-2 py-4 text-center text-gray-400">
                                还没有版本
                              </td>
                            </tr>
                          )}
                          {deps.releases.map((r) => (
                            <tr key={r.id} className="border-b border-gray-50">
                              <td className="px-2 py-1.5">
                                <div className="font-mono text-gray-700">{r.id}</div>
                                <div className="text-[11px] text-gray-400">
                                  {new Date(r.createdAt).toLocaleString("zh-CN", { hour12: false })}
                                  {r.pythonVersion ? ` · Python ${r.pythonVersion}` : ""}
                                </div>
                              </td>
                              <td className="px-2 py-1.5 text-gray-600">
                                {r.packages} 个 · {fmtBytes(r.sizeBytes)}
                                {r.isolated.length > 0 && <div className="text-[11px] text-orange-500">专属依赖：{r.isolated.join("、")}</div>}
                              </td>
                              <td className="px-2 py-1.5">
                                {r.status === "verified" ? (
                                  <span className={`rounded px-1.5 py-0.5 ${r.active ? "bg-emerald-50 text-emerald-600" : "bg-gray-100 text-gray-500"}`}>
                                    {r.active ? "生效中" : "已校验"}
                                  </span>
                                ) : (
                                  <span
                                    className="cursor-help rounded bg-red-50 px-1.5 py-0.5 text-red-600"
                                    title={[r.error, ...(r.verifyProblems || [])].filter(Boolean).join("\n")}
                                  >
                                    {r.status === "building" ? "生成中" : r.error === "校验未通过" ? "校验未通过" : "生成失败"}
                                  </span>
                                )}
                              </td>
                              <td className="whitespace-nowrap px-2 py-1.5 text-right">
                                {!r.active && r.status === "verified" && (
                                  <button
                                    disabled={!!depsBusy}
                                    onClick={() => void depsAction("activate", { id: r.id })}
                                    title="把公共依赖切到这个版本（回滚）；租户新启动的 Python 进程立即使用，运行中的进程不受影响"
                                    className="text-indigo-600 hover:underline disabled:opacity-50"
                                  >
                                    {deps.active ? "回滚到此版本" : "启用"}
                                  </button>
                                )}
                                {!r.active && r.status !== "building" && (
                                  <button
                                    disabled={!!depsBusy}
                                    onClick={() => {
                                      if (confirm(`删除依赖版本 ${r.id}？只删除宿主机上的这个版本目录。`)) void depsAction("remove", { id: r.id });
                                    }}
                                    className="ml-3 text-red-600 hover:underline disabled:opacity-50"
                                  >
                                    删除
                                  </button>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>

                    <div className="text-xs font-medium text-gray-600">各技能的依赖归属</div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <thead>
                          <tr className="border-b border-gray-100 text-gray-400">
                            <th className="px-2 py-1.5 font-medium">技能</th>
                            <th className="px-2 py-1.5 font-medium">声明</th>
                            <th className="px-2 py-1.5 font-medium">状态</th>
                          </tr>
                        </thead>
                        <tbody>
                          {deps.skills.length === 0 && (
                            <tr>
                              <td colSpan={3} className="px-2 py-4 text-center text-gray-400">
                                没有技能声明依赖：在标准清单里点「依赖声明」，或上传带 requirements.txt 的技能包
                              </td>
                            </tr>
                          )}
                          {deps.skills.map((s) => (
                            <tr key={s.name} className="border-b border-gray-50">
                              <td className="px-2 py-1.5 text-gray-700">
                                {s.name}
                                {s.source === "file" && <span className="ml-1 text-[11px] text-gray-400">（来自技能包）</span>}
                              </td>
                              <td className="max-w-xs truncate px-2 py-1.5 font-mono text-[11px] text-gray-500" title={s.deps}>
                                {s.deps.split("\n").join("；")}
                              </td>
                              <td className="px-2 py-1.5">
                                {s.state === "stale" ? (
                                  <span className="text-amber-600" title="声明在上次生成后有变化">待生成</span>
                                ) : s.state === "unbuilt" ? (
                                  <span className="text-amber-600">未生成</span>
                                ) : s.mode === "isolated" ? (
                                  <span className="text-orange-600">独立环境</span>
                                ) : (
                                  <span className="text-emerald-600">公共依赖</span>
                                )}
                                {s.missing.length > 0 && (
                                  <span className="ml-1 text-red-500" title={s.missing.join("\n")}>
                                    缺 {s.missing.length}
                                  </span>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {isAll && kind === "skills" && (
            <div className="space-y-3 rounded-2xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="text-sm font-semibold text-gray-800">自研技能（local-skills）</div>
                  <div className="mt-0.5 text-xs text-gray-400">
                    上传 zip/tar.gz 技能包（须含 SKILL.md）到宿主 {localSkillsDir || "<local-skills>/"}，容器只读挂载 /opt/local-skills；加入标准清单并下发后对租户生效。同名重新上传 = 更新版本，选中下发即更新到各租户（不用勾「强制」）。
                  </div>
                </div>
                <button
                  disabled={localBusy === "upload"}
                  onClick={() => localFileRef.current?.click()}
                  className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  {localBusy === "upload" ? "导入中…" : "导入技能包"}
                </button>
                <input
                  ref={localFileRef}
                  type="file"
                  accept=".zip,.tar.gz,.tgz,.tar"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = "";
                    if (f) void uploadLocalSkill(f);
                  }}
                />
              </div>
              {localSkills.length === 0 ? (
                <div className="rounded-xl border border-dashed border-gray-200 px-4 py-6 text-center text-sm text-gray-400">
                  暂无自研技能：上传技能包（zip/tar.gz，顶层或唯一子目录含 SKILL.md）开始
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead>
                      <tr className="border-b border-gray-100 text-xs text-gray-400">
                        <th className="px-2 py-2 font-medium">名称</th>
                        <th className="px-4 py-2 font-medium">容器路径</th>
                        <th className="hidden px-4 py-2 font-medium md:table-cell">版本</th>
                        <th className="hidden px-4 py-2 font-medium md:table-cell">规模</th>
                        <th className="px-4 py-2 text-right font-medium">操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {localSkills.map((s) => (
                        <tr key={s.slug} className="border-b border-gray-50 hover:bg-gray-50/50">
                          <td className="px-2 py-2.5">
                            <div className="font-medium text-gray-800">{s.name || s.slug}</div>
                            <div className="font-mono text-xs text-gray-400">{s.slug}</div>
                          </td>
                          <td className="px-4 py-2.5 font-mono text-xs text-gray-500">/opt/local-skills/{s.slug}</td>
                          <td className="hidden px-4 py-2.5 text-xs text-gray-500 md:table-cell">{s.version ? `v${s.version}` : "-"}</td>
                          <td className="hidden px-4 py-2.5 text-xs text-gray-500 md:table-cell">{s.files} 文件 · {fmtBytes(s.bytes)}</td>
                          <td className="px-4 py-2.5 text-right whitespace-nowrap">
                            <button
                              disabled={pkgBusy === "add:/opt/local-skills/" + s.slug}
                              onClick={() => addLocalToPackage(s)}
                              className="text-xs text-indigo-600 hover:underline disabled:opacity-50"
                            >
                              加入标准清单
                            </button>
                            <button
                              disabled={localBusy === "del:" + s.slug}
                              onClick={() => removeLocalSkillRow(s)}
                              className="ml-3 text-xs text-red-600 hover:underline disabled:opacity-50"
                            >
                              删除
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <input
              value={hubQ}
              onChange={(e) => setHubQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void searchHub();
              }}
              placeholder={`搜索 ${kindLabel}（留空 = 热门列表）`}
              className="w-72 rounded-lg border border-gray-200 px-3 py-2 text-sm"
            />
            <button
              disabled={hubLoading || !effTenant}
              onClick={() => searchHub()}
              className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {hubLoading ? "搜索中…" : "搜索"}
            </button>
            {isAll && (
              <>
                <span className="ml-2 text-xs text-gray-400">或直接填来源：</span>
                <input
                  value={pkgCustom}
                  onChange={(e) => setPkgCustom(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void addToPackage(pkgCustom);
                  }}
                  placeholder="slug / npm:pkg / git:https://… / skills-sh:owner/repo/slug / 本地路径"
                  className="w-96 rounded-lg border border-gray-200 px-3 py-2 font-mono text-xs"
                />
                <button
                  disabled={!pkgCustom.trim() || pkgBusy === "add:" + pkgCustom.trim()}
                  onClick={() => addToPackage(pkgCustom)}
                  className="rounded-lg bg-emerald-50 px-3 py-2 text-sm font-medium text-emerald-600 hover:bg-emerald-100 disabled:opacity-50"
                >
                  加入标准清单
                </button>
              </>
            )}
            <span className="text-xs text-gray-400">数据源 ClawHub（容器内 openclaw CLI）</span>
          </div>

          {hubErr && <div className="rounded-lg bg-amber-50 px-4 py-2 text-sm text-amber-700">{hubErr}</div>}

          {!isAll && (
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-dashed border-gray-200 px-3 py-2">
              <span className="text-xs text-gray-500">广场外来源直接安装到 {tenant}：</span>
              <input
                value={pkgCustom}
                onChange={(e) => setPkgCustom(e.target.value)}
                placeholder="slug / npm:pkg / git:https://… / skills-sh:owner/repo/slug / 本地路径"
                className="w-96 rounded-lg border border-gray-200 px-3 py-1.5 font-mono text-xs"
              />
              <button
                disabled={!pkgCustom.trim() || busy === "hub:" + pkgCustom.trim()}
                onClick={() => installSpecToTenant(pkgCustom.trim())}
                className="rounded-lg bg-emerald-50 px-3 py-1.5 text-xs font-medium text-emerald-600 hover:bg-emerald-100 disabled:opacity-50"
              >
                {busy === "hub:" + pkgCustom.trim() ? "安装中…" : "安装"}
              </button>
              <button
                disabled={!pkgCustom.trim() || pkgBusy === "add:" + pkgCustom.trim()}
                onClick={() => addToPackage(pkgCustom.trim())}
                className="rounded-lg bg-indigo-50 px-3 py-1.5 text-xs font-medium text-indigo-600 hover:bg-indigo-100 disabled:opacity-50"
              >
                加入标准清单
              </button>
            </div>
          )}

          <div className="overflow-x-auto rounded-2xl bg-white shadow-sm ring-1 ring-gray-100">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-gray-100 text-xs text-gray-400">
                  <th className="px-4 py-2 font-medium">名称</th>
                  <th className="hidden px-4 py-2 font-medium lg:table-cell">简介</th>
                  <th className="hidden px-4 py-2 font-medium md:table-cell">作者</th>
                  <th className="px-4 py-2 font-medium">版本</th>
                  <th className="px-4 py-2 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody>
                {hubLoading && (
                  <tr>
                    <td colSpan={5} className="px-4 py-10 text-center text-gray-400">
                      搜索中…
                    </td>
                  </tr>
                )}
                {!hubLoading && hubSearched && hubItems.length === 0 && !hubErr && (
                  <tr>
                    <td colSpan={5} className="px-4 py-10 text-center text-sm text-gray-400">
                      没有匹配的{kindLabel}
                    </td>
                  </tr>
                )}
                {!hubLoading &&
                  !hubSearched &&
                  !hubErr && (
                    <tr>
                      <td colSpan={5} className="px-4 py-10 text-center text-sm text-gray-400">
                        输入关键词搜索，或留空查看热门{kindLabel}
                      </td>
                    </tr>
                  )}
                {hubItems.map((x) => (
                  <tr key={x.spec} className="border-b border-gray-50 hover:bg-gray-50/50">
                    <td className="px-4 py-2.5">
                      <div className="font-medium text-gray-800">{x.displayName}</div>
                      <div className="font-mono text-xs text-gray-400">{x.spec}</div>
                    </td>
                    <td className="hidden max-w-md px-4 py-2.5 lg:table-cell">
                      <span className="line-clamp-2 text-xs text-gray-500">{x.summary}</span>
                    </td>
                    <td className="hidden px-4 py-2.5 font-mono text-xs text-gray-400 md:table-cell">{x.owner}</td>
                    <td className="px-4 py-2.5 text-xs text-gray-500">{x.version}</td>
                    <td className="px-4 py-2.5 text-right">
                      <button
                        disabled={pkgBusy === "add:" + x.spec}
                        onClick={() => addToPackage(x.spec, x.displayName, x.version)}
                        title="加入标准清单后统一批量下发（含休眠租户待办）"
                        className="mr-2 rounded-lg bg-indigo-50 px-3 py-1.5 text-xs font-medium text-indigo-600 hover:bg-indigo-100 disabled:opacity-50"
                      >
                        {pkgBusy === "add:" + x.spec ? "加入中…" : "加入标准清单"}
                      </button>
                      {!isAll && (
                        <button
                          disabled={busy === "hub:" + x.spec}
                          onClick={() => installFromHub(x)}
                          className="rounded-lg bg-emerald-50 px-3 py-1.5 text-xs font-medium text-emerald-600 hover:bg-emerald-100 disabled:opacity-50"
                        >
                          {busy === "hub:" + x.spec ? "安装中…" : "安装"}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <p className="text-xs text-gray-400">
        {isAll
          ? "开关写入出厂模板的 plugins.entries / skills.entries；覆盖保存模板后到「配置同步」页统一下发。"
          : `开关/配置写入租户 openclaw.json 的 plugins.entries / skills.entries（留 .pre-edit 备份）；「全部应用」串行下发到所有租户；
        广场安装走 ClawHub（容器内需在线）；${kindLabel === "插件" ? "插件安装/卸载后自动重启容器" : "技能卸载 = 删除容器内技能目录（不可恢复）"}。`}
      </p>

      {/* ---------- 删除技能条目确认（默认同时从所有租户卸载） ---------- */}
      <Modal
        open={!!pkgDeleteRow}
        onClose={() => {
          if (!pkgBusy) setPkgDeleteRow(null);
        }}
        title={`删除技能 ${pkgDeleteRow?.displayName || pkgDeleteRow?.spec || ""}`}
        maxWidth="max-w-lg"
      >
        <div className="space-y-3 text-sm text-gray-600">
          <p>
            将从标准清单移除 <span className="font-medium text-gray-800">{pkgDeleteRow?.spec}</span>
          </p>
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              checked={pkgDeleteUninstall}
              onChange={(e) => setPkgDeleteUninstall(e.target.checked)}
              className="mt-0.5"
            />
            <span>
              同时从所有租户卸载
              <span className="block text-xs text-gray-400">
                删除租户里的技能目录，不可恢复；不勾选则只移除清单，租户里已装的技能保留。
              </span>
            </span>
          </label>
          <p className="text-xs text-gray-400">
            只是不想让租户继续用、但条目要留在清单里：请用「停用」或「卸载选中」。
          </p>
          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={!!pkgBusy}
              onClick={() => setPkgDeleteRow(null)}
              className="rounded-lg bg-gray-100 px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-200 disabled:opacity-40"
            >
              取消
            </button>
            <button
              type="button"
              disabled={!!pkgBusy}
              onClick={() => pkgDeleteRow && void removeFromPackage(pkgDeleteRow, !pkgDeleteUninstall)}
              className="rounded-lg bg-rose-600 px-4 py-2 text-sm font-medium text-white hover:bg-rose-700 disabled:opacity-50"
            >
              {pkgBusy ? "删除中…" : "删除"}
            </button>
          </div>
        </div>
      </Modal>

      {/* ---------- 技能依赖声明编辑 ---------- */}
      <Modal open={!!depsEditor} onClose={() => setDepsEditor(null)} title={`依赖声明：${depsEditor?.displayName || depsEditor?.spec || ""}`} maxWidth="max-w-2xl">
        <div className="space-y-3">
          <p className="text-xs text-gray-500">
            每行一个 Python 包，可带版本要求，例如 <code className="rounded bg-gray-100 px-1">pandas</code>、{" "}
            <code className="rounded bg-gray-100 px-1">openpyxl&gt;=3.1</code>、<code className="rounded bg-gray-100 px-1">pillow==10.4.0</code>。
            留空 = 只用公共依赖。保存后到「技能依赖」点「生成新版本」才生效。
          </p>
          <textarea
            value={depsEditorText}
            disabled={depsEditorFileSourced}
            onChange={(e) => setDepsEditorText(e.target.value)}
            rows={10}
            spellCheck={false}
            placeholder="pandas"
            className="w-full rounded-lg border border-gray-200 px-3 py-2 font-mono text-xs disabled:bg-gray-50 disabled:text-gray-400"
          />
          {depsEditorFileSourced && (
            <p className="text-xs text-amber-600">该自研技能的宿主目录里有 requirements.txt，以文件为准，这里只读。要修改请改文件或重新上传技能包。</p>
          )}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setDepsEditor(null)}
              className="rounded-lg bg-gray-100 px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-200"
            >
              取消
            </button>
            {!depsEditorFileSourced && (
              <button
                type="button"
                disabled={!!pkgBusy}
                onClick={() => void saveDepsEditor()}
                className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                保存
              </button>
            )}
          </div>
        </div>
      </Modal>

      {/* ---------- 配置编辑弹窗 ---------- */}
      <Modal
        open={!!configItem}
        onClose={() => setConfigItem(null)}
        title={`配置：${configItem?.name ?? ""}（${kind === "skills" ? "skills.entries" : "plugins.entries.config"}）`}
        maxWidth="max-w-3xl"
      >
        <div className="space-y-3">
          {configErr && <div className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{configErr}</div>}
          {/* ---------- 声明来源（C：让用户看到「这是官方声明的」） ---------- */}
          {!configLoading && kind === "skills" && skillDecl && (
            <div className="rounded-lg border border-gray-200 bg-gray-50/70 px-3 py-2 text-xs text-gray-600">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-gray-700">声明来源</span>
                <code className="rounded bg-white px-1 py-0.5 text-[11px] text-gray-500 ring-1 ring-gray-200">
                  {skillDecl.filePath || "SKILL.md"}
                </code>
                {skillDecl.homepage && (
                  <a href={skillDecl.homepage} target="_blank" rel="noreferrer" className="text-[11px] text-indigo-500 hover:underline">
                    官方文档 ↗
                  </a>
                )}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-1">
                {(skillDecl.requires?.env || []).map((e) => (
                  <span key={e} className="rounded bg-white px-1.5 py-0.5 text-[11px] text-gray-600 ring-1 ring-gray-200">
                    需 Key：{e}
                  </span>
                ))}
                {(skillDecl.requires?.bins || []).map((b) => (
                  <span key={b} className="rounded bg-white px-1.5 py-0.5 text-[11px] text-gray-500 ring-1 ring-gray-200">
                    需命令：{b}
                  </span>
                ))}
                {(skillDecl.requires?.anyBins || []).length ? (
                  <span className="rounded bg-white px-1.5 py-0.5 text-[11px] text-gray-500 ring-1 ring-gray-200">
                    需其一：{skillDecl.requires!.anyBins!.join(" / ")}
                  </span>
                ) : null}
                {(skillDecl.requires?.os || []).length ? (
                  <span className="rounded bg-white px-1.5 py-0.5 text-[11px] text-gray-500 ring-1 ring-gray-200">
                    仅 {(skillDecl.requires!.os || []).join(" / ")}
                  </span>
                ) : null}
                {!skillDecl.requires?.env?.length && !skillDecl.requires?.bins?.length && (
                  <span className="text-[11px] text-gray-400">此技能未声明 Key/命令依赖</span>
                )}
              </div>
              {skillDecl.frontmatter && (
                <>
                  <button onClick={() => setDeclOpen((v) => !v)} className="mt-1 text-[11px] text-indigo-600 hover:underline">
                    {declOpen ? "收起 frontmatter 原文" : "查看 frontmatter 原文"}
                  </button>
                  {declOpen && (
                    <pre className="mt-1 max-h-56 overflow-auto whitespace-pre-wrap rounded bg-white p-2 font-mono text-[11px] leading-4 text-gray-600 ring-1 ring-gray-200">
                      {skillDecl.frontmatter}
                    </pre>
                  )}
                </>
              )}
            </div>
          )}
          {!configLoading && kind === "plugins" && pluginMeta && (
            <div className="rounded-lg border border-gray-200 bg-gray-50/70 px-3 py-2 text-xs text-gray-600">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-gray-700">声明来源</span>
                <code className="rounded bg-white px-1 py-0.5 text-[11px] text-gray-500 ring-1 ring-gray-200">
                  plugins info · configUiHints / configJsonSchema
                </code>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-1">
                {Object.entries(pluginMeta.hints || {})
                  .filter(([, h]) => h?.sensitive)
                  .map(([p]) => (
                    <span key={p} className={`rounded px-1.5 py-0.5 text-[11px] ${p.includes("*") ? "bg-amber-50 text-amber-700" : "bg-rose-50 text-rose-600"}`}>
                      需密钥：{p}
                      {p.includes("*") ? "（JSON）" : ""}
                    </span>
                  ))}
                {!Object.values(pluginMeta.hints || {}).some((h) => h?.sensitive) && (
                  <span className="text-[11px] text-gray-400">此插件未声明敏感字段</span>
                )}
              </div>
              <button onClick={() => setDeclOpen((v) => !v)} className="mt-1 text-[11px] text-indigo-600 hover:underline">
                {declOpen ? "收起 schema 原文" : "查看 configJsonSchema 原文"}
              </button>
              {declOpen && (
                <pre className="mt-1 max-h-56 overflow-auto whitespace-pre-wrap rounded bg-white p-2 font-mono text-[11px] leading-4 text-gray-600 ring-1 ring-gray-200">
                  {JSON.stringify(pluginMeta.schema ?? {}, null, 2)}
                </pre>
              )}
            </div>
          )}
          {configLoading ? (
            <div className="py-10 text-center text-sm text-gray-400">加载配置中…</div>
          ) : (
            <>
              {kind === "plugins" && Object.keys(pluginHints).length > 0 && (
                <div className="flex gap-2">
                  <button
                    onClick={() => setConfigMode("form")}
                    className={`rounded-lg px-3 py-1.5 text-xs font-medium ${configMode === "form" ? "bg-indigo-600 text-white" : "bg-white text-gray-600 ring-1 ring-gray-200"}`}
                  >
                    密钥字段（推荐）
                  </button>
                  <button
                    onClick={() => setConfigMode("json")}
                    className={`rounded-lg px-3 py-1.5 text-xs font-medium ${configMode === "json" ? "bg-indigo-600 text-white" : "bg-white text-gray-600 ring-1 ring-gray-200"}`}
                  >
                    JSON 全文
                  </button>
                </div>
              )}
              {kind === "plugins" && configMode === "form" ? (
                <div className="space-y-3">
                  <div className="rounded-lg bg-blue-50 px-3 py-2 text-xs text-blue-800">
                    以下字段由插件声明为敏感（configUiHints.sensitive）。填写后密钥加密存入凭据库，
                    配置里只写 <code className="rounded bg-white/70 px-1">{"${NAME}"}</code> 引用，由 docker run -e 注入容器（会重建一次容器）。
                  </div>
                  {pluginWildcard.length > 0 && (
                    <div className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
                      下列敏感字段是数组/通配路径，无法用表单逐个填写，请切到「JSON 全文」并在对应位置写{" "}
                      <code className="rounded bg-white/70 px-1">{"${NAME}"}</code> 引用：{" "}
                      <span className="font-mono">{pluginWildcard.join("、")}</span>
                    </div>
                  )}
                  {Object.entries(pluginHints).map(([path, hint]) => {
                    const bound = pluginBound[path];
                    const env = guessEnvName(configItem?.id || configItem?.name || "", path, hint.help);
                    return (
                      <div key={path}>
                        <label className="mb-1 block text-xs font-medium text-gray-600">{hint.label || path}</label>
                        <input
                          type="password"
                          value={pluginValues[path] || ""}
                          onChange={(e) => setPluginValues((prev) => ({ ...prev, [path]: e.target.value }))}
                          placeholder={bound ? `已绑定 ${bound}（留空保持）` : hint.placeholder || `粘贴密钥，将存为 ${env}`}
                          className="w-full rounded-lg border border-gray-200 px-3 py-2 font-mono text-sm"
                        />
                        <p className="mt-1 text-xs text-gray-400">
                          {hint.help || ""}
                          {hint.help ? " · " : ""}凭据名 <code className="rounded bg-gray-100 px-1">{env}</code>
                          {bound ? `（当前引用 ${bound}）` : ""}
                        </p>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <>
                  <textarea
                    value={configText}
                    onChange={(e) => setConfigText(e.target.value)}
                    spellCheck={false}
                    className="block min-h-[280px] w-full resize-y rounded-lg border border-gray-200 bg-gray-50 p-3 font-mono text-xs leading-5 text-gray-800 focus:border-blue-400 focus:outline-none"
                  />
                  <p className="text-xs text-gray-400">
                    JSON 格式；整体替换该段配置。留空对象 {} 或保存 null 表示删除配置段。
                    密钥请写 <code className="rounded bg-gray-100 px-1">{"${ENV_NAME}"}</code> 引用凭据库，不要写明文。
                  </p>
                </>
              )}
              <div className="flex justify-end gap-2">
                <button
                  onClick={() => setConfigItem(null)}
                  className="rounded-lg bg-gray-100 px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-200"
                >
                  取消
                </button>
                <button
                  disabled={configSaving}
                  onClick={kind === "plugins" && configMode === "form" ? savePluginSecrets : saveConfig}
                  className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                >
                  {configSaving ? "保存中…" : kind === "plugins" && configMode === "form" ? "保存并注入容器" : "保存配置"}
                </button>
              </div>
            </>
          )}
        </div>
      </Modal>

      {/* ---------- 技能密钥绑定弹窗（2026-12-01） ---------- */}
      <Modal
        open={!!secretItem}
        onClose={() => setSecretItem(null)}
        title={`绑定密钥：${secretItem?.name ?? ""}`}
        maxWidth="max-w-xl"
      >
        <div className="space-y-3">
          {secretErr && <div className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{secretErr}</div>}
          <div className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
            该技能在容器内声明了下列环境变量依赖。填写后加密存入凭据库并重建容器注入（约 10–30 秒），
            重新加载清单后「缺 Key」标记会消失。
          </div>
          {(secretItem ? declEnvsOf(secretItem) : []).map((env) => (
            <div key={env}>
              <label className="mb-1 flex items-center gap-2 text-xs font-medium text-gray-600">
                <code className="rounded bg-gray-100 px-1.5 py-0.5">{env}</code>
                {secretKnown[env] && (
                  <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[11px] text-emerald-600">凭据已存在，留空保持</span>
                )}
              </label>
              <input
                type="password"
                value={secretInputs[env] || ""}
                onChange={(e) => setSecretInputs((prev) => ({ ...prev, [env]: e.target.value }))}
                placeholder={secretKnown[env] ? "••••••（不修改请留空）" : "粘贴密钥"}
                className="w-full rounded-lg border border-gray-200 px-3 py-2 font-mono text-sm"
              />
            </div>
          ))}
          {secretItem && declEnvsOf(secretItem).length === 0 && (
            <p className="text-xs text-gray-400">该技能未声明环境变量依赖。</p>
          )}
          <div className="flex items-center justify-between pt-1">
            <button
              onClick={() => {
                setSecretItem(null);
                setView("secrets");
              }}
              className="text-xs text-indigo-600 hover:underline"
            >
              到凭据库管理
            </button>
            <div className="flex gap-2">
              <button
                onClick={() => setSecretItem(null)}
                className="rounded-lg bg-gray-100 px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-200"
              >
                取消
              </button>
              <button
                disabled={secretSaving}
                onClick={saveSecretBind}
                className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
              >
                {secretSaving ? "保存中…" : "保存并注入"}
              </button>
            </div>
          </div>
        </div>
      </Modal>
    </div>
  );
}
