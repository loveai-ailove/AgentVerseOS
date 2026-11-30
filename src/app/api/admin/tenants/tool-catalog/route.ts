import { NextResponse } from "next/server";
import { handleApiError } from "@/lib/api";
import { requireApiPermission } from "@/lib/auth/api-auth";
import { getToolCatalog } from "@/lib/tenant/tool-catalog";

/**
 * 工具目录（来自租户容器内 OpenClaw 内置 tool-catalog，随镜像版本一致）
 * GET ?tenant=&fresh=1 → { profiles, profileTools: { [profile]: string[] }, sections: [{ id, label, tools: [{ id, label, description }] }] }
 */
export async function GET(request: Request) {
  try {
    await requireApiPermission("tenant:agent:list");
    const params = new URL(request.url).searchParams;
    const tenant = String(params.get("tenant") || "").trim();
    if (!tenant) throw new Error("缺少 tenant 参数");
    return NextResponse.json(await getToolCatalog(tenant, params.get("fresh") !== "1"));
  } catch (e) {
    return handleApiError(e, "加载工具目录失败");
  }
}
