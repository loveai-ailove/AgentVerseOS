import { NextResponse } from "next/server";
import { handleApiError } from "@/lib/api";
import { requireApiPermission } from "@/lib/auth/api-auth";
import { getOverview } from "@/lib/tenant/ops";

/** 工作台概览：服务器状态（内存/磁盘/CPU/负载）+ 容器数量与状态 + 镜像版本分布（秒开） */
export async function GET() {
  try {
    await requireApiPermission("system:dashboard:view");
    return NextResponse.json(await getOverview());
  } catch (e) {
    return handleApiError(e, "加载工作台数据失败");
  }
}
