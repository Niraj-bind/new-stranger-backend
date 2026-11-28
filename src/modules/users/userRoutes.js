import { Router } from 'express';
import { z } from 'zod';
import { AppError, asyncHandler } from '../../utils/errors.js';
import { validateBody } from '../../middleware/validate.js';

const deleteAccountSchema = z.object({
  password: z.string().min(1).max(128),
});

export function createUserRouter({ userService, requireAuth }) {
  const router = Router();

  router.get(
    '/me',
    requireAuth,
    asyncHandler(async (req, res) => {
      const profile = await userService.getOwnProfile(req.user.id);
      res.status(200).json({ user: profile });
    })
  );

  // Explicitly forbid editing name, age, sex, or username after registration
  router.patch('/me', requireAuth, (_req, _res, next) => {
    next(
      new AppError(
        403,
        'PROFILE_IMMUTABLE',
        'Username, name, age, and sex cannot be edited after registration'
      )
    );
  });

  router.put('/me', requireAuth, (_req, _res, next) => {
    next(
      new AppError(
        403,
        'PROFILE_IMMUTABLE',
        'Username, name, age, and sex cannot be edited after registration'
      )
    );
  });

  router.delete(
    '/me',
    requireAuth,
    validateBody(deleteAccountSchema),
    asyncHandler(async (req, res) => {
      const result = await userService.deleteAccount({
        userId: req.user.id,
        password: req.validatedBody.password,
      });
      res.status(200).json(result);
    })
  );

  return router;
}
