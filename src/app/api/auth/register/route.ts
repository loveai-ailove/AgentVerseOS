import { NextResponse } from "next/server";
import { Status } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { handleApiError } from "@/lib/api";
import { hashPassword } from "@/lib/auth/password";
import { createSession } from "@/lib/auth/session";
import { getRequestMeta } from "@/lib/auth/api-auth";
import { logLogin } from "@/lib/logger";
import { LoginStatus } from "@/generated/prisma/client";
import { verifySlideCaptcha } from "@/lib/captcha";
import { checkLoginLimit, recordLoginFail, clearLoginFails } from "@/lib/auth/rate-limit";

/**
 * 自助注册（私有化内部部署）
 *
 * 产品逻辑：没有"分配实例"环节——注册成功即自动登录，
 * 前端随后走 /api/chat-handoff?tenant=<username>，provisioner 自动开通容器。
 * 用 ALLOW_SELF_REGISTER=0 可关闭（默认开）。
 */
const USERNAME_RE = /^[a-zA-Z0-9_-]{3,32}$/;

export async function POST(request: Request) {
  const { ip, userAgent } = getRequestMeta(request);

  if (process.env.ALLOW_SELF_REGISTER === "0") {
    return NextResponse.json({ error: "当前系统已关闭自助注册" }, { status: 403 });
  }

  try {
    const body = await request.json();
    const username = String(body?.username ?? "").trim();
    const password = String(body?.password ?? "");
    const captchaId = String(body?.captchaId ?? "");
    const captchaOffsetX = Number(body?.captchaOffsetX);

    if (!USERNAME_RE.test(username)) {
      return NextResponse.json(
        { error: "用户名需为 3-32 位字母/数字/下划线/中划线" },
        { status: 400 },
      );
    }
    if (password.length < 8) {
      return NextResponse.json({ error: "密码长度至少 8 位" }, { status: 400 });
    }

    if (password.length < 8) {
      return NextResponse.json({ error: "密码长度至少 8 位" }, { status: 400 });
    }

    // 限流兜底（与登录端点同口径）
    const rateKey = `${ip || "no-ip"}|reg:${username.toLowerCase()}`;
    const limit = checkLoginLimit(rateKey);
    if (!limit.ok) {
      return NextResponse.json(
        { error: `操作过于频繁，请 ${limit.retryAfterSec} 秒后重试`, captchaError: true },
        { status: 429 },
      );
    }

    const captchaResult = verifySlideCaptcha(captchaId, captchaOffsetX);
    if (!captchaResult.success) {
      recordLoginFail(rateKey);
      return NextResponse.json(
        { error: captchaResult.reason ?? "验证码错误", captchaError: true },
        { status: 400 },
      );
    }

    const exists = await prisma.sysUser.findUnique({ where: { username } });
    if (exists) {
      recordLoginFail(rateKey);
      return NextResponse.json({ error: "用户名已被占用" }, { status: 409 });
    }

    let user;
    try {
      user = await prisma.sysUser.create({
        data: {
          username,
          nickname: username,
          passwordHash: await hashPassword(password),
          status: Status.ACTIVE,
          isAdmin: false,
        },
      });
    } catch (e) {
      // 并发注册同名的竞态：唯一约束拦截
      if ((e as { code?: string })?.code === "P2002") {
        recordLoginFail(rateKey);
        return NextResponse.json({ error: "用户名已被占用" }, { status: 409 });
      }
      throw e;
    }

    clearLoginFails(rateKey);

    const sessionToken = await createSession({ userId: user.id, ip, userAgent });

    await logLogin({
      userId: user.id,
      sessionToken,
      username,
      ip: ip || undefined,
      userAgent: userAgent || undefined,
      status: LoginStatus.SUCCESS,
      msg: "注册成功",
    });

    return NextResponse.json({
      message: "注册成功",
      user: { username: user.username, isAdmin: false },
    });
  } catch (error) {
    return handleApiError(error, "注册失败");
  }
}
