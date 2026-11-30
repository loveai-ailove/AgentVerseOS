"use client";

import { useCallback, useEffect, useState } from "react";
import { adminFetch, fmtBytes, fmtPct } from "@/lib/tenant/api-client";

interface Overview {
  host: {
    memTotal: number;
    memUsed: number;
    diskTotal: number;
    diskFree: number;
    cpuPct: number | null;
    loadAvg: string;
    cores: number;
  };
  containers: { total: number; running: number; stopped: number; missing: number };
  images: {
    activeImage: string;
    activeVersion: string;
    versions: Array<{ image: string; count: number }>;
    offActive: Array<{ id: string; image: string }>;
  };
  time: number;
}

function Bar({ pct, color }: { pct: number; color: string }) {
  return (
    <div className="h-2 overflow-hidden rounded-full bg-gray-100">
      <div className={`h-full rounded-full ${color}`} style={{ width: `${Math.min(100, Math.max(0, pct))}%` }} />
    </div>
  );
}

/** 工作台：服务器状态 + 容器数量与状态 + 镜像版本（30s 轮询） */
export function WorkbenchOverview() {
  const [d, setD] = useState<Overview | null>(null);
  const [error, setError] = useState("");
  const [now, setNow] = useState(Date.now());

  const load = useCallback(async () => {
    try {
      setD(await adminFetch<Overview>("/api/admin/tenants/overview"));
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 30_000);
    const c = setInterval(() => setNow(Date.now()), 5_000);
    return () => {
      clearInterval(t);
      clearInterval(c);
    };
  }, [load]);

  if (error) {
    return (
      <div className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
        <div className="text-sm text-red-500">服务器状态加载失败：{error}</div>
      </div>
    );
  }
  if (!d) {
    return (
      <div className="rounded-2xl bg-white p-8 text-center text-sm text-gray-400 shadow-sm ring-1 ring-gray-100">
        服务器状态加载中…
      </div>
    );
  }

  const h = d.host;
  const c = d.containers;
  const img = d.images;
  const elapsed = Math.max(0, Math.round((now - d.time) / 1000));

  return (
    <div className="space-y-4">
      {/* 服务器资源 */}
      <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
        <div className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
          <div className="mb-1 flex items-center justify-between text-sm">
            <span className="font-medium text-gray-700">内存</span>
            <span className="text-xs text-gray-500">
              {fmtBytes(h.memUsed)} / {fmtBytes(h.memTotal)}（{fmtPct(h.memUsed, h.memTotal)}）
            </span>
          </div>
          <Bar pct={(h.memUsed / Math.max(1, h.memTotal)) * 100} color="bg-blue-500" />
        </div>
        <div className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
          <div className="mb-1 flex items-center justify-between text-sm">
            <span className="font-medium text-gray-700">CPU</span>
            <span className="text-xs text-gray-500">
              {h.cpuPct != null ? `${h.cpuPct}%` : "-"}
              {h.cores ? ` / ${h.cores} 核` : ""}
            </span>
          </div>
          <Bar pct={h.cpuPct ?? 0} color="bg-violet-500" />
          {h.loadAvg && <div className="mt-1 text-xs text-gray-400">负载 {h.loadAvg}</div>}
        </div>
        <div className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
          <div className="mb-1 flex items-center justify-between text-sm">
            <span className="font-medium text-gray-700">磁盘（/）</span>
            <span className="text-xs text-gray-500">
              空闲 {fmtBytes(h.diskFree)} / 共 {fmtBytes(h.diskTotal)}
            </span>
          </div>
          <Bar pct={(h.diskFree / Math.max(1, h.diskTotal)) * 100} color="bg-emerald-500" />
        </div>
        <div className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
          <div className="mb-1 text-sm font-medium text-gray-700">租户容器</div>
          <div className="flex items-baseline gap-2">
            <span className="text-2xl font-semibold text-gray-900">{c.running}</span>
            <span className="text-xs text-gray-500">运行中 / 共 {c.total}</span>
          </div>
          <div className="mt-1 text-xs text-gray-400">
            休眠 {c.stopped} · 缺失 {c.missing}
          </div>
        </div>
      </div>

      {/* 镜像版本 */}
      <div className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
        <div className="mb-2 text-sm font-medium text-gray-700">OpenClaw 镜像版本</div>
        <div className="flex flex-wrap items-center gap-x-6 gap-y-1 text-sm">
          <span className="text-gray-600">
            生效版本：<span className="font-mono text-gray-900">{img.activeVersion}</span>
            <span className="ml-2 font-mono text-xs text-gray-400" title={img.activeImage}>
              {img.activeImage}
            </span>
          </span>
        </div>
        <div className="mt-2 flex flex-wrap gap-2">
          {img.versions.map((v) => (
            <span
              key={v.image}
              className={`rounded-full px-3 py-1 font-mono text-xs ${
                v.image === img.activeImage
                  ? "bg-emerald-50 text-emerald-700"
                  : "bg-amber-50 text-amber-700"
              }`}
              title={v.image}
            >
              {v.image.includes(":") ? v.image.slice(v.image.lastIndexOf(":") + 1) : v.image} × {v.count}
            </span>
          ))}
        </div>
        {img.offActive.length > 0 && (
          <div className="mt-2 text-xs text-amber-600">
            以下容器仍在旧镜像（可到「镜像升级」页处理）：
            {img.offActive.map((x) => x.id).join("、")}
          </div>
        )}
        <div className="mt-2 text-xs text-gray-400">
          更新于 {new Date(d.time).toLocaleTimeString("zh-CN", { hour12: false })}（{elapsed} 秒前，30 秒自动刷新）
        </div>
      </div>
    </div>
  );
}
