import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../utils/errors.js';
import { validateBody } from '../../middleware/validate.js';

const sendMessageSchema = z.object({
  type: z.enum(['text', 'image']),
  text: z.string().max(2000).optional(),
  mediaId: z.string().uuid().optional(),
});

export function createFriendsRouter({ friendsService, requireAuth, messageLimiter }) {
  const router = Router();
  const msgLimit = messageLimiter || ((_req, _res, next) => next());

  // List accepted friends (NO public user directory or user search exists)
  router.get(
    '/',
    requireAuth,
    asyncHandler(async (req, res) => {
      const friends = await friendsService.listFriends(req.user.id);
      res.status(200).json({ friends });
    })
  );

  router.get(
    '/:friendshipId/messages',
    requireAuth,
    asyncHandler(async (req, res) => {
      const messages = await friendsService.getPersistentMessages({
        userId: req.user.id,
        friendshipId: req.params.friendshipId,
        limit: req.query.limit,
        before: req.query.before,
      });
      res.status(200).json({ messages });
    })
  );

  router.post(
    '/:friendshipId/messages',
    requireAuth,
    msgLimit,
    validateBody(sendMessageSchema),
    asyncHandler(async (req, res) => {
      const result = await friendsService.sendPersistentMessage({
        senderId: req.user.id,
        friendshipId: req.params.friendshipId,
        ...req.validatedBody,
      });
      res.status(201).json(result.message);
    })
  );

  router.delete(
    '/:friendshipId',
    requireAuth,
    asyncHandler(async (req, res) => {
      const result = await friendsService.removeFriend({
        userId: req.user.id,
        friendshipId: req.params.friendshipId,
      });
      res.status(200).json(result);
    })
  );

  return router;
}
