"use client";

import { useCallback, useEffect, useState } from "react";
import { adminFetch } from "@/lib/tenant/api-client";
import { ALL_TENANTS, type TenantOpt } from "./TenantSelector";

interface ModelOpt {
  providerId: string;
  modelId: string;
  displayName: string;
  type: string;
  enabled: boolean;
  isDefault: boolean;
}
interface Settings {
  identity: { name: string; emoji: string; theme: string; avatar: string };
  primaryModel: string;
  mediaMaxMb: number | null;
}
interface PersonaFile {
  file: string;
  label: string;
  hint: string;
  content: string | null;
}
type Restart = "never" | "if-running" | "always";

/** 平台内置品牌头像（员工端聊天 UI 侧栏智能体卡显示）的提示文案；
 *  真实值由后端按用户统一入口拼成绝对 URL（gateway 不接受站内相对路径）。 */
const AGENT_LOGO_HINT = "/ui/agentverse-logo.svg";
const FALLBACK_LOGO_AVATAR = `${typeof window !== "undefined" ? window.location.origin : ""}${AGENT_LOGO_HINT}`;

const RESTART_OPTS: Array<{ v: Restart; label: string }> = [
  { v: "if-running", label: "仅运行中重启" },
  { v: "never", label: "不重启（下次启动生效）" },
  { v: "always", label: "强制重启" },
];

/** 当前模式由「智能体配置」页头选择器统一控制：ALL_TENANTS=模板修改模式，否则为具体租户 */
export function TenantAgentManager({ tenant }: { tenant: string }) {
  const [tenants, setTenants] = useState<TenantOpt[]>([]);
  const [models, setModels] = useState<ModelOpt[]>([]);
  const [tab, setTab] = useState<"persona" | "identity">("persona");

  const [settings, setSettings] = useState<Settings | null>(null);
  const [mediaInput, setMediaInput] = useState<string>("");
  const [logoAvatar, setLogoAvatar] = useState(FALLBACK_LOGO_AVATAR);
  const [persona, setPersona] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [restart, setRestart] = useState<Restart>("if-running");
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");

  const isAll = tenant === ALL_TENANTS;
  // 「所有租户」= 模板修改模式：读/写都走 __all__（API 侧映射模板）
  const effTenant = isAll ? ALL_TENANTS : tenant;

  const loadTenants = useCallback(async () => {
    try {
      const d = await adminFetch<{ tenants: TenantOpt[] }>("/api/admin/tenants");
      setTenants(d.tenants);
      const m = await adminFetch<{ models: ModelOpt[] }>("/api/admin/tenants/models");
      setModels(m.models.filter((x) => x.enabled && x.type === "LLM").sort((a, b) => (b.isDefault ? 1 : 0) - (a.isDefault ? 1 : 0)));
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void loadTenants();
  }, [loadTenants]);

  const load = useCallback(async () => {
    if (!effTenant) return;
    setLoading(true);
    setError("");
    setMsg("");
    try {
      const d = await adminFetch<{ settings: { identity: Settings["identity"]; primaryModel: string; mediaMaxMb?: number | null }; persona: PersonaFile[]; agentLogoAvatar?: string }>(
        `/api/admin/tenants/agents?tenant=${encodeURIComponent(effTenant)}&withPersona=1`,
      );
      setSettings({ identity: d.settings.identity, primaryModel: d.settings.primaryModel, mediaMaxMb: d.settings.mediaMaxMb ?? null });
      setMediaInput(d.settings.mediaMaxMb != null ? String(d.settings.mediaMaxMb) : "");
      if (d.agentLogoAvatar) setLogoAvatar(d.agentLogoAvatar);
      const p: Record<string, string> = {};
      for (const f of d.persona) p[f.file] = f.content ?? "";
      setPersona(p);
    } catch (e) {
      setError((e as Error).message);
      setSettings(null);
    } finally {
      setLoading(false);
    }
  }, [effTenant]);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async () => {
    if (!settings) return;
    const rawMedia = mediaInput.trim();
    const mediaMaxMb = rawMedia === "" ? null : Number(rawMedia);
    if (mediaMaxMb !== null && (!Number.isInteger(mediaMaxMb) || mediaMaxMb < 1 || mediaMaxMb > 512)) {
      setError("媒体大小上限需填 1-512 的整数（MB），或留空用默认");
      return;
    }
    setSaving(true);
    setError("");
    setMsg("");
    try {
      // 只提交本页字段（工具策略/联网已并入「插件 & 技能」页统一管理）
      const payload = { identity: settings.identity, primaryModel: settings.primaryModel, mediaMaxMb };
      if (isAll) {
        // 「所有租户」= 模板修改模式：写模板对应段（覆盖保存，不碰容器）
        const d = await adminFetch<{ status: string; template?: { name: string } }>(
          "/api/admin/tenants/agents",
          {
            body: {
              tenant: ALL_TENANTS,
              settings: payload,
              persona: tab === "persona" ? persona : undefined,
            },
          },
        );
        setMsg(
          d.template
            ? `已保存到模板 ${d.template.name}（未下发，请到「配置同步」页执行同步）`
            : `已保存：${d.status}`,
        );
      } else {
        const d = await adminFetch<{ status: string }>("/api/admin/tenants/agents", {
          body: { tenant, settings: payload, persona: tab === "persona" ? persona : undefined, restart },
        });
        setMsg(`已保存：${d.status}`);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const modelRef = (m: ModelOpt) => `${m.providerId}/${m.modelId}`;

  return (
    <div className="space-y-4">
      {error && <div className="rounded-lg bg-red-50 px-4 py-2 text-sm text-red-600">{error}</div>}
      {msg && <div className="rounded-lg bg-emerald-50 px-4 py-2 text-sm text-emerald-700">{msg}</div>}

      <div className="flex flex-wrap items-center gap-3">
        <button
          disabled={loading || !tenant}
          onClick={() => load()}
          className="rounded-lg bg-gray-100 px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-200 disabled:opacity-50"
        >
          重新加载
        </button>
      </div>

      {isAll && (
        <div className="rounded-xl border border-blue-100 bg-blue-50/60 px-4 py-2.5 text-xs text-blue-800">
          「所有租户」= 模板修改模式：当前展示统一模板（身份/主模型 + 人设 3 文件），保存即覆盖该模板（不碰容器），
          到「配置同步」页统一下发到全部 {tenants.length} 个租户。头像上传仅支持单租户（USER.md 属用户个人数据，不入模板）。
        </div>
      )}

      {loading || !settings ? (
        <div className="rounded-2xl bg-white p-10 text-center text-sm text-gray-400 shadow-sm ring-1 ring-gray-100">
          加载中…
        </div>
      ) : (
        <div className="rounded-2xl bg-white shadow-sm ring-1 ring-gray-100">
          {/* Tab 头 */}
          <div className="flex items-center gap-1 border-b border-gray-100 px-3 pt-2">
            {(
              [
                ["persona", "人设文件"],
                ["identity", "身份 & 模型"],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                onClick={() => setTab(k)}
                className={`rounded-t-lg px-4 py-2 text-sm font-medium ${
                  tab === k
                    ? "border-b-2 border-blue-600 text-blue-700"
                    : "text-gray-500 hover:text-gray-700"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="p-4">
            {tab === "persona" && (
              <div className="space-y-4">
                <p className="text-xs text-gray-400">
                  {isAll
                    ? "模板人设 3 文件（同步时整体下发）；USER.md 属用户个人数据，不入模板。"
                    : "智能体工作区的人格与偏好文件。保存即时生效（新会话注入），不需要重启容器。"}
                </p>
                {(isAll ? (["SOUL.md", "IDENTITY.md", "AGENTS.md"] as const) : (["SOUL.md", "IDENTITY.md", "USER.md", "AGENTS.md"] as const)).map((f) => (
                  <div key={f}>
                    <div className="mb-1 flex items-baseline gap-2">
                      <span className="font-mono text-xs font-medium text-gray-700">{f}</span>
                      <span className="text-xs text-gray-400">
                        {f === "SOUL.md" && "人设与语气（核心）"}
                        {f === "IDENTITY.md" && "名字 / 表情 / 形象"}
                        {f === "USER.md" && "用户长期偏好"}
                        {f === "AGENTS.md" && "工作区行为约定"}
                      </span>
                    </div>
                    <textarea
                      value={persona[f] ?? ""}
                      onChange={(e) => setPersona({ ...persona, [f]: e.target.value })}
                      spellCheck={false}
                      placeholder="（空）"
                      className="block min-h-[140px] w-full resize-y rounded-lg border border-gray-200 bg-gray-50 p-3 font-mono text-xs leading-5 text-gray-800 focus:border-blue-400 focus:outline-none"
                    />
                  </div>
                ))}
              </div>
            )}

            {tab === "identity" && (
              <div className="grid max-w-2xl grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs font-medium text-gray-600">名字（agent 自称）</label>
                  <input
                    value={settings.identity.name}
                    onChange={(e) =>
                      setSettings({ ...settings, identity: { ...settings.identity, name: e.target.value } })
                    }
                    placeholder="留空 = 默认"
                    className="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-gray-600">表情 Emoji</label>
                  <input
                    value={settings.identity.emoji}
                    onChange={(e) =>
                      setSettings({ ...settings, identity: { ...settings.identity, emoji: e.target.value } })
                    }
                    placeholder="如 🦞"
                    className="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-gray-600">主题 Theme</label>
                  <input
                    value={settings.identity.theme}
                    onChange={(e) =>
                      setSettings({ ...settings, identity: { ...settings.identity, theme: e.target.value } })
                    }
                    placeholder="一句话气质描述"
                    className="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-gray-600">头像（data URI）</label>
                  <input
                    value={settings.identity.avatar}
                    onChange={(e) =>
                      setSettings({ ...settings, identity: { ...settings.identity, avatar: e.target.value } })
                    }
                    placeholder="上传图片或点右侧按钮使用内置 logo；员工端只渲染 data URI"
                    className="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm"
                  />
                  <div className="mt-1.5 flex items-center gap-2">
                      <label className="cursor-pointer rounded-lg bg-indigo-50 px-3 py-1.5 text-xs font-medium text-indigo-600 hover:bg-indigo-100">
                        {isAll ? "上传图片（共享，≤1.5MB，适用所有租户）" : "上传图片（≤1.5MB，内联为 data URI）"}
                        <input
                          type="file"
                          accept="image/png,image/jpeg,image/webp,image/gif"
                          className="hidden"
                          disabled={saving}
                          onChange={(e) => {
                            const f = e.target.files?.[0];
                            e.target.value = "";
                            if (!f) return;
                            void (async () => {
                              try {
                                const fd = new FormData();
                                fd.append("tenant", isAll ? "all" : tenant);
                                fd.append("file", f);
                                const r = await fetch("/api/admin/tenants/avatars", { method: "POST", body: fd });
                                const d = (await r.json().catch(() => ({}))) as { url?: string; error?: string };
                                if (!r.ok || !d.url) throw new Error(d.error || `HTTP ${r.status}`);
                                setSettings((s) =>
                                  s ? { ...s, identity: { ...s.identity, avatar: d.url! } } : s,
                                );
                                setMsg(
                                  isAll
                                    ? "头像已上传（共享），点右下角「同步到所有租户」下发"
                                    : "头像已上传，记得点「保存」写入配置",
                                );
                              } catch (err) {
                                setError((err as Error).message);
                              }
                            })();
                          }}
                        />
                      </label>
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() =>
                          setSettings({
                            ...settings,
                            identity: { ...settings.identity, avatar: logoAvatar },
                          })
                        }
                        title="填入平台内置 AgentVerse logo（data URI），保存后员工端智能体卡显示该图标"
                        className="rounded-lg bg-gray-100 px-3 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-200 disabled:opacity-50"
                      >
                        使用 AgentVerse logo
                      </button>
                      {settings.identity.avatar && (
                        <img
                          src={settings.identity.avatar}
                          alt="头像预览"
                          className="h-8 w-8 rounded-full object-cover ring-1 ring-gray-200"
                          onError={(e) => ((e.target as HTMLImageElement).style.display = "none")}
                        />
                      )}
                    </div>
                </div>
                <div className="sm:col-span-2">
                  <label className="mb-1 block text-xs font-medium text-gray-600">主模型</label>
                  <select
                    value={settings.primaryModel}
                    onChange={(e) => setSettings({ ...settings, primaryModel: e.target.value })}
                    className="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm"
                  >
                    <option value="">跟随平台默认主模型</option>
                    {models.map((m) => (
                      <option key={modelRef(m)} value={modelRef(m)}>
                        {m.displayName || modelRef(m)}
                        {m.isDefault ? "（平台默认）" : ""}
                      </option>
                    ))}
                  </select>
                  <p className="mt-1 text-xs text-gray-400">
                    当前值 {settings.primaryModel ? `：${settings.primaryModel}` : "（跟随平台默认）"}。模型目录在「模型管理」页维护。
                  </p>
                </div>
                <div className="border-t border-gray-100 pt-4 sm:col-span-2">
                  <div className="mb-2 text-xs font-medium text-gray-600">运行限制</div>
                  <div className="flex flex-wrap items-end gap-3">
                    <div>
                      <label className="mb-1 block text-xs text-gray-500">媒体大小上限（MB）</label>
                      <input
                        value={mediaInput}
                        onChange={(e) => setMediaInput(e.target.value)}
                        placeholder="留空 = 用默认"
                        inputMode="numeric"
                        className="w-40 rounded-lg border border-gray-200 px-3 py-2 text-sm"
                      />
                    </div>
                    <div className="pb-2 text-xs text-gray-400">
                      已保存：{settings.mediaMaxMb === null ? "未设置（用默认）" : `${settings.mediaMaxMb}MB`}
                    </div>
                  </div>
                  <p className="mt-2 max-w-2xl text-xs leading-5 text-gray-400">
                    留空 = 不写这条配置，沿用 gateway 默认：员工端单个附件上传上限约 <b>20MB</b>，智能体回传/生成的文件暂存上限 <b>5MB</b>（超过会发送失败）。
                    填写后两者同时按此值生效（1-512 的整数）。保存后按下方重启策略生效。
                  </p>
                  {isAll && (
                    <p className="mt-1 max-w-2xl text-xs leading-5 text-amber-600">
                      模板里留空并同步后，租户已有的该项配置会被删除（回到默认），属预期行为。
                    </p>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* 保存栏 */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-gray-100 px-4 py-3">
            <div className="flex items-center gap-3">
              {tab !== "persona" && (
                <select
                  value={restart}
                  onChange={(e) => setRestart(e.target.value as Restart)}
                  className="rounded-lg border border-gray-200 px-2 py-1.5 text-xs"
                >
                  {RESTART_OPTS.map((o) => (
                    <option key={o.v} value={o.v}>
                      {o.label}
                    </option>
                  ))}
                </select>
              )}
              <span className="text-xs text-gray-400">
                {isAll ? "保存 = 写入统一模板（下发在「配置同步」页）" : "保存 = 仅当前租户"}
              </span>
            </div>
            <button
              disabled={saving || !tenant}
              onClick={save}
              className="rounded-lg bg-blue-600 px-5 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
            >
              {saving ? "保存中…" : isAll ? "保存为统一模板" : "保存"}
            </button>
          </div>
        </div>
      )}
      <p className="text-xs text-gray-400">
        保存会先备份 openclaw.json 为 .pre-edit-*；「仅运行中重启」不会唤醒休眠容器（配置在下次启动时生效）。人设文件在新会话开始时注入。
        工具策略与联网开关已并入「插件 & 技能」页统一管理。
      </p>
    </div>
  );
}
