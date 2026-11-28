import rateLimit from 'express-rate-limit';
import { RedisStore } from 'rate-limit-redis';

function createStore(redis, prefix) {
  if (!redis || typeof redis.call !== 'function') {
    return undefined; // MemoryStore fallback in unit tests
  }
  return new RedisStore({
    prefix,
    sendCommand: (...args) => redis.call(...args),
  });
}

export function createRateLimiters(redis) {
  const isTest = process.env.NODE_ENV === 'test';
  const noop = (_req, _res, next) => next();
  if (isTest) {
    return {
      authLimiter: noop,
      uploadLimiter: noop,
      messageLimiter: noop,
    };
  }

  return {
    authLimiter: rateLimit({
      windowMs: 15 * 60 * 1000,
      max: 25,
      standardHeaders: true,
      legacyHeaders: false,
      store: createStore(redis, 'rl:auth:'),
      message: {
        error: { code: 'RATE_LIMITED', message: 'Too many authentication attempts' },
      },
    }),
    uploadLimiter: rateLimit({
      windowMs: 60 * 1000,
      max: 20,
      standardHeaders: true,
      legacyHeaders: false,
      keyGenerator: (req) => req.user?.id || req.ip,
      store: createStore(redis, 'rl:upload:'),
      message: {
        error: { code: 'RATE_LIMITED', message: 'Too many photo uploads, slow down' },
      },
    }),
    messageLimiter: rateLimit({
      windowMs: 60 * 1000,
      max: 120,
      standardHeaders: true,
      legacyHeaders: false,
      keyGenerator: (req) => req.user?.id || req.ip,
      store: createStore(redis, 'rl:msg:'),
      message: {
        error: { code: 'RATE_LIMITED', message: 'Message rate limit exceeded' },
      },
    }),
  };
}
