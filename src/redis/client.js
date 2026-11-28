import Redis from 'ioredis';
import { getEnv } from '../config/env.js';
import { logger } from '../config/logger.js';

export function createRedisClient(redisUrl) {
  const url = redisUrl || getEnv().REDIS_URL;
  const isTls = url.startsWith('rediss://');

  const client = new Redis(url, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    ...(isTls ? { tls: { rejectUnauthorized: false } } : {}),
  });

  client.on('error', (err) => {
    logger.error({ err }, 'Redis client error');
  });

  return client;
}
