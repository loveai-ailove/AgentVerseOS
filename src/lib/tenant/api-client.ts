"use client";

/** 管理端 API 统一调用（session 鉴权，走 Next 同源 /api/admin/*） */
export async function adminFetch<T = unknown>(
  path: string,
  init?: { method?: string; body?: unknown },
): Promise<T> {
  const r = await fetch(path, {
    method: init?.method || (init?.body ? "POST" : "GET"),
    headers: init?.body ? { "content-type": "application/json" } : undefined,
    body: init?.body ? JSON.stringify(init.body) : undefined,
  });
  const d = (await r.json().catch(() => ({}))) as Record<string, unknown> & T;
  if (!r.ok) {
    throw new Error(String(d.error || `HTTP ${r.status}`));
  }
  return d;
}

/** 下载管理端 JSON 文件（session 同源鉴权；导出模板/清单用），失败抛中文错误 */
export async function downloadAdminJson(path: string, filename: string): Promise<void> {
  const r = await fetch(path);
  if (!r.ok) {
    const d = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    throw new Error(String(d.error || `HTTP ${r.status}`));
  }
  const blob = await r.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export function fmtBytes(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "-";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return v.toFixed(v >= 100 || i === 0 ? 0 : 1) + " " + u[i];
}

export function fmtPct(used: number, total: number): string {
  return total > 0 ? Math.round((used / total) * 100) + "%" : "-";
}
