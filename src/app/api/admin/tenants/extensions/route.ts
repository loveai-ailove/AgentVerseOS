import { NextResponse } from "next/server";
import { handleApiError } from "@/lib/api";
import { requireApiPermission } from "@/lib/auth/api-auth";
import { getCurrentUser } from "@/lib/auth/current-user";
import { logOperation } from "@/lib/logger";
import { OperType } from "@/generated/prisma/client";
import { tenantConfigGet, type ConfigRestartMode } from "@/lib/tenant/ops";
import {
  TEMPLATE_TENANT_ID,
  getTemplateExtensionSwitches,
  pickRunningTenantId,
  saveTemplateExtensionSwitches,
} from "@/lib/tenant/agent-template";
import {
  bulkApply,
  getPluginConfig,
  getPluginMeta,
  getSkillConfig,
  listPlugins,
  listPluginSecretNeeds,
  listSkillDeclarations,
  listSkills,
  savePluginConfig,
  saveSkillConfig,
  setExtensionsEnabled,
  setPluginEnabled,
  setSkillEnabled,
  type BulkResult,
} from "@/lib/tenant/agent-config";

function parseRestart(v: unknown): ConfigRestartMode {
  if (v === "always") return "always";
  if (v === "if-running") return "if-running";
  return "never";
}

/** 点路径取值（插件 config 字段如 webSearch.apiKey） */
function readDot(obj: any, p: string): unknown {
  return p.split(".").reduce<any>((o, k) => (o && typeof o === "object" ? o[k] : undefined), obj);
}
function isEmptyValue(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === "string" && !v.trim());
}

/**
 * 已声明密钥字段里当前还没填的那些（列表排序/徽标用）
 * 读一次租户 openclaw.json（纯文件读），读不到就当作全部待填
 */
async function pendingSecretFields(
  tenantId: string,
  secrets: Record<string, { path: string }[]>,
): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  if (!Object.keys(secrets).length) return out;
  let entries: Record<string, any> = {};
  try {
    const { config } = await tenantConfigGet(tenantId);
    entries = ((config as any).plugins?.entries ?? {}) as Record<string, any>;
  } catch {
    for (const [pid, fields] of Object.entries(secrets)) out[pid] = fields.map((f) => f.path);
    return out;
  }
  for (const [pid, fields] of Object.entries(secrets)) {
    const cfg = entries[pid]?.config ?? {};
    // 通配字段（accounts.*.password）无法按点路径判定，忽略
    const miss = fields.filter((f) => !f.path.includes("*") && isEmptyValue(readDot(cfg, f.path))).map((f) => f.path);
    if (miss.length) out[pid] = miss;
  }
  return out;
}

/**
 * 插件 & 技能统一管理
 * GET ?tenant=&kind=plugins|skills → { container, running, items }
 *   容器未运行时返回 { running:false }（UI 引导启动）
 * GET ?tenant=__all__&kind= → 清单取第一个运行中容器的 CLI，开关状态改为模板值
 *   （模板未显式设置的条目保持清单实际值）
 * GET ?tenant=&kind=&id=&what=config → { config }  读插件/技能额外配置
 * GET ?tenant=&kind=&id=&what=meta   → { meta }    插件可配置字段提示（sensitive 自动识别密钥字段）
 * GET ?tenant=&kind=skills&what=declarations → { declarations }  全部技能的 SKILL.md 声明（依赖全集）
 * GET ?tenant=&kind=skills&id=&what=declaration → { declaration }  单个技能声明 + frontmatter 原文
 * GET ?tenant=&kind=plugins → { items, secrets, todo }  secrets = 各插件声明的密钥字段（5 分钟缓存），
 *   todo = 其中尚未填写的字段（列表把「已启用且待配置」排最前）
 * POST { tenant:"__all__", kind, entries: { id: bool } } → 整图写入模板开关（新版本，不碰容器）
 * POST { tenant, kind, id, enabled, restart } → { status }  单租户开关
 * POST { tenant, kind, batch: { id: bool }, restart } → { status }  批量开关（一次写配置+一次重启）
 * POST { tenantIds:[...], kind, id, enabled, restart } → { applied, failed }  批量
 * POST { tenant, kind, id, config, restart } → { status }  保存额外配置（整体替换）
 */
export async function GET(request: Request) {
  try {
    await requireApiPermission("tenant:ext:list");
    const params = new URL(request.url).searchParams;
    const tenant = String(params.get("tenant") || "").trim();
    const kind = String(params.get("kind") || "plugins").trim();
    if (!tenant) throw new Error("缺少 tenant 参数");
    if (params.get("what") === "meta") {
      const id = String(params.get("id") || "").trim();
      if (!id) throw new Error("缺少 id 参数");
      // 模板模式：元信息与清单一致，取第一个运行中容器
      const who = tenant === TEMPLATE_TENANT_ID ? await pickRunningTenantId() : tenant;
      if (!who) throw new Error("CONTAINER_NOT_RUNNING");
      return NextResponse.json({ meta: await getPluginMeta(who, id) });
    }
    // 技能声明全集（SKILL.md 的 requires/primaryEnv/homepage）：列表页常显用
    if (params.get("what") === "declarations") {
      const who = tenant === TEMPLATE_TENANT_ID ? await pickRunningTenantId() : tenant;
      if (!who) throw new Error("CONTAINER_NOT_RUNNING");
      const d = await listSkillDeclarations(who);
      return NextResponse.json({ container: d.container, declarations: d.declarations });
    }
    // 单个技能声明（含 frontmatter 原文），供配置弹窗「声明来源」展示
    if (params.get("what") === "declaration") {
      const id = String(params.get("id") || "").trim();
      if (!id) throw new Error("缺少 id 参数");
      const who = tenant === TEMPLATE_TENANT_ID ? await pickRunningTenantId() : tenant;
      if (!who) throw new Error("CONTAINER_NOT_RUNNING");
      const d = await listSkillDeclarations(who);
      const declaration = d.declarations[id];
      if (!declaration) throw new Error(`未找到技能 ${id} 的声明（SKILL.md）`);
      return NextResponse.json({ declaration });
    }
    if (params.get("what") === "config") {
      const id = String(params.get("id") || "").trim();
      if (!id) throw new Error("缺少 id 参数");
      // 模板模式与清单一致：读第一个运行中容器的实际配置
      const who = tenant === TEMPLATE_TENANT_ID ? await pickRunningTenantId() : tenant;
      if (!who) throw new Error("CONTAINER_NOT_RUNNING");
      const config = kind === "skills" ? await getSkillConfig(who, id) : await getPluginConfig(who, id);
      return NextResponse.json({ config });
    }
    // 「所有租户」= 模板修改模式：清单用第一个运行中容器，开关状态取模板值
    let listTenant: string | null = tenant;
    let templateMode = false;
    if (tenant === TEMPLATE_TENANT_ID) {
      templateMode = true;
      listTenant = await pickRunningTenantId();
      if (!listTenant) {
        return NextResponse.json({ running: false, items: [], switches: await getTemplateExtensionSwitches(kind === "skills" ? "skills" : "plugins") });
      }
    }
    const listKind = kind === "skills" ? "skills" : "plugins";
    // 插件：并行拉「密钥需求」标记（5 分钟缓存；拿不到不影响列表）
    const secretNeedsP = listKind === "plugins"
      ? listPluginSecretNeeds(listTenant).catch(() => ({}) as Record<string, never>)
      : Promise.resolve({} as Record<string, never>);
    try {
      if (templateMode) {
        // 开关覆盖为模板值（模板未显式设置的条目保持 CLI 清单实际值）
        const switches = await getTemplateExtensionSwitches(listKind);
        if (kind === "skills") {
          const d = await listSkills(listTenant);
          d.skills.forEach((s) => {
            if (s.name in switches) s.enabled = switches[s.name];
          });
          d.skills.sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name));
          return NextResponse.json({ running: true, items: d.skills, switches });
        }
        const [d, secrets] = await Promise.all([listPlugins(listTenant), secretNeedsP]);
        d.plugins.forEach((p) => {
          const id = p.id || p.name;
          if (id in switches) p.enabled = switches[id];
        });
        const todo = await pendingSecretFields(listTenant, secrets);
        d.plugins.sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name));
        return NextResponse.json({ running: true, items: d.plugins, switches, secrets, todo });
      }
      if (kind === "skills") {
        const d = await listSkills(tenant);
        return NextResponse.json({ running: true, items: d.skills });
      }
      const [d, secrets] = await Promise.all([listPlugins(tenant), secretNeedsP]);
      const todo = await pendingSecretFields(tenant, secrets);
      return NextResponse.json({ running: true, items: d.plugins, secrets, todo });
    } catch (e) {
      if ((e as Error).message === "CONTAINER_NOT_RUNNING") {
        return NextResponse.json(templateMode ? { running: false, items: [], switches: await getTemplateExtensionSwitches(listKind) } : { running: false, items: [] });
      }
      throw e;
    }
  } catch (e) {
    return handleApiError(e, "加载清单失败");
  }
}

export async function POST(request: Request) {
  const t0 = Date.now();
  try {
    await requireApiPermission("tenant:ext:manage");
    const body = (await request.json().catch(() => ({}))) as {
      tenant?: string;
      tenantIds?: string[];
      kind?: "plugins" | "skills";
      id?: string;
      enabled?: boolean;
      restart?: ConfigRestartMode;
      config?: Record<string, unknown> | null;
      /** 「所有租户」（模板模式）：整图开关 */
      entries?: Record<string, boolean>;
      /** 批量开关：{ [id]: enabled }（一次写配置 + 一次重启） */
      batch?: Record<string, boolean>;
      note?: string;
    };
    const kind = body.kind === "skills" ? "skills" : "plugins";
    const id = String(body.id || "").trim();
    const restart = parseRestart(body.restart);

    // 「所有租户」= 模板修改模式：整图写入模板开关（校验后新版本，不碰容器）
    if (String(body.tenant || "").trim() === TEMPLATE_TENANT_ID) {
      if (!body.entries || typeof body.entries !== "object") throw new Error("缺少 entries（开关图）");
      const user = await getCurrentUser();
      const row = await saveTemplateExtensionSwitches(
        kind,
        body.entries,
        typeof body.note === "string" && body.note.trim() ? body.note.trim().slice(0, 200) : null,
        user?.username ?? "unknown",
      );
      await logOperation({
        module: "租户管理",
        operType: OperType.UPDATE,
        description: `模板 v${row.version} ${kind === "skills" ? "技能" : "插件"}开关保存（${Object.keys(body.entries).length} 项）`,
        request,
        costTime: Date.now() - t0,
      });
      return NextResponse.json({ status: "template", template: row });
    }

    // 保存额外配置（整体替换；config 字段存在才处理，区别于开关）
    if (body.config !== undefined) {
      if (!id) throw new Error("缺少 id");
      const tenant = String(body.tenant || "").trim();
      if (!tenant) throw new Error("缺少 tenant");
      const status =
        kind === "skills"
          ? await saveSkillConfig(tenant, id, body.config, restart)
          : await savePluginConfig(tenant, id, body.config, restart);
      await logOperation({
        module: "租户管理",
        operType: OperType.UPDATE,
        description: `保存${kind === "skills" ? "技能" : "插件"}配置 ${tenant}:${id}`,
        request,
        costTime: Date.now() - t0,
      });
      return NextResponse.json({ status });
    }

    // 批量开关（一次写配置 + 一次重启）
    if (body.batch && typeof body.batch === "object") {
      const tenant = String(body.tenant || "").trim();
      if (!tenant) throw new Error("缺少 tenant");
      if (tenant === TEMPLATE_TENANT_ID) throw new Error("模板模式请用 entries 整图保存");
      const status = await setExtensionsEnabled(tenant, kind, body.batch, restart);
      await logOperation({
        module: "租户管理",
        operType: OperType.UPDATE,
        description: `批量${kind === "skills" ? "技能" : "插件"}开关 ${Object.keys(body.batch).length} 项 @${tenant}`,
        request,
        costTime: Date.now() - t0,
      });
      return NextResponse.json({ status });
    }

    const enabled = body.enabled === true;
    if (!id) throw new Error("缺少 id");

    const one = (tid: string) =>
      kind === "skills"
        ? setSkillEnabled(tid, id, enabled, restart)
        : setPluginEnabled(tid, id, enabled, restart);

    let result: { status?: string } | BulkResult;
    if (Array.isArray(body.tenantIds) && body.tenantIds.length) {
      result = await bulkApply(
        body.tenantIds.map((s) => String(s).trim()).filter(Boolean),
        one,
      );
    } else {
      const tenant = String(body.tenant || "").trim();
      if (!tenant) throw new Error("缺少 tenant");
      result = { status: await one(tenant) };
    }

    await logOperation({
      module: "租户管理",
      operType: OperType.UPDATE,
      description: `插件/技能 ${kind}:${id} → ${enabled ? "启用" : "禁用"}（${
        "applied" in result ? `批量 ${result.applied.length} 个` : String(body.tenant)
      }）`,
      request,
      costTime: Date.now() - t0,
    });
    return NextResponse.json(result);
  } catch (e) {
    return handleApiError(e, "保存失败");
  }
}
