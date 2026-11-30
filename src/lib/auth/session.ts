import { cookies } from "next/headers";
import { prisma } from "@/lib/prisma";
import { SESSION_COOKIE_NAME, SESSION_MAX_AGE } from "@/lib/auth/constants";

export async function getSessionToken() {
  const cookieStore = await cookies();
  return cookieStore.get(SESSION_COOKIE_NAME)?.value ?? null;
}

export async function createSession(params: {
  userId: number;
  ip?: string | null;
  userAgent?: string | null;
}) {
  const token = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + SESSION_MAX_AGE * 1000);

  await prisma.sysUserSession.deleteMany({ where: { expiresAt: { lt: new Date() } } });

  await prisma.sysUserSession.create({
    data: {
      userId: params.userId,
      token,
      expiresAt,
      ip: params.ip ?? null,
      userAgent: params.userAgent ?? null,
    },
  });

  const cookieStore = await cookies();
  cookieStore.set(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    // 私有化部署默认走内网 HTTP（nginx 统一入口），Secure 属性会导致浏览器在
    // http:// 下静默丢弃 cookie → 登录成功但进不了 /admin。将来若在 nginx 终结
    // TLS，把 .env 里 COOKIE_SECURE=1 即可恢复。
    secure: process.env.COOKIE_SECURE === "1",
    path: "/",
    maxAge: SESSION_MAX_AGE,
    expires: expiresAt,
  });

  return token;
}

export async function clearSession() {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;

  if (token) {
    await invalidateSessionByToken(token);
  }

  cookieStore.delete(SESSION_COOKIE_NAME);
}

export async function invalidateSessionByToken(token: string) {
  await prisma.sysUserSession.deleteMany({ where: { token } });
}

export async function invalidateUserSessions(userId: number) {
  await prisma.sysUserSession.deleteMany({ where: { userId } });
}

export async function listUserSessionTokens(userId: number) {
  const sessions = await prisma.sysUserSession.findMany({
    where: { userId },
    select: { token: true },
  });

  return sessions.map((session) => session.token);
}
