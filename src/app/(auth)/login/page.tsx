import { prisma } from "@/lib/prisma";
import { LoginForm } from "@/components/auth/LoginForm";

// 注意：这里刻意不调用 requireGuest()。
// 已登录用户访问 /login 时若被强制重定向（普通用户 → /api/chat-handoff），一旦 handoff
// 或 /ui 链路异常（例如从管理端 3001 进入），就会把用户弹到 404；又因会话 cookie 持久，
// 刷新 / 重开浏览器都回不来，也无法切换账号。登录页必须始终可直接访问，登录其它账号时
// 由 LoginForm 覆盖会话即可。
export default async function LoginPage() {
  const userCount = await prisma.sysUser.count();

  return (
    <div className="flex min-h-screen items-center justify-center bg-gradient-to-br from-slate-100 via-white to-blue-100 px-4 py-12">
      <LoginForm canBootstrap={userCount === 0} />
    </div>
  );
}
