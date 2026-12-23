import type { Request, RequestHandler, Response } from 'express';
import type { Config } from './config.js';
import { tooManyRequests } from './errors.js';

interface Bucket {
  count: number;
  resetAt: number;
}

export interface RateResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetSeconds: number;
}

/** Fixed-window limiter held in process memory. Good enough for one deployable. */
export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private lastSweepAt = 0;

  check(key: string, limit: number, windowMs: number, now = Date.now()): RateResult {
    this.maybeSweep(now);
    let bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      this.buckets.set(key, bucket);
    }
    const resetSeconds = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    if (bucket.count >= limit) {
      return { allowed: false, limit, remaining: 0, resetSeconds };
    }
    bucket.count += 1;
    return { allowed: true, limit, remaining: Math.max(0, limit - bucket.count), resetSeconds };
  }

  private maybeSweep(now: number): void {
    if (now - this.lastSweepAt < 60_000) return;
    this.lastSweepAt = now;
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(key);
    }
  }

  clear(): void {
    this.buckets.clear();
  }
}

export interface RateLimitOptions {
  name: string;
  limit: number;
  windowMs: number;
  key?: (req: Request) => string;
  skip?: (req: Request) => boolean;
}

function defaultKey(req: Request): string {
  return `ip:${req.ip ?? 'unknown'}`;
}

export function actorKey(req: Request): string {
  return req.auth ? `actor:${req.auth.actorId}` : `ip:${req.ip ?? 'unknown'}`;
}

export function rateLimit(limiter: RateLimiter, config: Config, options: RateLimitOptions): RequestHandler {
  return (req: Request, res: Response, next) => {
    if (!config.rateLimitEnabled) return next();
    if (options.skip?.(req)) return next();
    const key = `${options.name}:${(options.key ?? defaultKey)(req)}`;
    const result = limiter.check(key, options.limit, options.windowMs);
    res.setHeader('RateLimit-Limit', String(result.limit));
    res.setHeader('RateLimit-Remaining', String(result.remaining));
    res.setHeader('RateLimit-Reset', String(result.resetSeconds));
    if (!result.allowed) {
      res.setHeader('Retry-After', String(result.resetSeconds));
      return next(
        tooManyRequests('Rate limit exceeded. Retry after the window resets.', result.resetSeconds, {
          bucket: options.name,
          limit: result.limit,
          window_seconds: Math.round(options.windowMs / 1000),
        }),
      );
    }
    return next();
  };
}
