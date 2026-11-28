import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../utils/errors.js';
import { validateBody } from '../../middleware/validate.js';

const blockSchema = z.object({
  targetUserId: z.string().uuid().optional(),
  pairId: z.string().uuid().optional(),
});

const reportSchema = z.object({
  targetUserId: z.string().uuid().optional(),
  pairId: z.string().uuid().optional(),
  friendshipId: z.string().uuid().optional(),
  reason: z.enum([
    'harassment',
    'underage_suspected',
    'explicit_abuse',
    'spam',
    'scam',
    'other',
  ]),
  details: z.string().trim().max(500).optional(),
});

export function createSafetyRouter({ safetyService, requireAuth, io = null }) {
  const router = Router();

  router.post(
    '/block',
    requireAuth,
    validateBody(blockSchema),
    asyncHandler(async (req, res) => {
      const result = await safetyService.blockUser({
        blockerId: req.user.id,
        ...req.validatedBody,
      });

      if (result.endedPair?.ended && io) {
        io.to(`pair:${result.endedPair.pairId}`).emit('pair:ended', {
          pairId: result.endedPair.pairId,
          reason: 'ended',
          autoRequeued: false,
        });
        io.in(`pair:${result.endedPair.pairId}`).socketsLeave(
          `pair:${result.endedPair.pairId}`
        );
      }

      res.status(200).json({ blocked: true });
    })
  );

  router.delete(
    '/block/:blockedId',
    requireAuth,
    asyncHandler(async (req, res) => {
      const result = await safetyService.unblockUser({
        blockerId: req.user.id,
        blockedId: req.params.blockedId,
      });
      res.status(200).json(result);
    })
  );

  router.post(
    '/report',
    requireAuth,
    validateBody(reportSchema),
    asyncHandler(async (req, res) => {
      const result = await safetyService.reportUser({
        reporterId: req.user.id,
        ...req.validatedBody,
      });
      res.status(201).json(result);
    })
  );

  return router;
}
