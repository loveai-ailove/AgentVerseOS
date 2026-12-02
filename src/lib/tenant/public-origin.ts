/**
 * 解析「用户统一入口」的对外 origin。
 *
 * 背景：聊天链路是 login → /api/chat-handoff → /ui-bootstrap → /ui/ → /oc/<tid>/，
 * 其中 /ui 的 SPA 回退（注入 <base href="/ui/">）与 /oc/<tid>/ 的 ticket 校验反代
 * 只存在于 nginx 统一入口（默认 8890），管理端 Next（默认 3001）上并没有这些处理。
 *
 * 因此跳转目标必须指向「用户入口」，而不是发起请求时所在的端口：否则用户在管理端
 * 3001 登录普通账号，会被拼成 http://host:3001/ui → Next 404（且 404 页无登出入口）。
 *
 * 优先取 TENANT_PUBLIC_HOST:TENANT_ENTRY_PORT（与 gateway allowedOrigins、头像 URL 同源）；
 * 未配置（空 / 127.0.0.1 / localhost）时回退到请求的 X-Forwarded-Host / Host，
 * 兼容本地开发与单端口部署。
 */
export function userEntryOrigin(request: Request): string {
  const cfgHost = (process.env.TENANT_PUBLIC_HOST ?? "").trim();
  const cfgPort = (process.env.TENANT_ENTRY_PORT ?? "8890").trim() || "8890";
  const proto = request.headers.get("x-forwarded-proto") ?? "http";

  // 1) 配置了对外 host（非回环）→ 直接用配置的用户入口
  if (cfgHost && cfgHost !== "127.0.0.1" && cfgHost !== "localhost") {
    return `${proto}://${cfgHost}:${cfgPort}`;
  }

  // 2) 未配置：只取请求 host 的 hostname，端口强制归一到用户入口端口。
  //    关键：管理端(3001)与用户入口(8890)通常同 host 不同 port；若从 3001 发起时沿用
  //    请求端口，会拼出 3001/ui → Next 404。这里保留 hostname、换成 cfgPort 即可。
  const forwardedHost = request.headers.get("x-forwarded-host");
  const rawHost = forwardedHost ?? request.headers.get("host") ?? "";
  let hostname = "";
  if (rawHost) {
    try {
      hostname = new URL(`${proto}://${rawHost}`).hostname;
    } catch {
      hostname = rawHost.split(":")[0];
    }
  }
  if (!hostname) return `${proto}://localhost:${cfgPort}`;
  return `${proto}://${hostname}:${cfgPort}`;
}

/**
 * 与 userEntryOrigin 同源规则，但不依赖 Request：供服务端写配置的场景使用
 * （典型：智能体头像 URL —— gateway 只接受 workspace 内相对路径 / http(s) URL /
 * data URI，写 "/ui/xxx.svg" 会被整份拒绝）。TENANT_PUBLIC_HOST 允许带 http(s):// 前缀。
 */
export function entryOriginFromEnv(): string {
  const cfgHost = (process.env.TENANT_PUBLIC_HOST ?? "").trim();
  const cfgPort = (process.env.TENANT_ENTRY_PORT ?? "8890").trim() || "8890";
  if (/^https?:\/\//i.test(cfgHost)) return cfgHost.replace(/\/+$/, "");
  const host =
    cfgHost && cfgHost !== "127.0.0.1" && cfgHost !== "localhost" ? cfgHost : "127.0.0.1";
  return `http://${host}:${cfgPort}`;
}
