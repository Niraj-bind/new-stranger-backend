import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../utils/errors.js';
import { validateBody } from '../../middleware/validate.js';

const registerSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, 'Name must be at least 2 characters')
    .max(60, 'Name must be at most 60 characters')
    .regex(/^[a-zA-Z0-9\s.'-]+$/, 'Name contains unsupported characters'),
  age: z.coerce.number().int().min(13).max(120),
  sex: z.enum(['male', 'female']),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .max(128, 'Password must be at most 128 characters'),
});

const loginSchema = z.object({
  username: z.string().trim().min(3).max(32),
  password: z.string().min(1).max(128),
});

const recoverSchema = z.object({
  username: z.string().trim().min(3).max(32),
  recoveryKey: z.string().trim().min(12).max(64),
  newPassword: z.string().min(8).max(128),
});

const refreshSchema = z.object({
  refreshToken: z.string().min(10),
});

export function createAuthRouter({ authService, authLimiter }) {
  const router = Router();
  const limit = authLimiter || ((_req, _res, next) => next());

  router.post(
    '/register',
    limit,
    validateBody(registerSchema),
    asyncHandler(async (req, res) => {
      const result = await authService.register(req.validatedBody);
      res.status(201).json(result);
    })
  );

  router.post(
    '/login',
    limit,
    validateBody(loginSchema),
    asyncHandler(async (req, res) => {
      const result = await authService.login(req.validatedBody);
      res.status(200).json(result);
    })
  );

  router.post(
    '/recover',
    limit,
    validateBody(recoverSchema),
    asyncHandler(async (req, res) => {
      const result = await authService.recover(req.validatedBody);
      res.status(200).json(result);
    })
  );

  router.post(
    '/refresh',
    validateBody(refreshSchema),
    asyncHandler(async (req, res) => {
      const result = await authService.refresh(req.validatedBody);
      res.status(200).json(result);
    })
  );

  router.post(
    '/logout',
    asyncHandler(async (req, res) => {
      const result = await authService.logout({
        refreshToken: req.body?.refreshToken,
      });
      res.status(200).json(result);
    })
  );

  return router;
}
