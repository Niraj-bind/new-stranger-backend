import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import { AppError } from './utils/errors.js';
import { logger } from './config/logger.js';
import { createAuthMiddleware } from './middleware/authMiddleware.js';
import { createAuthService } from './modules/auth/authService.js';
import { createAuthRouter } from './modules/auth/authRoutes.js';
import { createUserService } from './modules/users/userService.js';
import { createUserRouter } from './modules/users/userRoutes.js';

export function createApp({
  db,
  redis = null,
  corsOrigin = '*',
  matchingService = null,
  mediaService = null,
  extraRouters = [],
  rateLimiters = {},
}) {
  const app = express();

  app.set('trust proxy', 1);
  app.use(helmet());
  app.use(
    cors({
      origin: corsOrigin === '*' ? true : corsOrigin.split(',').map((s) => s.trim()),
      credentials: true,
    })
  );
  app.use(express.json({ limit: '1mb' }));

  app.get('/health', async (_req, res) => {
    try {
      await db.query('SELECT 1');
      if (redis && typeof redis.ping === 'function') {
        await redis.ping();
      }
      res.status(200).json({
        status: 'ok',
        service: 'new-stranger-backend',
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      logger.error({ err }, 'Health check failed');
      res.status(503).json({ status: 'degraded' });
    }
  });

  const requireAuth = createAuthMiddleware(db);
  const authService = createAuthService(db);
  const userService = createUserService({ db, matchingService, mediaService });

  app.use(
    '/api/v1/auth',
    createAuthRouter({ authService, authLimiter: rateLimiters.authLimiter })
  );
  app.use('/api/v1/users', createUserRouter({ userService, requireAuth }));

  for (const { path, router } of extraRouters) {
    app.use(path, router);
  }

  app.use((_req, _res, next) => {
    next(new AppError(404, 'NOT_FOUND', 'Route not found'));
  });

  app.use((err, _req, res, _next) => {
    if (err instanceof AppError) {
      return res.status(err.statusCode).json({
        error: {
          code: err.code,
          message: err.message,
          ...(err.details ? { details: err.details } : {}),
        },
      });
    }

    logger.error({ err }, 'Unhandled application error');
    return res.status(500).json({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'An unexpected error occurred',
      },
    });
  });

  return { app, requireAuth };
}
