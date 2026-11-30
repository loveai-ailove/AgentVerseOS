import { NextResponse } from "next/server";
import { handleApiError } from "@/lib/api";
import { requireApiPermission } from "@/lib/auth/api-auth";
import { tenantLogs } from "@/lib/tenant/ops";

/**
 * 容器日志
 * GET ?tenant=&tail=200&scope=ws,gateway&level=warn&q=xxx
 *   → { container, lines, total, shown }
 * scope/level/q 任一缺失则不过滤该项
 */
export async function GET(request: Request) {
  try {
    await requireApiPermission("tenant:logs:list");
    const params = new URL(request.url).searchParams;
    const tenant = String(params.get("tenant") || "").trim();
    if (!tenant) throw new Error("缺少 tenant 参数");
    const tail = Number(params.get("tail") || "200");
    const scopeRaw = String(params.get("scope") || "").trim();
    const level = String(params.get("level") || "all").trim() as "all" | "warn" | "error";
    const q = String(params.get("q") || "").trim();
    const filter =
      scopeRaw || level !== "all" || q
        ? {
            scopes: scopeRaw ? scopeRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
            level,
            q: q || undefined,
          }
        : undefined;
    return NextResponse.json(await tenantLogs(tenant, tail, filter));
  } catch (e) {
    return handleApiError(e, "加载日志失败");
  }
}
