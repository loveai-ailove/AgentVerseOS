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
  if (cfgHost && cfgHost !== "127.0.0.1" && cfgHost !== "localhost") {
    return `http://${cfgHost}:${cfgPort}`;
  }
  const forwardedHost = request.headers.get("x-forwarded-host");
  const host = forwardedHost ?? request.headers.get("host") ?? `localhost:${cfgPort}`;
  const proto = request.headers.get("x-forwarded-proto") ?? "http";
  return `${proto}://${host}`;
}
