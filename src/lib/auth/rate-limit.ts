// 登录限流（私有化部署、单实例）
//
// 按 ip|username 计数：10 分钟内失败 5 次 → 锁定 15 分钟。
// 内存实现：进程重启后计数清零（可接受，与验证码同样按单进程口径）。
// 背景：滑动验证码答案内嵌在返回的 SVG 里（POC 阶段可脚本化破解），
// 登录端点必须有限流兜底，否则可被暴力枚举。

type FailTimes = number[];

const WINDOW_MS = 10 * 60 * 1000;
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;

const fails = new Map<string, FailTimes>();
const locks = new Map<string, number>(); // key -> lockUntil

function freshFails(key: string): FailTimes {
  const now = Date.now();
  const list = (fails.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
  if (list.length) fails.set(key, list);
  else fails.delete(key);
  return list;
}

export function checkLoginLimit(
  key: string,
): { ok: true } | { ok: false; retryAfterSec: number } {
  const lockUntil = locks.get(key);
  if (lockUntil) {
    if (Date.now() < lockUntil) {
      return { ok: false, retryAfterSec: Math.ceil((lockUntil - Date.now()) / 1000) };
    }
    locks.delete(key);
  }
  if (freshFails(key).length >= MAX_FAILS) {
    locks.set(key, Date.now() + LOCK_MS);
    fails.delete(key);
    return { ok: false, retryAfterSec: Math.ceil(LOCK_MS / 1000) };
  }
  return { ok: true };
}

export function recordLoginFail(key: string) {
  const list = freshFails(key);
  list.push(Date.now());
  fails.set(key, list);
}

export function clearLoginFails(key: string) {
  fails.delete(key);
  locks.delete(key);
}

// 定期清理，避免 Map 无限增长
const cleanup = setInterval(() => {
  const now = Date.now();
  for (const [key, until] of locks) {
    if (now >= until) locks.delete(key);
  }
  for (const key of [...fails.keys()]) {
    freshFails(key);
  }
}, 60 * 1000);
cleanup.unref?.();
