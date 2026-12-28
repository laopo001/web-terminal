import { createHash, timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';

export function validToken(candidate: unknown, token: string): boolean {
  if (typeof candidate !== 'string' || candidate.length > 1024) return false;
  const hash = (v: string) => createHash('sha256').update(v).digest();
  return timingSafeEqual(hash(candidate), hash(token));
}
/** 按来源地址限制失败次数，HTTP 与 WebSocket 共用，避免从另一入口绕过。 */
export class AuthLimiter {
  private failures = new Map<string, { count: number; until: number }>();
  blocked(key: string) {
    const now = Date.now();
    for (const [ip, failure] of this.failures) if (failure.until < now) this.failures.delete(ip);
    return (this.failures.get(key)?.count ?? 0) >= 30;
  }
  fail(key: string) {
    const failure = this.failures.get(key);
    this.failures.set(key, { count: (failure?.count ?? 0) + 1, until: failure?.until ?? Date.now() + 60_000 });
  }
  succeed(key: string) { this.failures.delete(key); }
}
export function authenticate(token: string, limiter = new AuthLimiter()): RequestHandler {
  return (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    const key = req.socket.remoteAddress || 'unknown';
    if (limiter.blocked(key)) { res.status(429).json({ error: '尝试过于频繁，请稍后再试' }); return; }
    if (!validToken(req.headers.authorization?.match(/^Bearer (.+)$/)?.[1], token)) {
      limiter.fail(key);
      res.status(401).json({ error: 'token 无效，请重新输入' }); return;
    }
    limiter.succeed(key);
    next();
  };
}
