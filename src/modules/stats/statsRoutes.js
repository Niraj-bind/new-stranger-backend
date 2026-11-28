import { Router } from 'express';
import { asyncHandler } from '../../utils/errors.js';

export function createStatsRouter({ statsService, requireAuth }) {
  const router = Router();

  router.get(
    '/',
    requireAuth,
    asyncHandler(async (_req, res) => {
      const stats = await statsService.getLiveStats();
      res.status(200).json(stats);
    })
  );

  return router;
}
