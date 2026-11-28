import http from 'node:http';
import { getEnv } from './config/env.js';
import { logger } from './config/logger.js';
import { getPool } from './db/pool.js';
import { runMigrations } from './db/migrate.js';
import { createRedisClient } from './redis/client.js';
import { createStorageAdapter } from './modules/media/storageAdapter.js';
import { createMediaService } from './modules/media/mediaService.js';
import { createMediaRouter } from './modules/media/mediaRoutes.js';
import { createMatchingService } from './modules/matching/matchingService.js';
import { createEphemeralChatService } from './modules/chat/ephemeralChatService.js';
import { createFriendsService } from './modules/friends/friendsService.js';
import { createFriendsRouter } from './modules/friends/friendsRoutes.js';
import { createSafetyService } from './modules/safety/safetyService.js';
import { createSafetyRouter } from './modules/safety/safetyRoutes.js';
import { createStatsService } from './modules/stats/statsService.js';
import { createStatsRouter } from './modules/stats/statsRoutes.js';
import { createRateLimiters } from './middleware/rateLimiters.js';
import { createAuthMiddleware } from './middleware/authMiddleware.js';
import { startMediaCleanupJob } from './jobs/mediaCleanupJob.js';
import { createApp } from './app.js';
import { createSocketServer } from './socket/index.js';

async function bootstrap() {
  const env = getEnv();
  const db = getPool();
  await runMigrations(db);

  const redis = createRedisClient(env.REDIS_URL);
  const pubClient = redis.duplicate();
  const subClient = redis.duplicate();
  await Promise.all([redis.ping(), pubClient.ping(), subClient.ping()]);

  const storage = createStorageAdapter();
  const mediaService = createMediaService({ db, redis, storage });
  const matchingService = createMatchingService({ db, redis, mediaService });
  const ephemeralChatService = createEphemeralChatService({ redis, mediaService });
  const friendsService = createFriendsService({ db, redis, mediaService });
  const safetyService = createSafetyService({ db, redis, matchingService });
  const statsService = createStatsService(redis);
  const rateLimiters = createRateLimiters(redis);
  const requireAuth = createAuthMiddleware(db);

  // Create HTTP server & Socket.IO first so safetyRouter can emit pair:ended
  let ioRef = null;
  const { app } = createApp({
    db,
    redis,
    corsOrigin: env.CORS_ORIGIN,
    matchingService,
    mediaService,
    rateLimiters,
    extraRouters: [
      {
        path: '/api/v1/media',
        router: createMediaRouter({
          mediaService,
          requireAuth,
          uploadLimiter: rateLimiters.uploadLimiter,
        }),
      },
      {
        path: '/api/v1/friends',
        router: createFriendsRouter({
          friendsService,
          requireAuth,
          messageLimiter: rateLimiters.messageLimiter,
        }),
      },
      {
        path: '/api/v1/safety',
        router: createSafetyRouter({
          safetyService,
          requireAuth,
          get io() {
            return ioRef;
          },
        }),
      },
      {
        path: '/api/v1/stats',
        router: createStatsRouter({ statsService, requireAuth }),
      },
    ],
  });

  const httpServer = http.createServer(app);
  const { io } = createSocketServer({
    httpServer,
    db,
    redis,
    pubClient,
    subClient,
    corsOrigin: env.CORS_ORIGIN,
    matchingService,
    ephemeralChatService,
    friendsService,
    statsService,
  });
  ioRef = io;

  const stopCleanupJob = startMediaCleanupJob(mediaService);

  httpServer.listen(env.PORT, '0.0.0.0', () => {
    logger.info({ port: env.PORT, env: env.NODE_ENV }, 'NEW STRANGER server listening');
  });

  const shutdown = async (signal) => {
    logger.info({ signal }, 'Shutting down server gracefully');
    stopCleanupJob();
    io.close();
    httpServer.close(async () => {
      await Promise.allSettled([
        redis.quit(),
        pubClient.quit(),
        subClient.quit(),
        db.end(),
      ]);
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

bootstrap().catch((err) => {
  logger.error({ err }, 'Fatal startup failure');
  process.exit(1);
});
