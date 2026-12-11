/**
 * 技能依赖管理：清单解析、版本目录、生成、校验、切换、回滚（2026-12-11，第二、三阶段）。
 *
 * 目录结构（宿主 <local-skills>/_deps，随 local-skills 只读挂载为容器内 /opt/local-skills/_deps）：
 *   base.txt                 基础依赖清单（requirements.txt 写法）
 *   settings.json            生成设置（pip 源地址）
 *   hook.py                  技能专属依赖的加载钩子（由容器内 skill-deps.pth 的第二行加载）
 *   python -> releases/<编号>/python    当前生效版本的链接；切换版本只改链接，租户里的路径文件不用动
 *   releases/<编号>/         一个版本 = 公共依赖快照：base.txt、plan.json、requirements.lock、python/、release.json
 *     packages/<技能名>/python        与公共依赖冲突的技能的专属依赖（含自己的锁文件）
 *   packages/<技能名>/current -> ../../releases/<编号>/packages/<技能名>   该技能当前生效的专属依赖
 *
 * 依赖归属：基础清单和各技能声明里版本要求兼容的包进公共依赖；有冲突的技能整份声明单独生成专属依赖，
 * 由钩子在该技能目录下运行时插到模块搜索最前面。技能之间按标准清单顺序处理，先处理的进公共依赖。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { prisma } from "@/lib/prisma";
import { errMsg, run, env, stateRootDir } from "./docker";
import { activeImage } from "./catalog";

export const DEPS_SUBDIR = "_deps";
export const DEFAULT_INDEX_URL = "https://mirrors.aliyun.com/pypi/simple/";
/** 生成依赖用的临时镜像：须与租户镜像的 Python 小版本一致（租户镜像为 3.13） */
const BUILD_IMAGE = "python:3.13-slim";
/** 生成后默认保留的旧版本数（不含当前生效版本） */
const KEEP_RELEASES = 3;
const MAX_DEPS_CHARS = 4000;
const MAX_DEPS_LINES = 100;

const F_BASE = "base.txt";
const F_HOOK = "hook.py";
const F_SETTINGS = "settings.json";
const F_LOCK = "requirements.lock";
const F_RELEASE = "release.json";
const F_PLAN = "plan.json";
const F_VERIFY = "verify.py";
const D_RELEASES = "releases";
const D_PYTHON = "python";
const D_PACKAGES = "packages";

export function depsRoot(): string {
  return path.join(localSkillsDir(), DEPS_SUBDIR);
}

/** 与 local-skills.ts 的 localSkillsDir 同值（不直接引用，避免两模块互相引用） */
function localSkillsDir(): string {
  return env("LOCAL_SKILLS_DIR", path.join(stateRootDir(), "local-skills"));
}

/* ---------------- 需求清单解析 ---------------- */

export interface Spec {
  op: "==" | ">=" | "<=" | ">" | "<" | "!=";
  ver: string;
}

export interface Req {
  /** 规范化包名（小写，- 连接） */
  name: string;
  /** 去掉注释和首尾空白后的原行 */
  raw: string;
  /** 版本要求原文 */
  spec: string;
  specs: Spec[] | null;
  /** 无法离线判断的写法（URL、~= 之外的不支持写法等）：交给 pip 处理，不参与冲突判断 */
  unknown: boolean;
}

export interface ParsedReqs {
  reqs: Req[];
  /** 写法有误、已忽略的行 */
  issues: string[];
}

export function canonicalName(name: string): string {
  return name.trim().replace(/[-_.]+/g, "-").toLowerCase();
}

/** 解析一条版本要求（"==1.2" / ">=1,<2"）；不支持的写法返回 null */
export function parseSpecifiers(spec: string): Spec[] | null {
  const s = spec.trim();
  if (!s) return [];
  const out: Spec[] = [];
  for (const part of s.split(",")) {
    const m = /^(===|==|>=|<=|!=|~=|>|<)\s*([^\s,]+)$/.exec(part.trim());
    if (!m) return null;
    const [, op, ver] = m;
    if (!/^[0-9][0-9A-Za-z.!+*_-]*$/.test(ver.replace(/\.\*$/, ""))) return null;
    if (op === "===") return null;
    if (op === "!=") out.push({ op: "!=", ver });
    else if (op === "~=") {
      const parts = ver.split(".");
      if (parts.length < 2 || parts.some((p) => !/^\d+$/.test(p))) return null;
      const lower = parts.join(".");
      const upper = parts.slice(0, -1).map(Number);
      upper[upper.length - 1] += 1;
      out.push({ op: ">=", ver: lower });
      out.push({ op: "<", ver: upper.join(".") });
    } else out.push({ op: op as Spec["op"], ver });
  }
  return out;
}

/** 解析 requirements.txt 内容 */
export function parseRequirements(text: string): ParsedReqs {
  const reqs: Req[] = [];
  const issues: string[] = [];
  text.split(/\r?\n/).forEach((line, idx) => {
    let s = line;
    const hash = s.indexOf("#");
    if (hash >= 0) s = s.slice(0, hash);
    s = s.trim();
    if (!s) return;
    const semi = s.indexOf(";");
    if (semi >= 0) s = s.slice(0, semi).trim();
    if (/^(-[a-zA-Z]|--)/.test(s)) {
      issues.push(`第 ${idx + 1} 行不支持 pip 选项，已忽略：${s}`);
      return;
    }
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(\[[^\]]*\])?\s*(.*)$/.exec(s);
    if (!m) {
      issues.push(`第 ${idx + 1} 行无法识别，已忽略：${s}`);
      return;
    }
    const name = canonicalName(m[1]);
    const spec = m[3].trim();
    const specs = parseSpecifiers(spec);
    // 版本要求必须以比较运算符开头；URL 来源（pkg @ https://…）交给 pip，不做版本判断
    const isUrl = /^@\s*\S+$/.test(spec);
    if (spec && specs === null && !isUrl) {
      issues.push(`第 ${idx + 1} 行的版本要求无法识别，已忽略：${s}（写成 包名==1.0 / 包名>=1.0,<2 的形式）`);
      return;
    }
    reqs.push({ name, raw: s, spec, specs, unknown: specs === null });
  });
  return { reqs, issues };
}

/* ---------------- 版本比较与兼容判断 ---------------- */

interface ParsedVersion {
  epoch: number;
  release: number[];
  pre: [number, number] | null;
  post: number | null;
  dev: number | null;
}

function parseVersion(v: string): ParsedVersion | null {
  let s = v.trim().toLowerCase().split("+")[0];
  if (!s) return null;
  let epoch = 0;
  const bang = s.indexOf("!");
  if (bang >= 0) {
    const e = s.slice(0, bang);
    if (!/^\d+$/.test(e)) return null;
    epoch = Number(e);
    s = s.slice(bang + 1);
  }
  const m = /^(\d+(?:\.\d+)*)(.*)$/.exec(s);
  if (!m) return null;
  const rest = m[2];
  const preM = /^(a|b|c|rc|alpha|beta|pre|preview)[-_.]?(\d*)/.exec(rest);
  let pre: ParsedVersion["pre"] = null;
  if (preM) {
    const letter = preM[1][0];
    const rank = letter === "a" ? 0 : letter === "b" ? 1 : 2;
    pre = [rank, preM[2] ? Number(preM[2]) : 0];
  }
  const postM = /(-(\d+)|\.(post|rev|r)[-_.]?(\d*)|-(post|rev|r)[-_.]?(\d*)|\.post\.)/.exec(rest);
  const post = postM ? Number(postM[2] || postM[4] || postM[6] || 0) : null;
  const devM = /\.?dev[-_.]?(\d*)/.exec(rest);
  const dev = devM ? (devM[1] ? Number(devM[1]) : 0) : null;
  return { epoch, release: m[1].split(".").map(Number), pre, post, dev };
}

/** PEP 440（简化）版本比较；无法解析返回 NaN */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return NaN;
  if (pa.epoch !== pb.epoch) return pa.epoch - pb.epoch;
  const n = Math.max(pa.release.length, pb.release.length);
  for (let i = 0; i < n; i++) {
    const d = (pa.release[i] ?? 0) - (pb.release[i] ?? 0);
    if (d) return d;
  }
  const num = (x: number | null | undefined): number => (x == null ? -1 : x);
  // 开发版 < 预发布版 < 正式版 < 后续修订版
  if (pa.dev != null || pb.dev != null) {
    if (pa.dev == null) return 1;
    if (pb.dev == null) return -1;
    if (pa.dev !== pb.dev) return pa.dev - pb.dev;
  }
  if (pa.pre || pb.pre) {
    if (!pa.pre) return 1;
    if (!pb.pre) return -1;
    const r = pa.pre[0] - pb.pre[0] || pa.pre[1] - pb.pre[1];
    if (r) return r;
  }
  if (pa.post != null || pb.post != null) {
    if (pa.post == null) return -1;
    if (pb.post == null) return 1;
    if (pa.post !== pb.post) return pa.post - pb.post;
  }
  return num(pa.dev) - num(pb.dev);
}

/** 一个说明符的取值区间 [low, high]，端点是否开区间 */
function bounds(sp: Spec): { low: string; lowOpen: boolean; high: string | null; highOpen: boolean } {
  if (sp.op === ">=") return { low: sp.ver, lowOpen: false, high: null, highOpen: false };
  if (sp.op === ">") return { low: sp.ver, lowOpen: true, high: null, highOpen: false };
  if (sp.op === "<=") return { low: "0", lowOpen: false, high: sp.ver, highOpen: false };
  if (sp.op === "<") return { low: "0", lowOpen: false, high: sp.ver, highOpen: true };
  if (sp.op === "==") {
    if (sp.ver.endsWith(".*")) {
      const base = sp.ver.slice(0, -2);
      const parts = base.split(".");
      parts[parts.length - 1] = String(Number(parts[parts.length - 1]) + 1);
      return { low: base, lowOpen: false, high: parts.join("."), highOpen: true };
    }
    return { low: sp.ver, lowOpen: false, high: sp.ver, highOpen: false };
  }
  // !=：单独处理，这里给出全集
  return { low: "0", lowOpen: false, high: null, highOpen: false };
}

/** 同一个包的两条版本要求是否能由同一个版本同时满足（无法离线判断时返回 null） */
export function compatible(a: Req, b: Req): boolean | null {
  if (a.unknown || b.unknown || !a.specs || !b.specs) return null;
  if (!a.specs.length || !b.specs.length) return true;
  let low = "0";
  let lowOpen = false;
  let high: string | null = null;
  let highOpen = false;
  for (const sp of [...a.specs, ...b.specs]) {
    if (sp.op === "!=") continue;
    const bd = bounds(sp);
    const cl = compareVersions(bd.low, low);
    if (Number.isNaN(cl)) return null;
    if (cl > 0 || (cl === 0 && bd.lowOpen && !lowOpen)) {
      low = bd.low;
      lowOpen = bd.lowOpen;
    }
    if (bd.high != null) {
      if (high == null) {
        high = bd.high;
        highOpen = bd.highOpen;
      } else {
        const ch = compareVersions(bd.high, high);
        if (Number.isNaN(ch)) return null;
        if (ch < 0 || (ch === 0 && bd.highOpen && !highOpen)) {
          high = bd.high;
          highOpen = bd.highOpen;
        }
      }
    }
  }
  if (high == null) return true;
  const c = compareVersions(low, high);
  if (Number.isNaN(c)) return null;
  return c < 0 || (c === 0 && !lowOpen && !highOpen);
}

/** 锁文件里的版本是否满足一条要求 */
export function satisfies(req: Req, version: string): boolean | null {
  if (req.unknown || !req.specs) return null;
  for (const sp of req.specs) {
    const c = compareVersions(version, sp.ver.replace(/\.[*]$/, ""));
    if (Number.isNaN(c)) return null;
    if (sp.op === "==" && c !== 0) return false;
    if (sp.op === "!=" && c === 0) return false;
    if (sp.op === ">=" && c < 0) return false;
    if (sp.op === ">" && c <= 0) return false;
    if (sp.op === "<=" && c > 0) return false;
    if (sp.op === "<" && c >= 0) return false;
  }
  return true;
}

/* ---------------- 依赖声明与生成方案 ---------------- */

/** 标准清单里一个技能的依赖声明 */
export interface SkillDecl {
  packageId: number;
  /** 容器内的技能目录名（专属依赖目录按它命名） */
  name: string;
  spec: string;
  deps: string;
  /** file = 自研技能宿主目录的 requirements.txt；list = 标准清单里填写的 */
  source: "file" | "list";
}

/** 自研技能宿主目录的 requirements.txt 内容（不存在返回 null） */
export function readSkillRequirementsFile(slug: string): string | null {
  const p = path.join(localSkillsDir(), slug, "requirements.txt");
  if (!isValidSlug(slug) || !fs.existsSync(p)) return null;
  try {
    return fs.readFileSync(p, "utf8").slice(0, MAX_DEPS_CHARS);
  } catch {
    return null;
  }
}

function isValidSlug(s: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(s);
}

export async function loadSkillDecls(): Promise<SkillDecl[]> {
  const rows = await prisma.ocPackage.findMany({ where: { kind: "skill", enabled: true }, orderBy: { id: "asc" } });
  const out: SkillDecl[] = [];
  for (const r of rows) {
    const name = specToSkillName(r.spec);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(name)) continue;
    let deps = (r.deps || "").trim();
    let source: SkillDecl["source"] = "list";
    if (r.sourceType === "path") {
      const fromFile = readSkillRequirementsFile(name);
      if (fromFile != null) {
        deps = fromFile.trim();
        source = "file";
      }
    }
    if (!deps) continue;
    out.push({ packageId: r.id, name, spec: r.spec, deps, source });
  }
  return out;
}

/** spec → 技能目录名（与 packages.ts 的 specToSkillName 同口径；此处不引入以免循环依赖） */
function specToSkillName(spec: string): string {
  const s = String(spec || "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/^@[^/]+\//, "");
  return s.split("/").pop() || "";
}

export interface PlanSkill {
  packageId: number;
  name: string;
  spec: string;
  deps: string;
  reqs: Req[];
  mode: "shared" | "isolated";
  /** 进专属依赖的原因（与谁冲突） */
  conflicts: string[];
  /** file = 自研技能宿主目录的 requirements.txt；list = 标准清单里填写的 */
  source: "file" | "list";
}

export interface Plan {
  /** 写进公共依赖的全部要求（基础清单 + 归入公共依赖的技能要求） */
  installReqs: Req[];
  baseDeps: string;
  skills: PlanSkill[];
  issues: string[];
}

/** 生成方案：按标准清单顺序，版本要求兼容的进公共依赖，冲突的技能整份进专属依赖 */
export async function computePlan(): Promise<Plan> {
  const baseText = readBase();
  const baseParsed = parseRequirements(baseText);
  const issues = [...baseParsed.issues];
  const shared = new Map<string, Req[]>();
  for (const r of baseParsed.reqs) shared.set(r.name, [...(shared.get(r.name) ?? []), r]);
  const skills: PlanSkill[] = [];
  for (const d of await loadSkillDecls()) {
    const parsed = parseRequirements(d.deps);
    issues.push(...parsed.issues.map((s) => `${d.name}：${s}`));
    const conflicts: string[] = [];
    const baseReqOf = new Map<string, Req>();
    for (const r of parsed.reqs) {
      const existing = shared.get(r.name) ?? [];
      const unknown = existing.some((e) => compatible(e, r) === null);
      const bad = existing.filter((e) => compatible(e, r) === false);
      if (bad.length) {
        conflicts.push(`${r.name}：本技能要求 ${r.raw}，公共依赖已要求 ${bad.map((e) => e.raw).join("、")}`);
      } else if (!existing.length) {
        baseReqOf.set(r.name, r);
      } else if (unknown) {
        conflicts.push(`${r.name}：版本要求的写法无法离线判断（${[...existing, r].map((e) => e.raw).join("、")}）`);
      }
    }
    if (conflicts.length) {
      skills.push({ ...d, reqs: parsed.reqs, mode: "isolated", conflicts });
      continue;
    }
    for (const [name, r] of baseReqOf) shared.set(name, [...(shared.get(name) ?? []), r]);
    skills.push({ ...d, reqs: parsed.reqs, mode: "shared", conflicts: [] });
  }
  const installReqs = [...shared.values()].flat();
  return { installReqs, baseDeps: baseText, skills, issues };
}

/** 方案快照（存进版本目录，用于判断当前声明是否已包含在该版本里） */
export interface PlanSnapshot {
  base: string;
  skills: Record<string, string>;
}

export function planSnapshot(plan: Plan): PlanSnapshot {
  const skills: Record<string, string> = {};
  for (const s of plan.skills) skills[s.name] = s.deps;
  return { base: normalizeDeps(plan.baseDeps), skills };
}

function sameSnapshot(a: PlanSnapshot | null | undefined, b: PlanSnapshot | null | undefined): boolean {
  if (!a || !b) return a === b;
  if (normalizeDeps(a.base) !== normalizeDeps(b.base)) return false;
  const ka = Object.keys(a.skills).sort();
  const kb = Object.keys(b.skills).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && normalizeDeps(a.skills[k]) === normalizeDeps(b.skills[k]));
}

/* ---------------- 文件读写 ---------------- */

function readText(p: string): string | null {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

function readJson<T>(p: string): T | null {
  const t = readText(p);
  if (t == null) return null;
  try {
    return JSON.parse(t) as T;
  } catch {
    return null;
  }
}

function writeTextAtomic(p: string, content: string): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, p);
}

export function normalizeDeps(text: string): string {
  return String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .join("\n");
}

/** 管理员填写的依赖声明：长度、行数、写法校验；返回规范化的文本 */
export function sanitizeDeps(v: unknown): string {
  const text = normalizeDeps(String(v ?? ""));
  if (!text) return "";
  if (text.length > MAX_DEPS_CHARS) throw new Error(`依赖声明过长（≤${MAX_DEPS_CHARS} 字符）`);
  const lines = text.split("\n");
  if (lines.length > MAX_DEPS_LINES) throw new Error(`依赖声明行数过多（≤${MAX_DEPS_LINES}）`);
  const { issues } = parseRequirements(text);
  if (issues.length) throw new Error(`依赖声明有误：${issues.join("；")}`);
  return text;
}

export function readBase(): string {
  return readText(path.join(depsRoot(), F_BASE)) ?? "";
}

export async function saveBase(text: string): Promise<string> {
  const { issues } = parseRequirements(String(text ?? ""));
  if (issues.length) throw new Error(`基础清单有误：${issues.join("；")}`);
  const clean = normalizeDeps(String(text ?? ""));
  writeTextAtomic(path.join(depsRoot(), F_BASE), clean ? clean + "\n" : "");
  return clean;
}

export interface DepsSettings {
  indexUrl: string;
}

export function readSettings(): DepsSettings {
  const j = readJson<Partial<DepsSettings>>(path.join(depsRoot(), F_SETTINGS));
  return { indexUrl: (j?.indexUrl || "").trim() || DEFAULT_INDEX_URL };
}

export async function saveSettings(input: { indexUrl?: unknown }): Promise<DepsSettings> {
  const url = String(input.indexUrl ?? "").trim() || DEFAULT_INDEX_URL;
  if (!/^https?:\/\/[^\s]+$/.test(url)) throw new Error("pip 源地址须是 http(s) 地址");
  writeTextAtomic(path.join(depsRoot(), F_SETTINGS), JSON.stringify({ indexUrl: url }, null, 2) + "\n");
  return { indexUrl: url };
}

/* ---------------- 版本目录 ---------------- */

interface ReleaseRecord {
  id: string;
  createdAt: string;
  status: "building" | "verified" | "failed";
  pythonVersion?: string;
  /** 锁文件行数 */
  packages?: number;
  sizeBytes?: number;
  isolated?: string[];
  error?: string;
  verifyProblems?: string[];
  migrated?: boolean;
  by?: string;
}

export interface ReleaseInfo {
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
  baseSnapshot?: string;
}

function releasesDir(): string {
  return path.join(depsRoot(), D_RELEASES);
}

export function activeReleaseId(): string | null {
  const link = path.join(depsRoot(), D_PYTHON);
  try {
    if (!fs.lstatSync(link).isSymbolicLink()) return null;
    const target = fs.readlinkSync(link).replace(/\/+$/, "");
    const m = /^releases\/([^/]+)\/python$/.exec(target);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

export async function listReleases(): Promise<ReleaseInfo[]> {
  const dir = releasesDir();
  if (!fs.existsSync(dir)) return [];
  const active = activeReleaseId();
  const out: ReleaseInfo[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const rec = readJson<ReleaseRecord>(path.join(dir, e.name, F_RELEASE));
    if (!rec) continue;
    out.push({
      id: e.name,
      createdAt: rec.createdAt,
      status: rec.status,
      active: e.name === active,
      pythonVersion: rec.pythonVersion,
      packages: rec.packages ?? 0,
      sizeBytes: rec.sizeBytes ?? 0,
      isolated: rec.isolated ?? [],
      error: rec.error,
      verifyProblems: rec.verifyProblems,
      migrated: rec.migrated,
      baseSnapshot: readText(path.join(dir, e.name, F_BASE)) ?? undefined,
    });
  }
  return out.sort((a, b) => b.id.localeCompare(a.id));
}

function dirSize(dir: string): number {
  let total = 0;
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        try {
          total += fs.statSync(p).size;
        } catch {
          /* 已被移走的文件 */
        }
      }
    }
  };
  try {
    walk(dir);
  } catch {
    /* 目录不存在 */
  }
  return total;
}

function readLock(pythonDir: string): Map<string, string> {
  const out = new Map<string, string>();
  const text = readText(path.join(path.dirname(pythonDir), F_LOCK));
  if (!text) return out;
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)==(\S+)$/.exec(line.trim());
    if (m) out.set(canonicalName(m[1]), m[2]);
  }
  return out;
}

/* ---------------- 钩子与校验脚本 ---------------- */

export const HOOK_SOURCE = `import os, sys

DEPS = "/opt/local-skills/_deps"
SKILL_ROOTS = ("/opt/local-skills/", "/home/node/.openclaw/workspace/skills/")


def _skill_name(path, allow_root):
    # allow_root=False：path 须是技能目录里的文件；True：技能目录本身也算
    p = os.path.realpath(path).replace(os.sep, "/")
    for root in SKILL_ROOTS:
        if p.startswith(root):
            parts = p[len(root):].split("/")
            if parts[0] and (allow_root or len(parts) > 1):
                return parts[0]
            return None
    return None


def _apply():
    # 脚本位置或当前目录位于某个技能目录下，且该技能有专属依赖时，把专属依赖放到搜索最前面
    for cand, allow_root in ((sys.argv[0], False), (os.getcwd(), True)):
        name = _skill_name(cand, allow_root)
        if not name:
            continue
        d = os.path.join(DEPS, "packages", name)
        try:
            rel = os.readlink(os.path.join(d, "current"))
        except OSError:
            return
        p = os.path.join(d, rel, "python")
        if os.path.isdir(p) and p not in sys.path:
            sys.path.insert(0, p)
        return


_apply()
`;

const VERIFY_SOURCE = `import importlib, importlib.metadata as md, json, sys

# 用法：python3 verify.py <版本目录在容器内的路径> <相对子目录，公共依赖为空串> <要导入的模块 JSON>
work, mods = sys.argv[1].rstrip("/") + "/" + sys.argv[2], json.loads(sys.argv[3])
sys.path.insert(0, work + "/python")
bad = []
# 只在版本目录里找，避免被镜像自带的同名包蒙混过关
found = {}
for dist in md.distributions(path=[work + "/python"]):
    name = (dist.metadata["Name"] or "").lower().replace("_", "-").replace(".", "-")
    while "--" in name:
        name = name.replace("--", "-")
    found[name] = dist.version
for line in open(work + "/requirements.lock", encoding="utf-8"):
    line = line.strip()
    if not line or "==" not in line:
        continue
    name, ver = line.split("==", 1)
    key = name.strip().lower().replace("_", "-").replace(".", "-")
    got = found.get(key)
    if got is None:
        bad.append(name + " 未安装")
    elif got != ver:
        bad.append("%s 版本 %s，锁文件 %s" % (name, got, ver))
for m in mods:
    try:
        mod = importlib.import_module(m)
        f = getattr(mod, "__file__", "") or ""
        if not f.startswith(work + "/"):
            bad.append("import %s 取到的不是本版本的包：%s" % (m, f))
    except Exception as e:
        bad.append("import %s 失败: %s" % (m, e))
print(json.dumps(bad, ensure_ascii=False))
sys.exit(0 if not bad else 4)
`;

/** 包名 → 顶层模块名（常见的不一致写法）；其余按包名把 - 换成 _ */
const MODULE_NAMES: Record<string, string> = {
  "python-docx": "docx",
  "python-pptx": "pptx",
  pillow: "PIL",
  pyyaml: "yaml",
  beautifulsoup4: "bs4",
  "scikit-learn": "sklearn",
  "pillow-avif-plugin": "pillow_avif",
  "opencv-python": "cv2",
  "opencv-python-headless": "cv2",
  "pymupdf": "fitz",
  "python-dateutil": "dateutil",
  "python-multipart": "multipart",
  "python-dotenv": "dotenv",
  "attrs": "attr",
  "protobuf": "google.protobuf",
};

function moduleName(pkg: string): string {
  return MODULE_NAMES[pkg] ?? pkg.replace(/-/g, "_");
}

/** 保证目录骨架和钩子存在（生成、切换、上传时都会调用，幂等） */
export function ensureLayout(): void {
  const root = depsRoot();
  fs.mkdirSync(path.join(root, D_RELEASES), { recursive: true });
  fs.mkdirSync(path.join(root, D_PACKAGES), { recursive: true });
  const hookPath = path.join(root, F_HOOK);
  if (readText(hookPath) !== HOOK_SOURCE) writeTextAtomic(hookPath, HOOK_SOURCE);
}

/** 原子替换符号链接（链接已存在且是目录时拒绝：那是迁移前的旧结构） */
function setSymlink(linkPath: string, target: string): void {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  if (fs.existsSync(linkPath) && !fs.lstatSync(linkPath).isSymbolicLink()) {
    throw new Error(`${linkPath} 不是符号链接（依赖目录尚未迁移为版本目录）`);
  }
  const tmp = `${linkPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.rmSync(tmp, { recursive: false, force: true });
    fs.symlinkSync(target, tmp);
    fs.renameSync(tmp, linkPath);
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* 已改名 */
    }
  }
}

function removeSymlink(linkPath: string): void {
  try {
    if (fs.lstatSync(linkPath).isSymbolicLink()) fs.unlinkSync(linkPath);
  } catch {
    /* 不存在 */
  }
}

/** 把各技能专属依赖的 current 指向该版本（该版本里归入公共依赖的技能清掉链接） */
function pointSkillLinks(id: string, isolated: string[]): void {
  const dir = path.join(depsRoot(), D_PACKAGES);
  fs.mkdirSync(dir, { recursive: true });
  const set = new Set(isolated);
  for (const name of set) fs.mkdirSync(path.join(dir, name), { recursive: true });
  for (const name of fs.readdirSync(dir)) {
    const link = path.join(dir, name, "current");
    if (set.has(name)) setSymlink(link, path.join("..", "..", D_RELEASES, id, D_PACKAGES, name));
    else removeSymlink(link);
  }
}

/* ---------------- 容器执行 ---------------- */

interface BoxOpts {
  name: string;
  image: string;
  mounts?: string[];
  env?: string[];
  user?: string;
  networkNone?: boolean;
  /** 覆盖镜像自带的 entrypoint */
  entrypoint?: string;
  cmd: string[];
  timeoutMs: number;
}

/** 起一个具名临时容器执行命令并取回输出；超时会强制删除容器，避免留下占资源的进程 */
async function dockerRunBox(o: BoxOpts): Promise<{ code: number; stdout: string; stderr: string }> {
  const args = ["run", "-d", "--name", o.name];
  for (const m of o.mounts ?? []) args.push("-v", m);
  for (const e of o.env ?? []) args.push("-e", e);
  if (o.user) args.push("--user", o.user);
  if (o.entrypoint) args.push("--entrypoint", o.entrypoint);
  if (o.networkNone) args.push("--network", "none");
  args.push(o.image, ...o.cmd);
  await run("docker", ["rm", "-f", o.name], 30_000).catch(() => undefined);
  const created = await run("docker", args, 120_000);
  if (created.code !== 0) throw new Error(`docker run 失败：${created.stderr.slice(-300)}`);
  try {
    const waited = await run("docker", ["wait", o.name], o.timeoutMs);
    const code = Number.parseInt(waited.stdout.trim(), 10);
    const logs = await run("docker", ["logs", o.name], 30_000).catch(() => ({ stdout: "", stderr: "" } as { stdout: string; stderr: string }));
    return { code: Number.isFinite(code) ? code : -1, stdout: logs.stdout, stderr: logs.stderr };
  } finally {
    await run("docker", ["rm", "-f", o.name], 30_000).catch(() => undefined);
  }
}

/** 确保生成用的临时镜像存在（本机没有就拉取） */
async function ensureBuildImage(log: (s: string) => void): Promise<void> {
  const has = await run("docker", ["image", "inspect", BUILD_IMAGE], 30_000);
  if (has.code === 0) return;
  log(`拉取临时镜像 ${BUILD_IMAGE}（用于生成依赖）…`);
  const r = await run("docker", ["pull", BUILD_IMAGE], 600_000);
  if (r.code !== 0) throw new Error(`拉取 ${BUILD_IMAGE} 失败：${r.stderr.slice(-300)}`);
}

/* ---------------- 校验 ---------------- */

/** sub="" 校验版本的公共依赖；sub="packages/<技能名>" 校验该技能的专属依赖（校验脚本在版本根目录） */
async function verifyPythonDir(image: string, relDir: string, sub: string, reqs: Req[]): Promise<string[]> {
  const mods = [...new Set(reqs.map((r) => moduleName(r.name)))];
  const work = "/work";
  const r = await dockerRunBox({
    name: `oc-deps-verify-${crypto.randomBytes(4).toString("hex")}`,
    image,
    mounts: [`${relDir}:${work}:ro`],
    env: ["PYTHONDONTWRITEBYTECODE=1"],
    networkNone: true,
    // 覆盖镜像自带的 entrypoint，保证参数原样传给 python3
    entrypoint: "python3",
    cmd: [`${work}/${F_VERIFY}`, work, sub, JSON.stringify(mods)],
    timeoutMs: 180_000,
  });
  const line = r.stdout.trim().split(/\r?\n/).pop() || "";
  try {
    const problems = JSON.parse(line) as string[];
    if (r.code !== 0 && !problems.length) return [`校验脚本异常退出（${r.code}）：${r.stderr.slice(-300)}`];
    return problems;
  } catch {
    return [`校验脚本没有返回结果（${r.code}）：${(r.stderr || r.stdout).slice(-300)}`];
  }
}

/** 在生效镜像里逐个核对锁文件（无网络），并导入直接依赖的顶层模块 */
async function verifyRelease(image: string, relDir: string, plan: Plan): Promise<string[]> {
  const problems = await verifyPythonDir(image, relDir, "", plan.installReqs);
  for (const s of plan.skills.filter((x) => x.mode === "isolated")) {
    const sub = await verifyPythonDir(image, relDir, `${D_PACKAGES}/${s.name}`, s.reqs);
    problems.push(...sub.map((p) => `${s.name}：${p}`));
  }
  return problems;
}

/* ---------------- 生成 / 切换 / 删除 ---------------- */

export interface DepsJob {
  id: string;
  action: string;
  status: "running" | "done" | "failed";
  startedAt: string;
  finishedAt?: string;
  lines: string[];
  error?: string;
  releaseId?: string;
}

let currentJob: DepsJob | null = null;
const MAX_JOB_LINES = 300;

export function getJob(): DepsJob | null {
  return currentJob ? { ...currentJob, lines: [...currentJob.lines] } : null;
}

/** 依赖目录是否仍是迁移前的结构（python 是实体目录） */
export function needsMigration(): boolean {
  const p = path.join(depsRoot(), D_PYTHON);
  try {
    return !fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

export async function startGenerate(by: string): Promise<DepsJob> {
  if (currentJob?.status === "running") throw new Error("已有依赖生成任务在执行，请等它结束");
  if (needsMigration()) throw new Error("依赖目录还是迁移前的结构（python 是实体目录），请先完成迁移");
  const job: DepsJob = {
    id: crypto.randomBytes(6).toString("hex"),
    action: "generate",
    status: "running",
    startedAt: new Date().toISOString(),
    lines: [],
  };
  currentJob = job;
  void generateRelease(job, by).catch((e) => {
    job.status = "failed";
    job.error = errMsg(e);
    job.finishedAt = new Date().toISOString();
    pushLine(job, `任务异常结束：${errMsg(e)}`);
  });
  return { ...job, lines: [] };
}

function pushLine(job: DepsJob, s: string): void {
  const line = `${new Date().toLocaleTimeString("zh-CN", { hour12: false })} ${s}`;
  job.lines.push(line);
  if (job.lines.length > MAX_JOB_LINES) job.lines.splice(0, job.lines.length - MAX_JOB_LINES);
}

function newReleaseId(): string {
  const dir = releasesDir();
  for (let i = 0; i < 60; i++) {
    const d = new Date(Date.now() + i * 1000);
    const id = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}${String(d.getHours()).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}${String(d.getSeconds()).padStart(2, "0")}`;
    if (!fs.existsSync(path.join(dir, id))) return id;
  }
  throw new Error("无法分配版本编号");
}

/** 从上一版的锁文件里取约束：只约束要求原文没变的包，保证无关的包不被顺带升级 */
function constraintsFrom(prevLock: Map<string, string>, prevText: string | undefined, curReqs: Req[]): string {
  if (!prevText) return "";
  const prev = new Map(parseRequirements(prevText).reqs.map((r) => [r.name + "|" + r.spec, r]));
  const lines: string[] = [];
  for (const r of curReqs) {
    if (!prev.has(r.name + "|" + r.spec)) continue;
    const v = prevLock.get(r.name);
    if (v && satisfies(r, v) !== false) lines.push(`${r.name}==${v}`);
  }
  return lines.join("\n") + (lines.length ? "\n" : "");
}

async function pipInstall(o: {
  target: string;
  indexUrl: string;
}): Promise<void> {
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const gid = typeof process.getgid === "function" ? process.getgid() : 0;
  const r = await dockerRunBox({
    name: `oc-deps-build-${crypto.randomBytes(4).toString("hex")}`,
    image: BUILD_IMAGE,
    mounts: [`${o.target}:/work`],
    user: `${uid}:${gid}`,
    env: ["HOME=/tmp", "PIP_INDEX_URL=" + o.indexUrl, "PIP_NO_CACHE_DIR=1", "PIP_DISABLE_PIP_VERSION_CHECK=1"],
    cmd: ["sh", "-c", "pip install -q --target /work/python -r /work/reqs.txt -c /work/constraints.txt && pip freeze --path /work/python > /work/requirements.lock"],
    timeoutMs: 30 * 60_000,
  });
  if (r.code !== 0) {
    const tail = (r.stderr || r.stdout).trim().split(/\r?\n/).slice(-15).join("\n");
    throw new Error(`pip install 失败（退出码 ${r.code}）：\n${tail}`);
  }
}

async function generateRelease(job: DepsJob, by: string): Promise<void> {
  const log = (s: string) => pushLine(job, s);
  const id = newReleaseId();
  job.releaseId = id;
  ensureLayout();
  const relDir = path.join(releasesDir(), id);
  const writeRec = (patch: Partial<ReleaseRecord>): void => {
    const prev = readJson<ReleaseRecord>(path.join(relDir, F_RELEASE)) ?? ({} as ReleaseRecord);
    writeTextAtomic(path.join(relDir, F_RELEASE), JSON.stringify({ ...prev, ...patch }, null, 2) + "\n");
  };
  const rec: ReleaseRecord = { id, createdAt: new Date().toISOString(), status: "building", by, isolated: [] };
  writeTextAtomic(path.join(relDir, F_RELEASE), JSON.stringify(rec, null, 2) + "\n");
  writeTextAtomic(path.join(relDir, F_VERIFY), VERIFY_SOURCE);
  try {
    const plan = await computePlan();
    for (const issue of plan.issues) log(`清单提示（已忽略）：${issue}`);
    const isolated = plan.skills.filter((s) => s.mode === "isolated");
    const snap = planSnapshot(plan);
    writeTextAtomic(path.join(relDir, F_PLAN), JSON.stringify(snap, null, 2) + "\n");
    writeTextAtomic(path.join(relDir, F_BASE), plan.installReqs.map((r) => r.raw).join("\n") + "\n");
    writeRec({ isolated: isolated.map((s) => s.name) });
    log(`方案：公共依赖 ${plan.installReqs.length} 条要求；${plan.skills.length - isolated.length} 个技能共用公共依赖；${isolated.length} 个技能使用专属依赖`);
    for (const s of isolated) log(`  ${s.name} 使用专属依赖：${s.conflicts.join("；")}`);
    await ensureBuildImage(log);

    const settings = readSettings();
    const prevId = activeReleaseId();
    const prevPlan = prevId ? readJson<PlanSnapshot>(path.join(releasesDir(), prevId, F_PLAN)) : null;
    const prevLock = prevId ? readLock(path.join(releasesDir(), prevId, D_PYTHON)) : new Map<string, string>();
    const indexUrl = settings.indexUrl;
    log(`生成公共依赖（源 ${indexUrl}）…`);
    writeTextAtomic(path.join(relDir, "reqs.txt"), plan.installReqs.map((r) => r.raw).join("\n") + "\n");
    writeTextAtomic(path.join(relDir, "constraints.txt"), constraintsFrom(prevLock, prevPlan?.base, plan.installReqs));
    await pipInstall({ target: relDir, indexUrl });
    const lock = readText(path.join(relDir, F_LOCK));
    if (!lock || !lock.trim()) throw new Error("pip 没有生成 requirements.lock");
    log(`公共依赖完成：${lock.trim().split(/\r?\n/).length} 个包，${(dirSize(path.join(relDir, D_PYTHON)) / 1048576).toFixed(0)}MB`);

    for (const s of isolated) {
      const skillDir = path.join(relDir, D_PACKAGES, s.name);
      fs.mkdirSync(skillDir, { recursive: true });
      const prevDeps = prevPlan?.skills?.[s.name];
      const prevSkillLock = prevId && prevDeps ? readLock(path.join(releasesDir(), prevId, D_PACKAGES, s.name, D_PYTHON)) : new Map<string, string>();
      writeTextAtomic(path.join(skillDir, "reqs.txt"), s.reqs.map((r) => r.raw).join("\n") + "\n");
      writeTextAtomic(path.join(skillDir, "constraints.txt"), constraintsFrom(prevSkillLock, prevDeps, s.reqs));
      log(`生成 ${s.name} 的专属依赖（${s.reqs.length} 条要求）…`);
      await pipInstall({ target: skillDir, indexUrl });
      log(`  ${s.name} 专属依赖完成：${readLock(path.join(skillDir, D_PYTHON)).size} 个包`);
    }

    log("在生效镜像里校验（无网络）…");
    const pv = await dockerRunBox({
      name: `oc-deps-pyver-${crypto.randomBytes(4).toString("hex")}`,
      image: BUILD_IMAGE,
      cmd: ["python3", "-c", "import sys; print(sys.version.split()[0])"],
      timeoutMs: 60_000,
    });
    const image = await activeImage();
    const problems = await verifyRelease(image, relDir, plan);
    const packages = lock.trim().split(/\r?\n/).length;
    const sizeBytes = dirSize(relDir);
    const scratch = ["reqs.txt", "constraints.txt", ...isolated.flatMap((s) => [`packages/${s.name}/reqs.txt`, `packages/${s.name}/constraints.txt`])];
    for (const f of scratch) {
      fs.rmSync(path.join(relDir, f), { force: true });
    }
    if (problems.length) {
      writeRec({ status: "failed", error: "校验未通过", verifyProblems: problems.slice(0, 50), packages, sizeBytes, pythonVersion: pv.stdout.trim() });
      for (const p of problems.slice(0, 20)) log(`  校验问题：${p}`);
      log(`版本 ${id} 校验未通过，未启用；修复后请重新生成`);
      job.status = "done";
      job.error = "校验未通过";
      return;
    }
    writeRec({ status: "verified", packages, sizeBytes, pythonVersion: pv.stdout.trim(), verifyProblems: [] });
    log(`校验通过（Python ${pv.stdout.trim()}，${packages} 个包，${(sizeBytes / 1048576).toFixed(0)}MB）`);
    await activateRelease(id);
    log(`已启用版本 ${id}：各租户新启动的 Python 进程立即使用新版本，无需重启容器`);
    pruneReleases(log);
    job.status = "done";
  } catch (e) {
    const msg = errMsg(e);
    writeRec({ status: "failed", error: msg.slice(0, 2000) });
    job.status = "failed";
    job.error = msg;
    log(`生成失败：${msg}`);
  } finally {
    job.finishedAt = new Date().toISOString();
  }
}

/** 启用（或回滚到）一个已校验通过的版本：改 python 链接和各技能专属依赖的链接 */
export async function activateRelease(id: string): Promise<void> {
  if (!/^\d{14}$/.test(id)) throw new Error("版本编号格式不正确");
  const relDir = path.join(releasesDir(), id);
  const rec = readJson<ReleaseRecord>(path.join(relDir, F_RELEASE));
  if (!rec) throw new Error(`版本不存在：${id}`);
  if (rec.status !== "verified") throw new Error(`版本 ${id} ${rec.status === "building" ? "还在生成" : "未通过校验"}，不能启用`);
  if (!fs.existsSync(path.join(relDir, D_PYTHON))) throw new Error(`版本 ${id} 缺少 python 目录`);
  ensureLayout();
  setSymlink(path.join(depsRoot(), D_PYTHON), path.join(D_RELEASES, id, D_PYTHON));
  pointSkillLinks(id, rec.isolated ?? []);
}

/** 删除版本（当前生效版本不能删） */
export async function removeRelease(id: string): Promise<void> {
  if (!/^\d{14}$/.test(id)) throw new Error("版本编号格式不正确");
  if (activeReleaseId() === id) throw new Error("当前生效的版本不能删除，请先切换到其他版本");
  const relDir = path.join(releasesDir(), id);
  if (!fs.existsSync(relDir)) throw new Error(`版本不存在：${id}`);
  fs.rmSync(relDir, { recursive: true, force: true });
  // 清掉指向已删除版本的失效链接
  const pkgDir = path.join(depsRoot(), D_PACKAGES);
  if (fs.existsSync(pkgDir)) {
    for (const name of fs.readdirSync(pkgDir)) {
      const link = path.join(pkgDir, name, "current");
      try {
        if (fs.lstatSync(link).isSymbolicLink() && !fs.existsSync(fs.realpathSync(link))) fs.unlinkSync(link);
      } catch {
        /* 不存在 */
      }
    }
  }
}

/** 只保留最近 KEEP_RELEASES 个版本（当前生效的除外，其余较旧的删除） */
function pruneReleases(log: (s: string) => void): void {
  const active = activeReleaseId();
  const all = fs
    .readdirSync(releasesDir(), { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort((a, b) => b.localeCompare(a));
  const stale = all.filter((id) => id !== active).slice(KEEP_RELEASES);
  for (const id of stale) {
    fs.rmSync(path.join(releasesDir(), id), { recursive: true, force: true });
    log(`已清理超出保留数量的旧版本 ${id}（默认保留最近 ${KEEP_RELEASES} 个）`);
  }
}

/* ---------------- 状态查询 ---------------- */

export interface SkillDepsStatus {
  packageId: number;
  name: string;
  spec: string;
  deps: string;
  source: "file" | "list";
  /** none=没有声明 / shared=共用公共依赖 / isolated=专属依赖 */
  mode: "none" | "shared" | "isolated";
  /** ok=已满足 / stale=声明在上次生成后有变化 / unbuilt=还没有生成过依赖 */
  state: "ok" | "stale" | "unbuilt";
  /** 当前生效版本里没有、或版本不符合要求的包 */
  missing: string[];
}

export interface DepsOverview {
  dir: string;
  base: string;
  settings: DepsSettings;
  active: string | null;
  releases: ReleaseInfo[];
  job: DepsJob | null;
  /** 当前声明与生效版本的方案是否一致（不一致 = 需要生成新版本） */
  upToDate: boolean;
  changed: string[];
  skills: SkillDepsStatus[];
  needsMigration: boolean;
  /** 基础清单 + 各技能声明里的写法问题 */
  issues: string[];
}

export async function depsOverview(): Promise<DepsOverview> {
  const plan = await computePlan();
  const releases = await listReleases();
  const active = activeReleaseId();
  const activePlan = active ? readJson<PlanSnapshot>(path.join(releasesDir(), active, F_PLAN)) : null;
  const snap = planSnapshot(plan);
  const changed: string[] = [];
  if (normalizeDeps(snap.base) !== normalizeDeps(activePlan?.base ?? "")) changed.push("基础清单");
  for (const s of plan.skills) {
    if (normalizeDeps(activePlan?.skills?.[s.name] ?? "") !== normalizeDeps(s.deps)) changed.push(s.name);
  }
  for (const name of Object.keys(activePlan?.skills ?? {})) {
    if (!plan.skills.some((s) => s.name === name)) changed.push(name);
  }
  const baseLock = active ? readLock(path.join(releasesDir(), active, D_PYTHON)) : new Map<string, string>();
  const skills: SkillDepsStatus[] = [];
  for (const s of plan.skills) {
    const activeSkill = active && activePlan?.skills?.[s.name] === s.deps ? s : null;
    let mode: SkillDepsStatus["mode"] = "shared";
    let lock = baseLock;
    if (activeSkill) {
      const inPlan = readJson<ReleaseRecord>(path.join(releasesDir(), active!, F_RELEASE))?.isolated ?? [];
      if (inPlan.includes(s.name)) {
        mode = "isolated";
        lock = readLock(path.join(releasesDir(), active!, D_PACKAGES, s.name, D_PYTHON));
      }
    }
    const missing: string[] = [];
    for (const r of s.reqs) {
      const v = lock.get(r.name);
      if (v == null) missing.push(r.name);
      else if (satisfies(r, v) === false) missing.push(`${r.name}（当前 ${v}，要求 ${r.spec}）`);
    }
    skills.push({
      packageId: s.packageId,
      name: s.name,
      spec: s.spec,
      deps: s.deps,
      source: s.source,
      mode,
      state: !active ? "unbuilt" : activeSkill ? "ok" : "stale",
      missing,
    });
  }
  return {
    dir: depsRoot(),
    base: plan.baseDeps,
    settings: readSettings(),
    active,
    releases,
    job: getJob(),
    upToDate: !!active && !changed.length,
    changed,
    skills,
    needsMigration: needsMigration(),
    issues: plan.issues,
  };
}
