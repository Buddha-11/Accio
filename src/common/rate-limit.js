import crypto from 'node:crypto';
import { redis } from '../config/redis.js';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { AppError } from './errors.js';

/**
 * Atomic Redis sliding-window rate limiter Lua script.
 * KEYS[1] = rate limit sorted-set key
 * ARGV[1] = current timestamp (ms)
 * ARGV[2] = window duration (ms)
 * ARGV[3] = max allowed requests in window
 * ARGV[4] = unique request member id
 *
 * Returns: { allowed (0|1), remaining, resetUnixSeconds }
 */
const SLIDING_WINDOW_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]

local windowStart = now - windowMs
redis.call('ZREMRANGEBYSCORE', key, '-inf', windowStart)

local count = redis.call('ZCARD', key)
if count >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local resetMs = now + windowMs
  if oldest[2] then
    resetMs = tonumber(oldest[2]) + windowMs
  end
  return { 0, 0, math.ceil(resetMs / 1000) }
end

redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, windowMs)

local remaining = limit - count - 1
local resetSec = math.ceil((now + windowMs) / 1000)
return { 1, remaining, resetSec }
`;

/**
 * Creates a Redis-backed sliding-window rate limiter middleware.
 * Keys by authenticated user/rider ID first (falling back to IP only when unauthenticated)
 * so load tests from a single IP simulating many actors are never falsely throttled.
 */
export function createRateLimiter({
  bucket,
  max,
  windowSeconds = () => env.RATE_LIMIT_WINDOW_SECONDS,
  keyFn,
}) {
  return async (req, res, next) => {
    try {
      const limit = typeof max === 'function' ? max(req) : max;
      const winSec = typeof windowSeconds === 'function' ? windowSeconds(req) : windowSeconds;
      const actorKey = keyFn
        ? keyFn(req)
        : req.user?.id || req.ip || 'anonymous';

      const redisKey = `rl:${bucket}:${actorKey}`;
      const nowMs = Date.now();
      const member = `${nowMs}:${crypto.randomBytes(4).toString('hex')}`;

      const [allowed, remaining, resetSec] = await redis.eval(
        SLIDING_WINDOW_LUA,
        1,
        redisKey,
        nowMs,
        winSec * 1000,
        limit,
        member
      );

      res.setHeader('X-RateLimit-Limit', String(limit));
      res.setHeader('X-RateLimit-Remaining', String(Math.max(0, Number(remaining))));
      res.setHeader('X-RateLimit-Reset', String(resetSec));

      if (Number(allowed) === 0) {
        const retryAfter = Math.max(1, Number(resetSec) - Math.floor(nowMs / 1000));
        res.setHeader('Retry-After', String(retryAfter));
        return next(
          new AppError(429, 'RATE_LIMITED', 'Rate limit exceeded. Please retry later.', {
            bucket,
            limit,
            retry_after_seconds: retryAfter,
          })
        );
      }

      return next();
    } catch (err) {
      // Fail-open on transient Redis error so rate limiting never breaks core API availability
      logger.warn({ err, bucket }, 'Rate limiter Redis check failed; failing open');
      return next();
    }
  };
}

export const ordersCreateRateLimiter = createRateLimiter({
  bucket: 'orders:create',
  max: () => env.RATE_LIMIT_WRITE_MAX,
});

export const orderStatusRateLimiter = createRateLimiter({
  bucket: 'orders:status',
  max: () => env.RATE_LIMIT_WRITE_MAX,
});

export const offerAcceptRateLimiter = createRateLimiter({
  bucket: 'offers:accept',
  max: () => env.RATE_LIMIT_WRITE_MAX,
});

export const writeRateLimiter = ordersCreateRateLimiter;

export const pingRateLimiter = createRateLimiter({
  bucket: 'riders:ping',
  max: () => env.RATE_LIMIT_PING_MAX,
});

export const supportRateLimiter = createRateLimiter({
  bucket: 'support:ask',
  max: () => env.RATE_LIMIT_SUPPORT_MAX,
});

export const authRateLimiter = createRateLimiter({
  bucket: 'auth',
  max: () => env.RATE_LIMIT_AUTH_MAX,
});
