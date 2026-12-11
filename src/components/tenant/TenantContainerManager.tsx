"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Modal } from "@/components/ui/Modal";
import { adminFetch, fmtBytes, fmtPct } from "@/lib/tenant/api-client";

interface TenantRow {
  id: string;
  label: string;
  gatewayPort: number;
  status: string;
  createdAt: string;
  container: string;
  containerState: "running" | "stopped" | "missing";
  image: string;
  containerIp: string;
  secretMasked: string;
  nameCustom?: boolean; // 容器名为手动编辑值（非派生）
  ipCustom?: boolean; // 容器 IP 为手动编辑值（非派生）
}
interface Resources {
  memTotal: number;
  memUsed: number;
  diskTotal: number;
  diskFree: number;
  cpuPct: number | null;
  loadAvg: string;
  cores: number;
}
interface ContainerStat {
  name: string;
  mem: string;
  cpu: string;
}
/** 孤儿租户：sys_tenant 有记录但无同名 sys_user（删用户未清租户的残留） */
interface OrphanTenant {
  id: string;
  label: string;
  status: string;
  container: string;
  containerState: TenantRow["containerState"];
  stateDir: string;
  stateExists: boolean;
}

const STATE_LABEL: Record<TenantRow["containerState"], [string, string]> = {
  running: ["运行中", "bg-emerald-50 text-emerald-700"],
  stopped: ["已停止", "bg-amber-50 text-amber-700"],
  missing: ["无容器", "bg-gray-100 text-gray-500"],
};
const TENANT_STATUS: Record<string, string> = {
  PENDING: "供给中",
  ACTIVE: "正常",
  DISABLED: "已禁用",
  FAILED: "失败",
};
const PAGE_SIZE = 10;

export function TenantContainerManager() {
  const [tenants, setTenants] = useState<TenantRow[]>([]);
  const [orphans, setOrphans] = useState<OrphanTenant[]>([]);
  const [tenantsLoaded, setTenantsLoaded] = useState(false);
  const [stats, setStats] = useState<ContainerStat[]>([]);
  const [resources, setResources] = useState<Resources | null>(null);
  const [time, setTime] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [actionMsg, setActionMsg] = useState("");
  const [page, setPage] = useState(1);
  const [now, setNow] = useState(Date.now());
  const [maintain, setMaintain] = useState<TenantRow | null>(null);

  // 秒开：第一屏不带 stats；stats/资源异步补拉 + 10s 轮询
  const load = useCallback(async (withStats: boolean) => {
    try {
      const d = await adminFetch<{
        tenants: TenantRow[];
        stats: ContainerStat[];
        resources: Resources;
        orphans?: OrphanTenant[];
        time: number;
      }>(`/api/admin/tenants${withStats ? "?withStats=1" : ""}`);
      setTenants(d.tenants);
      setOrphans(d.orphans ?? []);
      setTenantsLoaded(true);
      setResources(d.resources);
      setTime(d.time);
      if (withStats) setStats(d.stats);
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load(false); // 秒开
    void load(true); // 异步补 stats
    const t = setInterval(() => void load(true), 10_000);
    const c = setInterval(() => setNow(Date.now()), 1_000);
    return () => {
      clearInterval(t);
      clearInterval(c);
    };
  }, [load]);

  const doAction = async (
    t: TenantRow,
    action: "stop" | "start" | "restart" | "disable" | "enable",
  ) => {
    const label = { stop: "停止", start: "启动", restart: "重启", disable: "禁用", enable: "启用" }[action];
    if (
      action === "disable" &&
      !confirm(`禁用 ${t.id}？\n容器会被停止，且该账号的聊天入口下线；state 卷与对话数据保留，可随时重新启用。`)
    )
      return;
    setBusy(t.id + ":" + action);
    setActionMsg(`正在${label} ${t.id} …`);
    try {
      const d = await adminFetch<{ status: string }>("/api/admin/tenants", {
        body: { tenantId: t.id, action },
      });
      setActionMsg(`${t.id} ${label}成功：${d.status}`);
      await load(true);
    } catch (e) {
      setActionMsg(`${t.id} ${label}失败：${(e as Error).message}`);
    } finally {
      setBusy("");
    }
  };

  /** 销毁 = 彻底删除（不可逆）：删容器 + 专属网络 + state 目录 + 注册表。需输入租户 id 二次确认。
   *  以前「销毁（删容器、保留 state）」与「彻底清理」两个入口并存，语义冲突；
   *  2026-12-02 用户定案：只保留「销毁」，行为即原彻底清理。 */
  const doPurge = async (t: { id: string }, verb = "销毁") => {
    if (
      !confirm(
        `${verb} ${t.id}？\n将删除：容器、专属网络、state 目录（对话/记忆/配置全部不可恢复）、同名登录账号（该用户将无法再登录）、注册表记录。`,
      )
    )
      return;
    const typed = prompt(`请输入租户 id「${t.id}」确认${verb}：`);
    if (typed === null) return;
    if (typed.trim() !== t.id) {
      setActionMsg(`确认不匹配（输入 ${typed.trim() || "空"}），已取消`);
      return;
    }
    setBusy(t.id + ":purge");
    setActionMsg(`正在${verb} ${t.id} …`);
    try {
      const d = await adminFetch<{ status: string; stateRemoved?: boolean; userRemoved?: boolean }>("/api/admin/tenants", {
        body: { tenantId: t.id, action: "purge", confirm: t.id },
      });
      setActionMsg(
        `${t.id} 已${verb}（state ${d.stateRemoved ? "已删除" : "未删除"}，登录账号${d.userRemoved ? "已删除" : "无同名账号"}）`,
      );
      await load(true);
    } catch (e) {
      setActionMsg(`${t.id} ${verb}失败：${(e as Error).message}`);
    } finally {
      setBusy("");
    }
  };

  // 分页
  const totalPages = Math.max(1, Math.ceil(tenants.length / PAGE_SIZE));
  const curPage = Math.min(page, totalPages);
  const paged = useMemo(
    () => tenants.slice((curPage - 1) * PAGE_SIZE, curPage * PAGE_SIZE),
    [tenants, curPage],
  );

  const statOf = (name: string) => stats.find((s) => s.name === name);
  const running = tenants.filter((t) => t.containerState === "running").length;
  const stopped = tenants.filter((t) => t.containerState === "stopped").length;
  const missing = tenants.filter((t) => t.containerState === "missing").length;
  const elapsed = time ? Math.max(0, Math.round((now - time) / 1000)) : 0;
  const res = resources;

  return (
    <div className="space-y-4">
      {error && <div className="rounded-lg bg-red-50 px-4 py-2 text-sm text-red-600">{error}</div>}
      {actionMsg && (
        <div className="rounded-lg bg-blue-50 px-4 py-2 text-sm text-blue-700">{actionMsg}</div>
      )}

      {/* 主机资源 */}
      {res && (
        <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
          <div className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
            <div className="mb-1 flex items-center justify-between text-sm">
              <span className="font-medium text-gray-700">内存</span>
              <span className="text-xs text-gray-500">
                {fmtBytes(res.memUsed)} / {fmtBytes(res.memTotal)}（{fmtPct(res.memUsed, res.memTotal)}）
              </span>
            </div>
            <div className="h-2 overflow-hidden rounded-full bg-gray-100">
              <div
                className="h-full rounded-full bg-blue-500"
                style={{ width: `${Math.min(100, (res.memUsed / Math.max(1, res.memTotal)) * 100)}%` }}
              />
            </div>
          </div>
          <div className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
            <div className="mb-1 flex items-center justify-between text-sm">
              <span className="font-medium text-gray-700">CPU</span>
              <span className="text-xs text-gray-500">
                {res.cpuPct != null ? `${res.cpuPct}%` : "-"}
                {res.cores ? ` / ${res.cores} 核` : ""}
              </span>
            </div>
            <div className="h-2 overflow-hidden rounded-full bg-gray-100">
              <div
                className="h-full rounded-full bg-violet-500"
                style={{ width: `${res.cpuPct ?? 0}%` }}
              />
            </div>
            {res.loadAvg && <div className="mt-1 text-xs text-gray-400">负载 {res.loadAvg}</div>}
          </div>
          <div className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
            <div className="mb-1 flex items-center justify-between text-sm">
              <span className="font-medium text-gray-700">磁盘（/）</span>
              <span className="text-xs text-gray-500">
                空闲 {fmtBytes(res.diskFree)} / 共 {fmtBytes(res.diskTotal)}
              </span>
            </div>
            <div className="h-2 overflow-hidden rounded-full bg-gray-100">
              <div
                className="h-full rounded-full bg-emerald-500"
                style={{
                  width: `${Math.min(100, (res.diskFree / Math.max(1, res.diskTotal)) * 100)}%`,
                }}
              />
            </div>
          </div>
          <div className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-gray-100">
            <div className="mb-1 text-sm font-medium text-gray-700">租户容器</div>
            <div className="flex items-baseline gap-2">
              <span className="text-2xl font-semibold text-gray-900">{running}</span>
              <span className="text-xs text-gray-500">运行中 / 共 {tenants.length}</span>
            </div>
            <div className="mt-1 text-xs text-gray-400">
              休眠 {stopped} · 缺失 {missing}
            </div>
          </div>
        </div>
      )}

      {/* 租户容器列表 */}
      <div className="overflow-x-auto rounded-2xl bg-white shadow-sm ring-1 ring-gray-100">
        <table className="w-full min-w-[1080px] text-sm">
          <thead>
            <tr className="border-b border-gray-100">
              <th className="px-4 py-3 text-left font-medium text-gray-500">租户</th>
              <th className="px-4 py-3 text-left font-medium text-gray-500">状态</th>
              <th className="px-4 py-3 text-left font-medium text-gray-500">端口 / IP</th>
              <th className="px-4 py-3 text-left font-medium text-gray-500">容器</th>
              <th className="px-4 py-3 text-left font-medium text-gray-500">容器镜像</th>
              <th className="px-4 py-3 text-left font-medium text-gray-500">内存</th>
              <th className="px-4 py-3 text-left font-medium text-gray-500">CPU</th>
              <th className="px-4 py-3 text-left font-medium text-gray-500">创建时间</th>
              <th className="px-4 py-3 text-right font-medium text-gray-500">操作</th>
            </tr>
          </thead>
          <tbody>
            {!tenantsLoaded ? (
              <tr>
                <td colSpan={9} className="px-4 py-10 text-center text-gray-400">
                  加载中…
                </td>
              </tr>
            ) : (
              paged.map((t) => {
                const st = statOf(t.container);
                const [label, badge] = STATE_LABEL[t.containerState];
                const isBusy = busy.startsWith(t.id + ":");
                return (
                  <tr key={t.id} className="border-b border-gray-50 last:border-0">
                    <td className="px-4 py-3">
                      <div className="font-medium text-gray-800">{t.id}</div>
                      <div className="text-xs text-gray-400">{t.label || "-"}</div>
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2">
                        <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${badge}`}>
                          {label}
                        </span>
                        <span className="text-xs text-gray-400">
                          {TENANT_STATUS[t.status] || t.status}
                        </span>
                      </div>
                    </td>
                    <td className="px-4 py-3 text-gray-600">
                      <div>{t.gatewayPort}</div>
                      <div className="text-xs text-gray-400">{t.containerIp}</div>
                    </td>
                    <td className="px-4 py-3">
                      <div className="font-mono text-xs text-gray-600">{t.container}</div>
                      <div className="text-xs text-gray-400">密钥 {t.secretMasked || "-"}</div>
                    </td>
                    <td className="max-w-[200px] truncate px-4 py-3 text-xs text-gray-500" title={t.image}>
                      {t.image || "-"}
                    </td>
                    <td className="px-4 py-3 text-xs text-gray-600">{st?.mem ?? "-"}</td>
                    <td className="px-4 py-3 text-xs text-gray-600">{st?.cpu ?? "-"}</td>
                    <td className="px-4 py-3 text-gray-500">
                      {new Date(t.createdAt).toLocaleString("zh-CN", { hour12: false })}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="flex items-center justify-end gap-2">
                        {t.containerState === "running" ? (
                          <>
                            <button
                              disabled={isBusy}
                              onClick={() => doAction(t, "stop")}
                              className="rounded-lg bg-gray-100 px-3 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-200 disabled:opacity-50"
                            >
                              停止
                            </button>
                            <button
                              disabled={isBusy}
                              onClick={() => doAction(t, "restart")}
                              className="rounded-lg bg-blue-50 px-3 py-1.5 text-xs font-medium text-blue-600 hover:bg-blue-100 disabled:opacity-50"
                            >
                              重启
                            </button>
                          </>
                        ) : (
                          <button
                            disabled={isBusy}
                            onClick={() => doAction(t, "start")}
                            className="rounded-lg bg-emerald-50 px-3 py-1.5 text-xs font-medium text-emerald-600 hover:bg-emerald-100 disabled:opacity-50"
                          >
                            启动
                          </button>
                        )}
                        <button
                          onClick={() => setMaintain(t)}
                          className="rounded-lg bg-indigo-50 px-3 py-1.5 text-xs font-medium text-indigo-600 hover:bg-indigo-100"
                        >
                          编辑
                        </button>
                        {t.status === "ACTIVE" ? (
                          <button
                            disabled={isBusy}
                            onClick={() => doAction(t, "disable")}
                            className="rounded-lg bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-700 hover:bg-amber-100 disabled:opacity-50"
                          >
                            禁用
                          </button>
                        ) : (
                          <button
                            disabled={isBusy}
                            onClick={() => doAction(t, "enable")}
                            className="rounded-lg bg-emerald-50 px-3 py-1.5 text-xs font-medium text-emerald-700 hover:bg-emerald-100 disabled:opacity-50"
                          >
                            启用
                          </button>
                        )}
                        <button
                          disabled={isBusy}
                          onClick={() => doPurge(t)}
                          className="rounded-lg bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50"
                        >
                          销毁
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
            {tenantsLoaded && tenants.length === 0 && (
              <tr>
                <td colSpan={9} className="px-4 py-10 text-center text-gray-400">
                  暂无租户（用户在聊天 UI 首次登录时自动供给）
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* 孤儿租户（sys_tenant 有记录但无同名账号） */}
      {orphans.length > 0 && (
        <div className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-amber-200">
          <div className="mb-1 text-sm font-medium text-amber-700">
            孤儿租户（{orphans.length}）
          </div>
          <p className="mb-3 text-xs text-gray-500">
            注册表里有、但系统用户已不存在：删用户时未清理的残留。可直接彻底清理释放容器、网段与磁盘。
          </p>
          <div className="space-y-2">
            {orphans.map((o) => (
              <div
                key={o.id}
                className="flex flex-wrap items-center gap-3 rounded-xl bg-amber-50/70 px-3 py-2 text-xs"
              >
                <span className="font-mono font-medium text-gray-800">{o.id}</span>
                <span className={TENANT_STATUS[o.status] ? "text-gray-600" : "text-gray-400"}>
                  {STATE_LABEL[o.containerState][0]} · {TENANT_STATUS[o.status] || o.status}
                </span>
                <span className="text-gray-400">state 目录{o.stateExists ? "存在" : "不存在"}</span>
                <button
                  disabled={busy !== ""}
                  onClick={() => doPurge(o, "彻底清理")}
                  className="ml-auto rounded-lg bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50"
                >
                  彻底清理
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 分页 */}
      {tenants.length > PAGE_SIZE && (
        <div className="flex items-center justify-between text-sm text-gray-500">
          <span>
            共 {tenants.length} 个容器，第 {curPage} / {totalPages} 页
          </span>
          <div className="flex gap-2">
            <button
              disabled={curPage <= 1}
              onClick={() => setPage(curPage - 1)}
              className="rounded-lg bg-white px-3 py-1.5 ring-1 ring-gray-200 hover:bg-gray-50 disabled:opacity-40"
            >
              上一页
            </button>
            <button
              disabled={curPage >= totalPages}
              onClick={() => setPage(curPage + 1)}
              className="rounded-lg bg-white px-3 py-1.5 ring-1 ring-gray-200 hover:bg-gray-50 disabled:opacity-40"
            >
              下一页
            </button>
          </div>
        </div>
      )}

      {time > 0 && (
        <div className="text-xs text-gray-400">
          数据时间 {new Date(time).toLocaleTimeString("zh-CN", { hour12: false })}（{elapsed} 秒前，10 秒自动刷新）
        </div>
      )}

      <MaintainModal
        tenant={maintain}
        onClose={() => setMaintain(null)}
        onChanged={() => void load(false)}
      />
    </div>
  );
}

function MaintainModal({
  tenant,
  onClose,
  onChanged,
}: {
  tenant: TenantRow | null;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [label, setLabel] = useState("");
  const [port, setPort] = useState("");
  const [ip, setIp] = useState(""); // 空 = 恢复/保持派生
  const [name, setName] = useState(""); // 空 = 恢复/保持派生
  const [manualSecret, setManualSecret] = useState("");
  const [rotatedSecret, setRotatedSecret] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [ok, setOk] = useState("");

  useEffect(() => {
    if (tenant) {
      setLabel(tenant.label || "");
      setPort(String(tenant.gatewayPort));
      setIp(tenant.ipCustom ? tenant.containerIp : "");
      setName(tenant.nameCustom ? tenant.container : "");
      setManualSecret("");
      setRotatedSecret(null);
      setErr("");
      setOk("");
      setCopied(false);
    }
  }, [tenant]);

  if (!tenant) return null;

  const curIpCustom = tenant.ipCustom ? tenant.containerIp : "";
  const curNameCustom = tenant.nameCustom ? tenant.container : "";

  const saveLabel = async () => {
    setBusy("label");
    setErr("");
    setOk("");
    try {
      await adminFetch("/api/admin/tenants", {
        body: { tenantId: tenant.id, action: "rename", label },
      });
      setOk(`显示名已更新${label ? `为「${label}」` : "为空"}`);
      onChanged();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy("");
    }
  };

  const saveNetwork = async () => {
    const p = Number(port.trim());
    const ipT = ip.trim();
    const nameT = name.trim();
    const portChanged = port.trim() !== "" && p !== tenant.gatewayPort;
    const ipChanged = ipT !== curIpCustom;
    const nameChanged = nameT !== curNameCustom;
    if (!portChanged && !ipChanged && !nameChanged) {
      setErr("没有变更（端口 / IP / 容器名均未修改）");
      return;
    }
    if (port.trim() === "" || !Number.isInteger(p)) {
      setErr("端口必须是整数");
      return;
    }
    if (
      !confirm(
        `保存 ${tenant.id} 的地址变更？\n地址实际变化时会重建容器与专属网络并重载 nginx；若租户正在运行，连接会短暂中断。`,
      )
    )
      return;
    setBusy("net");
    setErr("");
    setOk("");
    const changes: { gatewayPort?: number; containerIp?: string; containerName?: string } = {};
    if (portChanged) changes.gatewayPort = p;
    if (ipChanged) changes.containerIp = ipT; // 空串 = 恢复派生
    if (nameChanged) changes.containerName = nameT; // 空串 = 恢复派生
    try {
      const d = await adminFetch<{
        status: string;
        recreated: boolean;
        container: string;
        containerIp: string;
        gatewayPort: number;
      }>("/api/admin/tenants", {
        body: { tenantId: tenant.id, action: "update-network", ...changes },
      });
      setOk(
        `${d.recreated ? "地址已更新，容器已重建" : "地址已更新（无需重建）"}：${d.container} / ${d.containerIp} / 端口 ${d.gatewayPort}`,
      );
      setPort(String(d.gatewayPort));
      setIp(d.containerIp);
      setName(d.container);
      onChanged();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy("");
    }
  };

  const saveManualSecret = async () => {
    const s = manualSecret.trim();
    if (!s) {
      setErr("请输入要设置的密钥值");
      return;
    }
    if (
      !confirm(
        `将 ${tenant.id} 的访问密钥（x-oc-secret）手动设为指定值？\nnnginx 重载后立即生效，已建立的 WS 连接会断开重连。`,
      )
    )
      return;
    setBusy("secret");
    setErr("");
    setOk("");
    try {
      const d = await adminFetch<{ status: string; secretMasked: string }>("/api/admin/tenants", {
        body: { tenantId: tenant.id, action: "set-secret", secret: s },
      });
      setManualSecret("");
      setOk(`密钥已更新为 ${d.secretMasked}`);
      onChanged();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy("");
    }
  };

  const rotate = async () => {
    if (
      !confirm(
        `轮换 ${tenant.id} 的访问密钥（x-oc-secret）？\nnnginx 配置会立即重载，已建立的 WS 连接会断开重连。`,
      )
    )
      return;
    setBusy("rotate");
    setErr("");
    setOk("");
    try {
      const d = await adminFetch<{ secret: string }>("/api/admin/tenants", {
        body: { tenantId: tenant.id, action: "rotate-secret" },
      });
      setRotatedSecret(d.secret);
      setCopied(false);
      setOk("密钥已轮换，nginx 已重载。请复制保存新密钥。");
      onChanged();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy("");
    }
  };

  const inputCls =
    "flex-1 rounded-lg border border-gray-200 px-3 py-2 text-sm focus:border-blue-400 focus:outline-none";

  return (
    <Modal open={!!tenant} onClose={onClose} title={`地址与密钥维护：${tenant.id}`} maxWidth="max-w-2xl">
      <div className="space-y-5">
        {err && <div className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{err}</div>}
        {ok && (
          <div className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{ok}</div>
        )}

        {/* 地址：端口 / 容器 IP / 容器名 */}
        <div className="rounded-xl border border-gray-100 p-3">
          <div className="mb-2 text-xs font-semibold text-gray-500">
            地址（端口 / 容器 IP / 容器名；IP 或容器名留空 = 使用派生值）
          </div>
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <span className="w-24 shrink-0 text-xs text-gray-500">网关端口</span>
              <input
                type="number"
                min={18790}
                max={18899}
                value={port}
                onChange={(e) => setPort(e.target.value)}
                className={`${inputCls} font-mono`}
              />
            </div>
            <div className="flex items-center gap-2">
              <span className="w-24 shrink-0 text-xs text-gray-500">容器 IP</span>
              <input
                value={ip}
                onChange={(e) => setIp(e.target.value)}
                placeholder={`派生值 ${tenant.containerIp}（由端口决定）`}
                className={`${inputCls} font-mono`}
              />
            </div>
            <div className="flex items-center gap-2">
              <span className="w-24 shrink-0 text-xs text-gray-500">容器名</span>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={`派生值 ${tenant.container}（字母/数字开头，可含 . _ -）`}
                className={`${inputCls} font-mono`}
              />
            </div>
            <div className="flex justify-end pt-1">
              <button
                disabled={busy !== ""}
                onClick={saveNetwork}
                className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
              >
                {busy === "net" ? "保存中…" : "保存地址"}
              </button>
            </div>
          </div>
          <p className="mt-2 text-xs text-gray-400">
            端口范围 18790-18899；自定义 IP 时专属网段取该 IP 的 /24（nginx 固定占网段 .2，
            .0/.1/.2/.255 不可用作容器 IP）。地址变化会重建容器，state 卷与配置保留。
          </p>
        </div>

        {/* 访问密钥 */}
        <div className="rounded-xl border border-gray-100 p-3">
          <div className="mb-2 text-xs font-semibold text-gray-500">
            访问密钥（x-oc-secret，nginx → gateway 的信任头）
          </div>
          <div className="mb-2 flex items-center gap-2">
            <code className="flex-1 rounded-lg bg-gray-50 px-3 py-2 font-mono text-sm text-gray-700">
              {tenant.secretMasked || "（未设置）"}
            </code>
            <button
              disabled={busy !== ""}
              onClick={rotate}
              className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {busy === "rotate" ? "轮换中…" : "轮换密钥"}
            </button>
          </div>
          <div className="flex items-center gap-2">
            <input
              value={manualSecret}
              onChange={(e) => setManualSecret(e.target.value)}
              placeholder="手动设置密钥（8-128 位可打印字符，不含空格/引号）"
              className={`${inputCls} font-mono`}
            />
            <button
              disabled={busy !== ""}
              onClick={saveManualSecret}
              className="rounded-lg bg-gray-700 px-4 py-2 text-sm font-medium text-white hover:bg-gray-800 disabled:opacity-50"
            >
              {busy === "secret" ? "保存中…" : "设为此值"}
            </button>
          </div>
          {rotatedSecret && (
            <div className="mt-2 rounded-lg border border-emerald-200 bg-emerald-50 p-3">
              <div className="mb-1 text-xs font-medium text-emerald-700">
                新密钥（仅显示一次，请复制保存）
              </div>
              <div className="flex items-center gap-2">
                <code className="flex-1 break-all rounded bg-white px-2 py-1 font-mono text-xs text-gray-800">
                  {rotatedSecret}
                </code>
                <button
                  onClick={() => {
                    void navigator.clipboard
                      ?.writeText(rotatedSecret)
                      .then(() => setCopied(true))
                      .catch(() => undefined);
                  }}
                  className="rounded bg-emerald-600 px-3 py-1 text-xs text-white hover:bg-emerald-700"
                >
                  {copied ? "已复制" : "复制"}
                </button>
              </div>
            </div>
          )}
        </div>

        {/* 显示名 */}
        <div className="rounded-xl border border-gray-100 p-3">
          <label className="mb-1 block text-xs font-medium text-gray-600">
            显示名（label，仅管理端展示）
          </label>
          <div className="flex gap-2">
            <input
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="留空 = 与账号同名"
              className={inputCls}
            />
            <button
              disabled={busy !== ""}
              onClick={saveLabel}
              className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
            >
              {busy === "label" ? "保存中…" : "保存"}
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
