import crypto from 'node:crypto';
import { AppError } from '../../utils/errors.js';
import { getEnv } from '../../config/env.js';

/**
 * Ephemeral Stranger Chat Service.
 * CRITICAL PRIVACY INVARIANT:
 * - Stranger messages are NEVER persisted to PostgreSQL.
 * - Transient delivery buffer lives only in Redis (`ephem:msgs:<pairId>`)
 *   with a bounded count and short TTL, and is immediately deleted on pair end.
 */
export function createEphemeralChatService({ redis, mediaService }) {
  async function sendStrangerMessage({ user, pairId, clientMsgId, type, text, mediaId }) {
    const pair = await redis.hgetall(`pair:active:${pairId}`);
    if (!pair || !pair.pairId) {
      throw new AppError(403, 'PAIR_ENDED', 'This anonymous chat has ended');
    }
    if (pair.maleUserId !== user.id && pair.femaleUserId !== user.id) {
      throw new AppError(403, 'FORBIDDEN', 'Not a participant in this pair');
    }

    let viewUrl = null;
    let cleanText = null;

    if (type === 'text') {
      const trimmed = (text || '').trim();
      if (!trimmed || trimmed.length > 2000) {
        throw new AppError(400, 'INVALID_MESSAGE', 'Message must be 1 to 2000 characters');
      }
      cleanText = trimmed;
    } else if (type === 'image') {
      if (!mediaId) {
        throw new AppError(400, 'MEDIA_REQUIRED', 'mediaId is required for image messages');
      }
      const view = await mediaService.getAuthorizedViewUrl({
        userId: user.id,
        mediaId,
      });
      viewUrl = view.viewUrl;
    } else {
      throw new AppError(400, 'INVALID_MESSAGE_TYPE', 'Unsupported message type');
    }

    const message = {
      messageId: crypto.randomUUID(),
      clientMsgId: clientMsgId || null,
      pairId,
      senderUsername: user.username,
      type,
      ...(cleanText ? { text: cleanText } : {}),
      ...(mediaId ? { mediaId, viewUrl } : {}),
      sentAt: new Date().toISOString(),
    };

    const env = getEnv();
    const bufKey = `ephem:msgs:${pairId}`;
    await redis.rpush(bufKey, JSON.stringify(message));
    await redis.ltrim(bufKey, -env.EPHEMERAL_MSG_MAX_COUNT, -1);
    await redis.expire(bufKey, env.EPHEMERAL_MSG_TTL_SECONDS);

    return message;
  }

  async function getActivePairBuffer({ userId, pairId }) {
    const pair = await redis.hgetall(`pair:active:${pairId}`);
    if (!pair || !pair.pairId) {
      return [];
    }
    if (pair.maleUserId !== userId && pair.femaleUserId !== userId) {
      return [];
    }
    const items = await redis.lrange(`ephem:msgs:${pairId}`, 0, -1);
    return items.map((raw) => JSON.parse(raw));
  }

  async function purgePairMessages(pairId) {
    await redis.del(`ephem:msgs:${pairId}`);
  }

  return {
    sendStrangerMessage,
    getActivePairBuffer,
    purgePairMessages,
  };
}
