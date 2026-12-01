/**
 * 统一凭据库（2026-12-01）
 *
 * 背景：技能（skills.entries.*.apiKey）、插件（plugins.entries.*.config 的 secret 字段）、
 * MCP（mcp.servers.*.env）都需要 API Key 等敏感值。这些配置段都在模板管控路径里
 * （MANAGED_PATHS），模板同步会整段覆盖租户侧 → 真实值绝不能写进 openclaw.json。
 *
 * 方案（与模型密钥 ocModel → OC_MODEL_* 同一套思路）：
 *   1. 凭据存在 oc_secret 表，值 AES-256-GCM 加密（主密钥 PANEL_SECRET_KEY，仅 .env）；
 *   2. 容器创建/重建时经 docker run -e 注入全部启用的凭据（catalog.tenantEnvArgs）；
 *   3. 配置文件只写 OpenClaw 原生 SecretRef 引用 "${NAME}"。
 *
 * 注意：值（明文）只允许出现在 docker run 参数里，禁止写日志/写配置/回传前端。
 */
import crypto from "node:crypto";
import { prisma } from "@/lib/prisma";
import { env } from "./docker";

const ALGO = "aes-256-gcm";
/** 环境变量名：OpenClaw SecretRef 模板只识别 [A-Z][A-Z0-9_]{0,127} */
export const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{0,127}$/;

function masterKey(): Buffer {
  const raw = env("PANEL_SECRET_KEY", "");
  if (!raw || raw.length < 32) {
    throw new Error("缺少 PANEL_SECRET_KEY（≥32 字符）——凭据库加解密依赖它，请在 .env 配置后重启服务");
  }
  return crypto.createHash("sha256").update(raw).digest();
}

export function encryptSecret(plain: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv(ALGO, masterKey(), iv);
  const data = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return ["v1", iv.toString("base64"), c.getAuthTag().toString("base64"), data.toString("base64")].join(":");
}

export function decryptSecret(enc: string): string {
  const [v, ivB64, tagB64, dataB64] = String(enc || "").split(":");
  if (v !== "v1" || !ivB64 || !tagB64 || !dataB64) throw new Error("凭据密文格式无效");
  const d = crypto.createDecipheriv(ALGO, masterKey(), Buffer.from(ivB64, "base64"));
  d.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([d.update(Buffer.from(dataB64, "base64")), d.final()]).toString("utf8");
}

/** 列表/详情展示用掩码：保留首 3 位与末 4 位 */
export function maskSecret(v: string): string {
  if (!v) return "";
  if (v.length <= 8) return "****";
  return v.slice(0, 3) + "****" + v.slice(-4);
}

export interface SecretRow {
  id: number;
  name: string;
  category: string;
  note: string | null;
  enabled: boolean;
  updatedAt: Date;
  masked: string;
}

export const SECRET_CATEGORIES = ["model", "skill", "plugin", "mcp", "custom"] as const;

export async function listSecrets(): Promise<SecretRow[]> {
  const rows = await prisma.ocSecret.findMany({ orderBy: { name: "asc" } });
  return rows.map((r) => {
    let masked = "";
    try {
      masked = maskSecret(decryptSecret(r.valueEnc));
    } catch {
      masked = "（无法解密）";
    }
    return {
      id: r.id,
      name: r.name,
      category: r.category,
      note: r.note,
      enabled: r.enabled,
      updatedAt: r.updatedAt,
      masked,
    };
  });
}

export interface SaveSecretInput {
  id?: number;
  name?: string;
  /** 留空 = 保持原值（编辑场景） */
  value?: string;
  category?: string;
  note?: string | null;
  enabled?: boolean;
}

export async function saveSecret(input: SaveSecretInput) {
  const category = (SECRET_CATEGORIES as readonly string[]).includes(String(input.category))
    ? String(input.category)
    : "custom";
  if (input.id) {
    const cur = await prisma.ocSecret.findUnique({ where: { id: Number(input.id) } });
    if (!cur) throw new Error("凭据不存在");
    const name = String(input.name ?? cur.name).trim().toUpperCase();
    if (!SECRET_NAME_RE.test(name)) throw new Error("环境变量名只能是大写字母/数字/下划线，且以字母开头（如 OPENAI_API_KEY）");
    const value = String(input.value ?? "").trim();
    if (value.includes("****")) throw new Error("值是掩码，请填写完整密钥（或留空表示不修改）");
    const row = await prisma.ocSecret.update({
      where: { id: cur.id },
      data: {
        name,
        category,
        note: input.note === undefined ? cur.note : (input.note || null),
        enabled: input.enabled === undefined ? cur.enabled : !!input.enabled,
        ...(value ? { valueEnc: encryptSecret(value) } : {}),
      },
    });
    return { id: row.id, name: row.name };
  }
  const name = String(input.name || "").trim().toUpperCase();
  if (!SECRET_NAME_RE.test(name)) throw new Error("环境变量名只能是大写字母/数字/下划线，且以字母开头（如 OPENAI_API_KEY）");
  const value = String(input.value || "").trim();
  if (!value) throw new Error("缺少密钥值");
  const dup = await prisma.ocSecret.findUnique({ where: { name } });
  if (dup) throw new Error(`凭据 ${name} 已存在（如需改值请编辑它）`);
  const row = await prisma.ocSecret.create({
    data: {
      name,
      valueEnc: encryptSecret(value),
      category,
      note: input.note || null,
      enabled: input.enabled === undefined ? true : !!input.enabled,
    },
  });
  return { id: row.id, name: row.name };
}

export async function deleteSecret(id: number) {
  const cur = await prisma.ocSecret.findUnique({ where: { id: Number(id) } });
  if (!cur) throw new Error("凭据不存在");
  await prisma.ocSecret.delete({ where: { id: cur.id } });
  return { name: cur.name };
}

/**
 * 容器需注入的凭据环境变量（启用项）。
 * 值即明文，只用于 docker run -e；与模型密钥合并时由 catalog.tenantEnvList 做冲突检测。
 */
export async function secretEnvList(): Promise<Array<[string, string]>> {
  const rows = await prisma.ocSecret.findMany({
    where: { enabled: true },
    orderBy: { name: "asc" },
    select: { name: true, valueEnc: true },
  });
  return rows.map((r) => {
    let value: string;
    try {
      value = decryptSecret(r.valueEnc);
    } catch (e) {
      throw new Error(`凭据 ${r.name} 解密失败（PANEL_SECRET_KEY 变更过？）：${(e as Error).message}`);
    }
    return [r.name, value];
  });
}

/** 已存在的凭据名集合（配置写入前校验引用是否有效） */
export async function secretNames(): Promise<Set<string>> {
  const rows = await prisma.ocSecret.findMany({ select: { name: true } });
  return new Set(rows.map((r) => r.name));
}

/** 配置文件里引用凭据的写法："${NAME}" */
export function secretRef(name: string): string {
  return `\${${name}}`;
}

/** 值是否已是 SecretRef 引用（"${NAME}" 或 OpenClaw SecretRef 对象） */
export function isSecretRef(v: unknown): boolean {
  if (typeof v === "string") return SECRET_NAME_RE.test(v.trim().replace(/^\$\{|\}$/g, "")) && /^\$\{[A-Z][A-Z0-9_]*\}$/.test(v.trim());
  if (v != null && typeof v === "object" && !Array.isArray(v)) {
    const src = (v as Record<string, unknown>).source;
    return src === "env" || src === "exec" || src === "file" || src === "store";
  }
  return false;
}
