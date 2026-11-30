"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Modal } from "@/components/ui/Modal";
import { adminFetch } from "@/lib/tenant/api-client";

interface TenantImg {
  id: string;
  image: string;
  state: "running" | "stopped" | "missing";
  gatewayPort: number;
}
interface UpgradeJob {
  running: boolean;
  image: string;
  startedAt: number;
  current: string | null;
  done: Array<{ tid: string; ok: boolean; error?: string }>;
}
interface ImageData {
  active: string;
  default: string;
  upgrade: UpgradeJob | null;
  tenants: TenantImg[];
}

export function TenantImageManager() {
  const [data, setData] = useState<ImageData | null>(null);
  const [error, setError] = useState("");
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState("");
  const [msg, setMsg] = useState("");
  const [confirmUpgrade, setConfirmUpgrade] = useState(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await adminFetch<ImageData>("/api/admin/tenants/image"));
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
    const t = setInterval(() => {
      // 升级任务进行中时高频轮询
      if (data?.upgrade?.running) void load();
    }, data?.upgrade?.running ? 3000 : 8000);
    pollRef.current = t;
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, [load, data?.upgrade?.running]);

  const run = async (body: Record<string, unknown>, label: string) => {
    setBusy(label);
    setMsg(`正在${label}…`);
    try {
      const d = await adminFetch<Record<string, unknown>>("/api/admin/tenants/image", { body });
      setMsg(`完成：${JSON.stringify(d)}`);
      await load();
    } catch (e) {
      setMsg(`${label}失败：${(e as Error).message}`);
    } finally {
      setBusy("");
    }
  };

  const onSet = () => run({ action: "set", image: input }, "设为生效镜像");
  const onRebuild = (t: TenantImg) => {
    if (!confirm(`用当前生效镜像重建 ${t.id} 容器？\n（state 卷与配置保留，会短暂断开）`)) return;
    run({ action: "rebuild", tenantId: t.id }, `重建 ${t.id}`);
  };
  const onUpgrade = () => {
    setConfirmUpgrade(false);
    run({ action: "upgrade", image: input || undefined }, "一键升级全部租户");
  };

  const job = data?.upgrade;

  return (
    <div className="space-y-4">
      {error && <div className="rounded-lg bg-red-50 px-4 py-2 text-sm text-red-600">{error}</div>}
      {msg && <div className="rounded-lg bg-blue-50 px-4 py-2 text-sm text-blue-700">{msg}</div>}

      {/* 生效镜像控制 */}
      <div className="rounded-2xl bg-white p-5 shadow-sm ring-1 ring-gray-100">
        <h3 className="mb-3 text-sm font-semibold text-gray-800">生效镜像</h3>
        <div className="mb-3 text-sm text-gray-500">
          当前生效：<span className="rounded bg-gray-100 px-2 py-0.5 font-mono text-xs text-gray-700">{data?.active}</span>
          <span className="ml-2 text-xs text-gray-400">（默认 {data?.default}）</span>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={`留空 = 使用当前生效镜像，如 ${data?.default || "ghcr.io/openclaw/openclaw:2026.11.7"}`}
            className="min-w-[420px] flex-1 rounded-lg border border-gray-200 px-3 py-2 text-sm font-mono"
          />
          <button
            disabled={busy !== "" || !input.trim()}
            onClick={onSet}
            className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
          >
            设为生效
          </button>
          <button
            disabled={busy !== ""}
            onClick={() => setConfirmUpgrade(true)}
            className="rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50"
          >
            一键升级全部租户
          </button>
        </div>
        <p className="mt-2 text-xs text-gray-400">
          一键升级会用生效镜像逐个重建全部租户容器，顺序执行（避免内存尖峰），耗时分钟级；期间各租户聊天短暂断开。
        </p>
      </div>

      {/* 升级任务进度 */}
      {job?.running && (
        <div className="rounded-2xl bg-blue-50 p-5 ring-1 ring-blue-100">
          <div className="mb-2 text-sm font-medium text-blue-800">
            升级进行中：{job.image}
            {job.current && <span className="ml-2 text-blue-600">正在处理 {job.current}…</span>}
          </div>
          <div className="flex flex-wrap gap-2">
            {job.done.map((d) => (
              <span
                key={d.tid}
                className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                  d.ok ? "bg-emerald-100 text-emerald-700" : "bg-red-100 text-red-700"
                }`}
                title={d.error}
              >
                {d.tid} {d.ok ? "✓" : "✗"}
              </span>
            ))}
          </div>
        </div>
      )}

      {/* 各租户实际镜像 */}
      <div className="overflow-x-auto rounded-2xl bg-white shadow-sm ring-1 ring-gray-100">
        <table className="w-full min-w-[700px] text-sm">
          <thead>
            <tr className="border-b border-gray-100">
              <th className="px-4 py-3 text-left font-medium text-gray-500">租户</th>
              <th className="px-4 py-3 text-left font-medium text-gray-500">端口</th>
              <th className="px-4 py-3 text-left font-medium text-gray-500">状态</th>
              <th className="px-4 py-3 text-left font-medium text-gray-500">运行镜像</th>
              <th className="px-4 py-3 text-right font-medium text-gray-500">操作</th>
            </tr>
          </thead>
          <tbody>
            {data?.tenants.map((t) => {
              const mismatch = data && t.image && t.image !== data.active;
              return (
                <tr key={t.id} className="border-b border-gray-50 last:border-0">
                  <td className="px-4 py-3 font-medium text-gray-800">{t.id}</td>
                  <td className="px-4 py-3 text-gray-600">{t.gatewayPort}</td>
                  <td className="px-4 py-3 text-gray-600">{t.state}</td>
                  <td className="max-w-[360px] px-4 py-3">
                    <span className="truncate font-mono text-xs text-gray-600" title={t.image}>
                      {t.image || "-"}
                    </span>
                    {mismatch && (
                      <span className="ml-2 rounded-full bg-amber-50 px-2 py-0.5 text-xs text-amber-700">
                        非生效镜像
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-right">
                    <button
                      disabled={busy !== ""}
                      onClick={() => onRebuild(t)}
                      className="rounded-lg bg-blue-50 px-3 py-1.5 text-xs font-medium text-blue-600 hover:bg-blue-100 disabled:opacity-50"
                    >
                      用生效镜像重建
                    </button>
                  </td>
                </tr>
              );
            })}
            {!data?.tenants?.length && (
              <tr>
                <td colSpan={5} className="px-4 py-10 text-center text-gray-400">
                  暂无租户
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <Modal
        open={confirmUpgrade}
        onClose={() => setConfirmUpgrade(false)}
        title="确认一键升级全部租户"
      >
        <div className="space-y-4">
          <p className="text-sm text-gray-600">
            将用生效镜像 <span className="font-mono text-xs">{input.trim() || data?.active}</span> 逐个重建全部租户容器。
            过程顺序执行、耗时分钟级，各租户会短暂断开。是否继续？
          </p>
          <div className="flex justify-end gap-3">
            <button
              onClick={() => setConfirmUpgrade(false)}
              className="rounded-lg bg-gray-100 px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-200"
            >
              取消
            </button>
            <button
              onClick={onUpgrade}
              className="rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700"
            >
              确认升级
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
