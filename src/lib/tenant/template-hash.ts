/**
 * 模板内容序列化与 hash（2026-12-08 从 agent-template.ts 拆出）。
 * 拆出原因：catalog.ts 的"模板模型段镜像"需要同一 hash 算法，
 * 而 agent-template.ts 已 import catalog.ts，直接互相引用会成环。
 */
import crypto from "node:crypto";

/** 按键序无关的稳定序列化（MySQL JSON 列读回键序与写入不同，hash 必须键序无关） */
export function stable(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stable);
  if (v != null && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) o[k] = stable((v as Record<string, unknown>)[k]);
    return o;
  }
  return v;
}

export const eq = (a: unknown, b: unknown) => JSON.stringify(stable(a)) === JSON.stringify(stable(b));

/** 模板内容 hash：按键序无关的稳定序列化计算（导出→导入往返一致，seed 幂等查重用） */
export function templateHash(files: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(stable(files))).digest("hex");
}
