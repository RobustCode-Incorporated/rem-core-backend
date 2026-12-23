import { Request, Response, NextFunction } from 'express';

/**
 * Small fixed-window rate limit per client IP, kept in memory.
 * On Render (one long-lived process) the limit is global; on Vercel each function instance
 * has its own memory, so the effective limit is "per IP and per warm instance" — a brake
 * against scripted scraping, not a hard quota (documented in docs/COMPANY-REGISTRY.md).
 */
export function rateLimit(opts: { windowMs: number; max: number | (() => number); message: string }) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  const middleware = (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    if (hits.size > 10_000) for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
    const key = req.ip || req.socket?.remoteAddress || 'unknown';
    let h = hits.get(key);
    if (!h || h.resetAt <= now) {
      h = { count: 0, resetAt: now + opts.windowMs };
      hits.set(key, h);
    }
    h.count++;
    const max = typeof opts.max === 'function' ? opts.max() : opts.max;
    if (h.count > max) {
      res.setHeader('Retry-After', String(Math.ceil((h.resetAt - now) / 1000)));
      res.status(429).json({ error: opts.message });
      return;
    }
    next();
  };
  middleware.reset = () => hits.clear();
  return middleware;
}
