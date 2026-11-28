import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../utils/errors.js';
import { validateBody } from '../../middleware/validate.js';

const presignSchema = z.object({
  scope: z.enum(['stranger_temp', 'friend_perm']),
  pairId: z.string().uuid().optional(),
  friendshipId: z.string().uuid().optional(),
  mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
  sizeBytes: z.coerce.number().int().min(1).max(5242880),
});

const confirmSchema = z.object({
  mediaId: z.string().uuid(),
});

export function createMediaRouter({ mediaService, requireAuth, uploadLimiter }) {
  const router = Router();
  const limit = uploadLimiter || ((_req, _res, next) => next());

  router.post(
    '/presign-upload',
    requireAuth,
    limit,
    validateBody(presignSchema),
    asyncHandler(async (req, res) => {
      const result = await mediaService.requestUpload({
        userId: req.user.id,
        ...req.validatedBody,
      });
      res.status(201).json(result);
    })
  );

  router.post(
    '/confirm',
    requireAuth,
    validateBody(confirmSchema),
    asyncHandler(async (req, res) => {
      const result = await mediaService.confirmUpload({
        userId: req.user.id,
        mediaId: req.validatedBody.mediaId,
      });
      res.status(200).json(result);
    })
  );

  router.get(
    '/:mediaId/view-url',
    requireAuth,
    asyncHandler(async (req, res) => {
      const result = await mediaService.getAuthorizedViewUrl({
        userId: req.user.id,
        mediaId: req.params.mediaId,
      });
      res.status(200).json(result);
    })
  );

  return router;
}
