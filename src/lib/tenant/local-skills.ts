/**
 * 自研技能（local skills）文件导入（2026-12-04）
 *
 * local-skills 是自研/vendored 技能的唯一文件源：
 *   宿主 <stateRoot>/local-skills/<slug>/   ← 导入接口落盘（zip/tar.gz 上传）
 *   容器 /opt/local-skills/<slug>           ← provision.ts / catalog.ts 只读挂载
 *   清单条目 spec=/opt/local-skills/<slug>  （sourceType=path，文件即版本，离线可装）
 *
 * 目录解析顺序与 provision.ts 一致：LOCAL_SKILLS_DIR > TENANT_STATE_ROOT > <AGENTPORTAL_HOME>/tenants。
 */
import fsp from "node:fs/promises";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { env, stateRootDir } from "./docker";
import { parseRequirements } from "./skill-deps";

export const SKILL_MAX_BYTES = 100 * 1024 * 1024; // 压缩包 ≤100MB
const FILE_MAX_BYTES = 50 * 1024 * 1024; // 单文件 ≤50MB
const FILE_COUNT_MAX = 2000;

export function localSkillsDir(): string {
  return env("LOCAL_SKILLS_DIR", path.join(stateRootDir(), "local-skills"));
}

/** slug（文件夹名）：字母/数字/._-，≤64 */
export function isValidSlug(s: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(s);
}

/**
 * 极简 SKILL.md frontmatter 解析（严格子集：顶层 key: 单行标量 / 引号标量 / 块标量 | >；
 * 嵌套结构（map/list）按「跳过缩进块」处理）。
 * 目的：拦住坏 YAML（如 `description: |-。` 块标量指示符后跟非法字符）与缺 name/description。
 */
export interface SkillFrontmatter {
  name: string;
  description: string;
  version?: string;
  displayName?: string;
  raw: Record<string, string>;
}

export function parseSkillFrontmatter(md: string): SkillFrontmatter {
  const m = md.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) throw new Error("SKILL.md 缺少 YAML frontmatter（文件须以 --- 块开头）");
  const lines = m[1].split(/\r?\n/);
  const out: Record<string, string> = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith("#") || /^\s/.test(line)) {
      i++;
      continue;
    }
    const km = line.match(/^([A-Za-z0-9_-]+):(.*)$/);
    if (!km) throw new Error(`frontmatter 行无法解析：「${line.slice(0, 60)}」`);
    const key = km[1];
    const rest = km[2].trim();
    // 块标量 | / >（可带 chomp/indent 指示符；指示符后只允许空白+注释，否则是坏 YAML，如 "|-。"）
    const bm = rest.match(/^([|>])([0-9+-]{0,2})(.*)$/);
    if (bm) {
      const trail = bm[3].trim();
      if (trail && !trail.startsWith("#")) {
        throw new Error(`frontmatter ${key}：块标量指示符 |/> 后跟了非法字符「${trail.slice(0, 12)}」（坏 YAML，如 "|-。"，OpenClaw 会拒载该技能）`);
      }
      let body = "";
      i++;
      while (i < lines.length && (!lines[i].trim() || /^\s+/.test(lines[i]))) {
        body += lines[i].replace(/^\s{1,8}/, "") + "\n";
        i++;
      }
      out[key] = body.trim();
      continue;
    }
    if (rest.startsWith('"') || rest.startsWith("'")) {
      const q = rest[0];
      const end = rest.indexOf(q, 1);
      if (end < 0) throw new Error(`frontmatter ${key}：引号未闭合`);
      out[key] = rest.slice(1, end);
      i++;
      continue;
    }
    if (rest === "") {
      // 空值：后续缩进块 = 嵌套 map/list，整体跳过（不参与 name/description 判定）
      i++;
      while (i < lines.length && (!lines[i].trim() || /^\s+/.test(lines[i]))) i++;
      continue;
    }
    out[key] = rest.replace(/\s+#.*$/, "");
    i++;
  }
  if (!out.name?.trim()) throw new Error("frontmatter 缺少 name 字段");
  if (!out.description?.trim()) throw new Error("frontmatter 缺少 description 字段");
  return {
    name: out.name.trim(),
    description: out.description.trim(),
    version: out.version?.trim() || undefined,
    displayName: out.displayName?.trim() || undefined,
    raw: out,
  };
}

export interface ImportedSkill {
  slug: string;
  name: string;
  version?: string;
  displayName?: string;
  files: number;
  bytes: number;
  skillSha256: string;
  targetDir: string;
  /** 技能包根目录 requirements.txt 的内容（没有该文件时为空） */
  deps: string;
  /** requirements.txt 里有写法问题的行（已忽略） */
  depsIssues: string[];
}

/** 压缩包条目名安全校验（防 zip-slip：绝对路径 / .. 穿越） */
function assertEntryNames(names: string[], label: string): void {
  for (const n of names) {
    if (path.isAbsolute(n) || n.split(/[\\/]/).some((p) => p === ".." || p === "")) {
      throw new Error(`${label} 含非法路径条目：${n.slice(0, 120)}`);
    }
  }
}

async function scanZipEntries(zipPath: string): Promise<void> {
  const r = spawnSync("python3", ["-c",
    "import sys,zipfile\n" +
    "z=zipfile.ZipFile(sys.argv[1])\n" +
    "for i in z.infolist():\n" +
    "    if i.filename.startswith('/') or '..' in i.filename.split('/'): sys.exit('bad entry: '+i.filename)\n" +
    "    print(i.filename)", zipPath], { encoding: "utf8", timeout: 30_000 });
  if (r.status !== 0) throw new Error(`zip 预检失败：${(r.stderr || r.stdout || "").slice(-200)}`);
}

async function scanTarEntries(tarPath: string): Promise<void> {
  const r = spawnSync("sh", ["-c", `tar -tf ${JSON.stringify(tarPath)} | awk -F/ '{for(i=1;i<=NF;i++) if($i==".." || $i==""){exit 1} if(substr($0,1,1)=="/") exit 1; print}' | wc -l`], { encoding: "utf8", timeout: 30_000 });
  if (r.status !== 0) throw new Error("压缩包含非法路径条目（绝对路径或 .. 穿越），已拒绝");
}

/** 解压后目录深扫：符号链接 / 文件数 / 大小 */
async function auditTree(root: string): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  const walk = async (dir: string): Promise<void> => {
    for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isSymbolicLink()) throw new Error(`技能包含符号链接，已拒绝：${path.relative(root, p)}`);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) {
        files++;
        if (files > FILE_COUNT_MAX) throw new Error(`技能包文件数超过 ${FILE_COUNT_MAX}`);
        const st = await fsp.stat(p);
        if (st.size > FILE_MAX_BYTES) throw new Error(`文件过大（>50MB）：${path.relative(root, p)}`);
        bytes += st.size;
      }
    }
  };
  await walk(root);
  if (!files) throw new Error("解压后没有文件");
  return { files, bytes };
}

/**
 * 导入技能包（zip / tar.gz / tgz / tar）→ <local-skills>/<slug>，返回元数据。
 * 已存在同名 slug 时先删后放（= 更新；重新「下发（强制）」后租户生效）。
 */
export async function importSkillPackage(buf: Buffer, filename: string): Promise<ImportedSkill> {
  const fn = path.basename(filename || "").toLowerCase();
  const isZip = fn.endsWith(".zip");
  const isTar = fn.endsWith(".tar.gz") || fn.endsWith(".tgz") || fn.endsWith(".tar");
  if (!isZip && !isTar) throw new Error("仅支持 .zip / .tar.gz / .tgz / .tar 技能包");
  if (buf.length > SKILL_MAX_BYTES) throw new Error(`压缩包超过 100MB 限制（当前 ${(buf.length / 1048576).toFixed(1)}MB）`);

  const base = `oclsk-${crypto.randomBytes(6).toString("hex")}`;
  const tmpDir = path.join(os.tmpdir(), base);
  const extDir = path.join(tmpDir, "extracted");
  await fsp.mkdir(extDir, { recursive: true });
  try {
    const arc = path.join(tmpDir, isZip ? "pkg.zip" : fn.replace(/\.(tgz)$/, ".tar.gz").replace(/\.tar$/, ".tar"));
    await fsp.writeFile(arc, buf);
    if (isZip) {
      await scanZipEntries(arc);
      const r = spawnSync("unzip", ["-q", "-o", arc, "-d", extDir], { encoding: "utf8", timeout: 120_000 });
      if (r.status !== 0) throw new Error(`zip 解压失败：${(r.stderr || r.stdout || "").slice(-200)}`);
    } else {
      await scanTarEntries(arc);
      const args = fn.endsWith(".tar") ? ["-xf", arc, "-C", extDir] : ["-xzf", arc, "-C", extDir];
      const r = spawnSync("tar", args, { encoding: "utf8", timeout: 120_000 });
      if (r.status !== 0) throw new Error(`tar 解压失败：${(r.stderr || r.stdout || "").slice(-200)}`);
    }

    // 定位技能根：单一顶层目录 → 用它；否则要求顶层直接有 SKILL.md
    let root = extDir;
    const tops = (await fsp.readdir(extDir)).filter((n) => n !== ".DS_Store" && n !== "__MACOSX");
    if (tops.length === 1 && fs.statSync(path.join(extDir, tops[0])).isDirectory()) root = path.join(extDir, tops[0]);
    const skillMd = path.join(root, "SKILL.md");
    if (!fs.existsSync(skillMd)) throw new Error("未找到 SKILL.md（技能包顶层或唯一子目录内必须包含）");

    // slug：优先技能根目录名；根=解压目录时取压缩包主名
    let slug = root === extDir ? path.basename(fn).replace(/\.(zip|tar\.gz|tgz|tar)$/i, "") : path.basename(root);
    if (!isValidSlug(slug)) throw new Error(`技能文件夹名不合法：「${slug}」（要求字母/数字开头，仅含字母数字 . _ -，≤64）`);

    const { files, bytes } = await auditTree(root);

    // SKILL.md 校验（坏 YAML / 缺字段在此拦截）
    const md = await fsp.readFile(skillMd, "utf8");
    const fm = parseSkillFrontmatter(md);
    const skillSha256 = crypto.createHash("sha256").update(md).digest("hex").slice(0, 16);

    const dir = localSkillsDir();
    await fsp.mkdir(dir, { recursive: true });
    const target = path.join(dir, slug);
    if (fs.existsSync(target)) await fsp.rm(target, { recursive: true, force: true });
    await fsp.cp(root, target, { recursive: true });
    // 剔除 macOS 垃圾与安装元数据
    for (const junk of [".DS_Store", "__MACOSX", ".openclaw"]) {
      await fsp.rm(path.join(target, junk), { recursive: true, force: true }).catch(() => undefined);
    }
    // 依赖声明：技能包根目录的 requirements.txt（2026-12-11）；生成依赖时以宿主目录里的这份文件为准
    let deps = "";
    const depsIssues: string[] = [];
    try {
      const reqStat = await fsp.stat(path.join(target, "requirements.txt"));
      if (reqStat.size > 64 * 1024) depsIssues.push("requirements.txt 超过 64KB，未读取");
      else deps = (await fsp.readFile(path.join(target, "requirements.txt"), "utf8")).trim();
    } catch { /* 没有 requirements.txt = 只用公共依赖 */ }
    if (deps) depsIssues.push(...parseRequirements(deps).issues);
    return { slug, name: fm.name, version: fm.version, displayName: fm.displayName, files, bytes, skillSha256, targetDir: target, deps, depsIssues };
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface LocalSkillInfo {
  slug: string;
  files: number;
  bytes: number;
  mtime: Date;
  name?: string;
  version?: string;
  /** 技能包自带 requirements.txt 时的内容 */
  deps?: string;
}

export async function listLocalSkills(): Promise<LocalSkillInfo[]> {
  const dir = localSkillsDir();
  if (!fs.existsSync(dir)) return [];
  const out: LocalSkillInfo[] = [];
  for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
    // 只列合法 slug 的技能目录：_deps（公共依赖）等下划线开头的平台辅助目录不是自研技能
    if (!e.isDirectory() || !isValidSlug(e.name)) continue;
    const p = path.join(dir, e.name);
    const st = await fsp.stat(p);
    let files = 0;
    let bytes = 0;
    const walk = async (d: string): Promise<void> => {
      for (const x of await fsp.readdir(d, { withFileTypes: true })) {
        const q = path.join(d, x.name);
        if (x.isDirectory()) await walk(q);
        else if (x.isFile()) { files++; bytes += (await fsp.stat(q)).size; }
      }
    };
    await walk(p);
    let name: string | undefined;
    let version: string | undefined;
    let deps: string | undefined;
    try {
      const fm = parseSkillFrontmatter(await fsp.readFile(path.join(p, "SKILL.md"), "utf8"));
      name = fm.name;
      version = fm.version;
    } catch { /* SKILL.md 缺失/损坏：保留条目展示，name 留空 */ }
    try {
      deps = (await fsp.readFile(path.join(p, "requirements.txt"), "utf8")).trim().slice(0, 4000) || undefined;
    } catch { /* 没有依赖声明文件 */ }
    out.push({ slug: e.name, files, bytes, mtime: st.mtime, name, version, deps });
  }
  return out.sort((a, b) => a.slug.localeCompare(b.slug));
}

/**
 * 自研技能目录的内容指纹（全部文件按相对路径排序后哈希）。
 * 标准清单用它判断租户里装的是不是当前这份包：重新上传后指纹变化，下发 / 启动补装会自动重装。
 * 目录不存在或为空时返回 null（此刻不做判断）。
 */
export async function localSkillFingerprint(slug: string): Promise<string | null> {
  if (!isValidSlug(slug)) return null;
  const dir = path.join(localSkillsDir(), slug);
  if (!fs.existsSync(dir)) return null;
  const files: string[] = [];
  const walk = async (d: string, rel: string): Promise<void> => {
    for (const e of await fsp.readdir(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(path.join(d, e.name), r);
      else if (e.isFile()) files.push(r);
    }
  };
  await walk(dir, "");
  if (!files.length) return null;
  const h = crypto.createHash("sha256");
  for (const f of files.sort()) {
    h.update(f).update("\0");
    h.update(await fsp.readFile(path.join(dir, f)));
    h.update("\0");
  }
  return h.digest("hex").slice(0, 16);
}

/** 删除本地技能目录（清单条目由调用方处理） */
export async function removeLocalSkill(slug: string): Promise<void> {
  if (!isValidSlug(slug)) throw new Error("非法 slug");
  const target = path.join(localSkillsDir(), slug);
  if (!fs.existsSync(target)) throw new Error(`本地技能不存在：${slug}`);
  await fsp.rm(target, { recursive: true, force: true });
}
