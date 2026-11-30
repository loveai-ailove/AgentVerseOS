import { NextResponse } from "next/server";
import { Status, LoginStatus } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { handleApiError } from "@/lib/api";
import { loginSchema } from "@/lib/validators/auth";
import { verifyPassword } from "@/lib/auth/password";
import { createSession } from "@/lib/auth/session";
import { getRequestMeta } from "@/lib/auth/api-auth";
import { logLogin } from "@/lib/logger";
import { verifySlideCaptcha } from "@/lib/captcha";
import { checkLoginLimit, recordLoginFail, clearLoginFails } from "@/lib/auth/rate-limit";

// 随机字符串的 bcrypt 哈希：用户名不存在时也执行同成本比对，
// 消除「用户不存在秒回 / 存在则走 bcrypt」的时序差（防用户枚举）
const DUMMY_HASH = "$2b$10$BbGW1E8S27TVt3DJ64v3SucfB6kmdQ434psPPbg6QkpuYxg89UW2S";

export async function POST(request: Request) {
  const { ip, userAgent } = getRequestMeta(request);
  let username = "";

  try {
    const body = loginSchema.parse(await request.json());
    username = body.username;
    const rateKey = `${ip || "no-ip"}|${username.toLowerCase()}`;

    // 限流兜底（验证码 POC 阶段可脚本化破解，不能只靠验证码挡暴力）
    const limit = checkLoginLimit(rateKey);
    if (!limit.ok) {
      return NextResponse.json(
        { error: `登录失败次数过多，请 ${limit.retryAfterSec} 秒后重试`, captchaError: true },
        { status: 429 }
      );
    }

    // 验证滑动验证码（必填，始终执行）
    const captchaResult = verifySlideCaptcha(body.captchaId, body.captchaOffsetX);
    if (!captchaResult.success) {
      recordLoginFail(rateKey);
      await logLogin({ username, ip: ip || undefined, userAgent: userAgent || undefined, status: LoginStatus.FAIL, msg: captchaResult.reason ?? "验证码错误" });
      return NextResponse.json(
        { error: captchaResult.reason ?? "验证码错误", captchaError: true },
        { status: 400 }
      );
    }

    const user = await prisma.sysUser.findUnique({ where: { username: body.username } });
    const matched = await verifyPassword(body.password, user ? user.passwordHash : DUMMY_HASH);

    if (!user) {
      recordLoginFail(rateKey);
      await logLogin({ username, ip: ip || undefined, userAgent: userAgent || undefined, status: LoginStatus.FAIL, msg: "用户名或密码错误" });
      return NextResponse.json({ error: "用户名或密码错误" }, { status: 401 });
    }

    if (user.status === Status.DISABLED) {
      recordLoginFail(rateKey);
      await logLogin({ userId: user.id, username, ip: ip || undefined, userAgent: userAgent || undefined, status: LoginStatus.FAIL, msg: "账号已被禁用" });
      return NextResponse.json({ error: "账号已被禁用" }, { status: 403 });
    }

    if (!matched) {
      recordLoginFail(rateKey);
      await logLogin({ userId: user.id, username, ip: ip || undefined, userAgent: userAgent || undefined, status: LoginStatus.FAIL, msg: "用户名或密码错误" });
      return NextResponse.json({ error: "用户名或密码错误" }, { status: 401 });
    }

    clearLoginFails(rateKey);

    await prisma.sysUser.update({
      where: { id: user.id },
      data: {
        lastLoginAt: new Date(),
        lastLoginIp: ip,
      },
    });

    const sessionToken = await createSession({ userId: user.id, ip, userAgent });

    await logLogin({
      userId: user.id,
      sessionToken,
      username,
      ip: ip || undefined,
      userAgent: userAgent || undefined,
      status: LoginStatus.SUCCESS,
      msg: "登录成功",
    });

    return NextResponse.json({
      message: "登录成功",
      // 角色分流：前端据此决定跳转目标（管理员→/admin，普通用户→聊天 handoff）
      user: { username: user.username, isAdmin: !!user.isAdmin },
    });
  } catch (error) {
    if (!username) {
      await logLogin({ username: "unknown", ip: ip || undefined, userAgent: userAgent || undefined, status: LoginStatus.FAIL, msg: error instanceof Error ? error.message : "登录失败" });
    }
    return handleApiError(error, "登录失败");
  }
}
