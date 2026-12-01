import { NextResponse } from "next/server";
import { handleApiError } from "@/lib/api";
import { requireApiPermission } from "@/lib/auth/api-auth";
import { logOperation } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { OperType } from "@/generated/prisma/client";
import {
  applyModelsToAll,
  deleteModel,
  listModels,
  saveModel,
  setDefaultModel,
  testModelConnection,
} from "@/lib/tenant/catalog";

/**
 * 平台模型目录
 * GET  → { models }（api key 已掩码）
 * POST → { action: "save", model } 新增/编辑
 *        新增只需 baseUrl + modelId（请求模型名）+ apiKey，服务商标识缺省按 baseUrl 自动派生
 *        { action: "delete", id } 删除
 *        { action: "setDefault", id } 设默认主模型（全局唯一）
 *        { action: "test", model } 测试连通性（不写库）
 *        { action: "apply" } 下发到全部租户（逐个重启，分钟级）
 */
export async function GET() {
  try {
    await requireApiPermission("tenant:model:list");
    return NextResponse.json({ models: await listModels() });
  } catch (e) {
    return handleApiError(e, "加载模型目录失败");
  }
}

export async function POST(request: Request) {
  const t0 = Date.now();
  try {
    await requireApiPermission("tenant:model:manage");
    const body = (await request.json().catch(() => ({}))) as {
      action?: "save" | "delete" | "setDefault" | "test" | "apply";
      model?: Record<string, unknown>;
      id?: string;
    };
    const action = body.action;

    if (action === "save") {
      if (!body.model || typeof body.model !== "object") throw new Error("缺少 model");
      const savedId = await saveModel(body.model as Parameters<typeof saveModel>[0]);
      await logOperation({
        module: "模型管理", operType: body.model.id ? OperType.UPDATE : OperType.CREATE,
        description: `保存模型 ${savedId}`, request, costTime: Date.now() - t0,
      });
      return NextResponse.json({ status: "saved", id: savedId });
    }

    if (action === "delete") {
      const id = String(body.id || "").trim();
      if (!id) throw new Error("缺少 id");
      await deleteModel(id);
      await logOperation({
        module: "模型管理", operType: OperType.DELETE,
        description: `删除模型 ${id}`, request, costTime: Date.now() - t0,
      });
      return NextResponse.json({ status: "deleted" });
    }

    if (action === "setDefault") {
      const id = String(body.id || "").trim();
      if (!id) throw new Error("缺少 id");
      await setDefaultModel(id);
      await logOperation({
        module: "模型管理", operType: OperType.OTHER,
        description: `设默认主模型 ${id}`, request, costTime: Date.now() - t0,
      });
      return NextResponse.json({ status: "default_set" });
    }

    if (action === "test") {
      const m = (body.model || {}) as { id?: string; baseUrl?: string; apiKey?: string; modelId?: string; api?: string };
      let apiKey = String(m.apiKey || "");
      // 编辑场景：密钥留空或为掩码时，用模型 id 回查真实 key
      if ((!apiKey || apiKey.includes("****")) && m.id) {
        const cur = await prisma.ocModel.findUnique({ where: { id: String(m.id).trim() } });
        if (cur) apiKey = cur.apiKey;
      }
      const result = await testModelConnection({
        baseUrl: String(m.baseUrl || ""),
        apiKey,
        modelId: String(m.modelId || ""),
        api: m.api ? String(m.api) : undefined,
      });
      await logOperation({
        module: "模型管理", operType: OperType.OTHER,
        description: `测试模型连通 ${m.modelId || "?"}: ${result.ok ? "成功" : "失败 " + result.error}`,
        request, costTime: Date.now() - t0,
      });
      return NextResponse.json(result);
    }

    if (action === "apply") {
      // 顺序下发全部租户（逐个重启容器），可能耗时数分钟
      const result = await applyModelsToAll();
      await logOperation({
        module: "模型管理", operType: OperType.OTHER,
        description: `下发模型目录：成功 ${result.ok}，失败 ${result.failed.length}`,
        request, costTime: Date.now() - t0,
      });
      return NextResponse.json(result);
    }

    throw new Error("未知操作 " + String(action));
  } catch (e) {
    return handleApiError(e, "模型操作失败");
  }
}
