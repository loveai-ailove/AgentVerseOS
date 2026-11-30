/**
 * 插件/技能广场（ClawHub 搜索/安装/卸载，2026-11-26）
 *
 * 全部在租户容器内以 node 用户执行 openclaw CLI（ClawHub 为默认源）：
 *   搜索   plugins search / skills search --json --limit
 *   安装   plugins install <spec> --accept-capabilities
 *          skills install <ref>
 *   卸载   plugins uninstall <id> --force
 *          skills：无 uninstall 子命令 → 物理删除 state 卷内技能目录
 *
 * 插件安装/卸载改的是运行时插件集，容器在线时重启生效；
 * 容器休眠时操作不可用（UI 引导先启动）。
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { run, containerState, waitForGateway, resolveStateDir, stateRootDir, resolveContainerName, resolveContainerIp } from "./docker";
import { prisma } from "@/lib/prisma";

export interface HubResultItem {
  name: string;
  displayName: string;
  summary: string;
  version: string;
  owner: string;
  kind: "plugin" | "skill";
  spec: string; // 安装用的 spec
}

async function ensureRunning(tenantId: string): Promise<string> {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) throw new Error(`租户 ${tenantId} 不存在`);
  const name = resolveContainerName(tenant);
  if ((await containerState(name)) !== "running") {
    throw new Error("CONTAINER_NOT_RUNNING");
  }
  return name;
}

/** 重启容器并等健康（在线时） */
async function restartTenant(tenantId: string): Promise<void> {
  const name = await ensureRunning(tenantId);
  const { code, stderr } = await run("docker", ["restart", name], 90_000);
  if (code !== 0) throw new Error(`容器重启失败: ${stderr.slice(-300)}`);
  const t = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (t) await waitForGateway(resolveContainerIp(t), 18789, 120_000);
}

/** ClawHub 搜索（容器需在线；query 为空 = 热门列表） */
export async function hubSearch(
  tenantId: string,
  kind: "plugin" | "skill",
  query: string,
  limit = 20,
): Promise<{ items: HubResultItem[]; error?: string }> {
  const name = await ensureRunning(tenantId);
  const q = String(query || "").trim().slice(0, 120);
  // 2026.11.x CLI 的 plugins search 必须带关键词（无热门列表），空查询会报 Usage 错误
  if (kind === "plugin" && !q) {
    return { items: [], error: "插件搜索需要输入关键词（ClawHub 插件没有热门列表）" };
  }
  const n = Math.min(Math.max(Number(limit) || 20, 1), 50);
  const cmd = kind === "plugin" ? ["plugins", "search"] : ["skills", "search"];
  const args = ["exec", "--user", "node", name, "openclaw", ...cmd];
  if (q) args.push(q);
  args.push("--json", "--limit", String(n));
  const { code, stdout, stderr } = await run("docker", args, 60_000);
  if (code !== 0) {
    return { items: [], error: `搜索失败: ${stderr.slice(-300) || stdout.slice(-300)}` };
  }
  let d: any;
  try {
    d = JSON.parse(stdout || "{}");
  } catch {
    return { items: [], error: "搜索结果解析失败（CLI 输出异常）" };
  }
  const raw: any[] = Array.isArray(d.results) ? d.results : Array.isArray(d) ? d : [];
  const items: HubResultItem[] = raw
    .map((r) => {
      const p = r.package ?? r ?? {}; // plugins 包一层 package；skills 直接
      const owner = String(p.owner?.username ?? (typeof p.owner === "string" ? p.owner : "") ?? "");
      const slug = String(p.slug ?? p.name ?? "");
      return {
        name: String(p.name ?? slug),
        displayName: String(p.displayName ?? p.name ?? slug),
        summary: String(p.summary ?? p.description ?? "").slice(0, 300),
        version: String(p.latestVersion ?? p.version ?? ""),
        owner,
        kind,
        spec: kind === "plugin" ? slug : owner && slug ? `@${owner}/${slug}` : slug,
      };
    })
    .filter((x) => x.name);
  return { items };
}

/** 安装插件（ClawHub 默认源；完成后重启容器加载） */
export async function installPlugin(tenantId: string, spec: string): Promise<{ status: string; output: string }> {
  const name = await ensureRunning(tenantId);
  const s = String(spec || "").trim();
  if (!s || /\s/.test(s)) throw new Error("插件 spec 不合法（含空格）");
  const { code, stdout, stderr } = await run(
    "docker",
    ["exec", "--user", "node", name, "openclaw", "plugins", "install", s, "--accept-capabilities"],
    300_000,
  );
  if (code !== 0) throw new Error(`插件安装失败: ${stderr.slice(-400) || stdout.slice(-400)}`);
  await restartTenant(tenantId);
  return { status: "installed+restarted", output: stdout.slice(-500) };
}

/** 安装技能（ClawHub 默认源；技能按会话加载，无需重启） */
export async function installSkill(tenantId: string, ref: string): Promise<{ status: string; output: string }> {
  const name = await ensureRunning(tenantId);
  const r = String(ref || "").trim();
  if (!r || /\s/.test(r)) throw new Error("技能 ref 不合法（含空格）");
  const { code, stdout, stderr } = await run(
    "docker",
    ["exec", "--user", "node", name, "openclaw", "skills", "install", r],
    180_000,
  );
  if (code !== 0) throw new Error(`技能安装失败: ${stderr.slice(-400) || stdout.slice(-400)}`);
  return { status: "installed", output: stdout.slice(-500) };
}

/** 卸载插件（--force 免交互；完成后重启容器） */
export async function uninstallPlugin(tenantId: string, pluginId: string): Promise<{ status: string; output: string }> {
  const name = await ensureRunning(tenantId);
  const id = String(pluginId || "").trim();
  if (!id || /\s/.test(id)) throw new Error("插件 id 不合法");
  const { code, stdout, stderr } = await run(
    "docker",
    ["exec", "--user", "node", name, "openclaw", "plugins", "uninstall", id, "--force"],
    120_000,
  );
  if (code !== 0) throw new Error(`插件卸载失败: ${stderr.slice(-400) || stdout.slice(-400)}`);
  await restartTenant(tenantId);
  return { status: "uninstalled+restarted", output: stdout.slice(-500) };
}

/**
 * 卸载技能：物理删除 state 卷内技能目录。
 * 目录定位优先 skills list --json 的 path 字段，回退 workspace/skills/<slug>；
 * 只允许删除 state 卷（/home/node/.openclaw）内的路径，防误删。
 */
export async function uninstallSkill(tenantId: string, slug: string): Promise<{ status: string; output: string }> {
  const name = await ensureRunning(tenantId);
  const s = String(slug || "").trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(s)) throw new Error("技能名不合法");

  const probe = `
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
let dir = "";
try {
  const out = execFileSync("openclaw", ["skills", "list", "--json"], { encoding: "utf8", timeout: 30000 });
  const d = JSON.parse(out);
  const sk = (d.skills || []).find(x => x.name === ${JSON.stringify(s)});
  if (sk?.path) dir = String(sk.path);
} catch {}
if (!dir) dir = "/home/node/.openclaw/workspace/skills/" + ${JSON.stringify(s)};
if (!fs.existsSync(dir)) { console.error("SKILL_NOT_FOUND"); process.exit(2); }
console.log(JSON.stringify({ dir }));
`;
  const { code, stdout, stderr } = await run("docker", ["exec", "--user", "node", name, "node", "-e", probe], 60_000);
  if (code === 2) throw new Error(`技能 ${s} 未找到（bundled 技能不能卸载，可禁用）`);
  if (code !== 0) throw new Error(`定位技能目录失败: ${stderr.slice(-300)}`);
  const { dir } = JSON.parse(stdout || "{}") as { dir: string };
  const rel = dir.replace(/^\/home\/node\/\.openclaw\/+/, "");
  if (!rel || rel.startsWith("..") || dir !== path.posix.join("/home/node/.openclaw", rel)) {
    throw new Error(`技能目录 ${dir} 不在 state 卷内，拒绝删除`);
  }
  const stateDir = await resolveStateDir(tenantId, stateRootDir());
  const hostPath = path.join(stateDir, rel);
  // 二次确认宿主路径确实在 stateDir 内（path.join 归一化后前缀校验）
  if (!hostPath.startsWith(stateDir + path.sep)) throw new Error(`路径校验失败，拒绝删除 ${hostPath}`);
  await fsp.rm(hostPath, { recursive: true, force: true });
  if (await fsp.stat(hostPath).then(() => true, () => false)) {
    throw new Error(`删除后仍存在，操作未生效（${hostPath}）`);
  }
  await run("chown", ["-R", "1000:1000", stateDir], 30_000).catch(() => undefined);
  return { status: "uninstalled", output: `已删除 ${dir}` };
}
