import { NextResponse } from "next/server";
import { clearSession } from "@/lib/auth/session";

/**
 * 退出登录入口（GET，浏览器直接访问）。
 *
 * 背景：官方聊天 UI 内没有 Portal 层的登出按钮（二开前），员工切换账号只能
 * 等 12h 会话过期。本页清除 Portal 会话 cookie + 服务端会话，再引导回登录页。
 * 访问地址：http://<入口>/logout
 */
export async function GET() {
  await clearSession();

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>已退出登录</title>
<style>
body{font-family:system-ui,-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f1f5f9;color:#334155}
.card{text-align:center;background:#fff;border-radius:12px;padding:40px 48px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
h1{font-size:18px;margin:0 0 8px}
p{font-size:14px;color:#64748b;margin:0 0 20px}
a{display:inline-block;background:#2563eb;color:#fff;text-decoration:none;font-size:14px;padding:8px 20px;border-radius:8px}
</style>
</head>
<body>
<div class="card">
  <h1>已退出登录</h1>
  <p>您可以使用其他账号登录</p>
  <a href="/login">返回登录</a>
</div>
</body>
</html>`;

  return new NextResponse(html, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}
