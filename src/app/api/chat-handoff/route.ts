import { NextResponse } from "next/server";
import { promises as fs } from "node:fs";
import path from "node:path";

/**
 * POC handoff 签发：?tenant=<tid> → 302 到官方 UI + gatewayUrl + #token
 *
 * UI 侧消费逻辑（openclaw ui/src/app/startup-settings.ts）：
 *   - gatewayUrl: query 或 hash 均可，须为完整 ws(s):// URL
 *   - token: 优先 hash（#token=），query 里的 token 会被 UI 警告（进访问日志）
 *   - 消费后 UI 自动清理 URL
 *
 * 正式化时：改为按登录 session 用户查租户（Prisma），token 从租户库读；
 * poc/tenants.json 仅验证期使用。
 */
const POC_REGISTRY = path.join(process.cwd(), "poc", "tenants.json");

export async function GET(request: Request) {
  const url = new URL(request.url);
  const tenant = url.searchParams.get("tenant");
  if (!tenant) {
    return NextResponse.json({ error: "missing ?tenant=<tid>" }, { status: 400 });
  }

  let registry: Record<string, { label: string; gatewayPort: number; token: string }>;
  try {
    registry = JSON.parse(await fs.readFile(POC_REGISTRY, "utf8"));
  } catch (err) {
    return NextResponse.json({ error: "tenant registry unavailable" }, { status: 500 });
  }

  const entry = registry[tenant];
  if (!entry) {
    return NextResponse.json({ error: `unknown tenant: ${tenant}` }, { status: 404 });
  }

  // 浏览器侧 UI origin：必须用请求的 Host 头还原（Next dev 会把 request.url 规范化成 localhost，
  // 生产在 nginx 后面时同样要靠 x-forwarded-* 还原）
  const forwardedHost = request.headers.get("x-forwarded-host");
  const host = forwardedHost ?? request.headers.get("host") ?? "localhost:3001";
  const proto = request.headers.get("x-forwarded-proto") ?? "http";
  const origin = `${proto}://${host}`;
  // 浏览器可达的 Gateway 地址（POC 固定 LAN IP，正式化走 nginx 反代 /gateway/<tid>）
  const gwHost = process.env.GATEWAY_PUBLIC_HOST ?? (forwardedHost ? host.split(":")[0] : "192.168.10.129");
  const gwUrl = `ws://${gwHost}:${entry.gatewayPort}`;

  const target = `${origin}/ui/index.html?gatewayUrl=${encodeURIComponent(gwUrl)}#token=${encodeURIComponent(entry.token)}`;
  return NextResponse.redirect(target, 302);
}
