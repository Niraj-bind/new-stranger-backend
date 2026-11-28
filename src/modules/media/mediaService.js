import crypto from 'node:crypto';
import { AppError } from '../../utils/errors.js';
import { getEnv } from '../../config/env.js';
import { logger } from '../../config/logger.js';

export const ALLOWED_IMAGE_MIMES = new Map([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
]);

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB

export function createMediaService({ db, redis, storage }) {
  async function assertScopeAuthorized({ userId, scope, pairId, friendshipId }) {
    if (scope === 'stranger_temp') {
      if (!pairId) {
        throw new AppError(400, 'PAIR_ID_REQUIRED', 'pairId is required for stranger media');
      }
      const pair = await redis.hgetall(`pair:active:${pairId}`);
      if (!pair || !pair.pairId) {
        throw new AppError(403, 'PAIR_NOT_ACTIVE', 'Pair is no longer active');
      }
      if (pair.maleUserId !== userId && pair.femaleUserId !== userId) {
        throw new AppError(403, 'FORBIDDEN', 'Not a participant of this pair');
      }
      return;
    }

    if (scope === 'friend_perm') {
      if (!friendshipId) {
        throw new AppError(
          400,
          'FRIENDSHIP_ID_REQUIRED',
          'friendshipId is required for friend media'
        );
      }
      const { rows } = await db.query(
        `SELECT id FROM friendships
         WHERE id = $1 AND (user_low_id = $2 OR user_high_id = $2)`,
        [friendshipId, userId]
      );
      if (rows.length === 0) {
        throw new AppError(403, 'FORBIDDEN', 'Not a member of this friendship');
      }
      return;
    }

    throw new AppError(400, 'INVALID_SCOPE', 'Unsupported media scope');
  }

  async function requestUpload({ userId, scope, pairId, friendshipId, mimeType, sizeBytes }) {
    const ext = ALLOWED_IMAGE_MIMES.get(mimeType);
    if (!ext) {
      throw new AppError(
        400,
        'UNSUPPORTED_MIME_TYPE',
        'Only image/jpeg, image/png, and image/webp are allowed'
      );
    }

    if (sizeBytes <= 0 || sizeBytes > MAX_IMAGE_BYTES) {
      throw new AppError(
        400,
        'FILE_TOO_LARGE',
        `Image size must be between 1 byte and ${MAX_IMAGE_BYTES} bytes`
      );
    }

    await assertScopeAuthorized({ userId, scope, pairId, friendshipId });

    const env = getEnv();
    const mediaId = crypto.randomUUID();
    const storageKey =
      scope === 'stranger_temp'
        ? `stranger-temp/${pairId}/${mediaId}.${ext}`
        : `friend-perm/${friendshipId}/${mediaId}.${ext}`;

    const expiresAt =
      scope === 'stranger_temp'
        ? new Date(Date.now() + env.TEMP_MEDIA_TTL_SECONDS * 1000)
        : null;

    await db.query(
      `INSERT INTO media_metadata
         (id, uploader_id, scope, pair_id, friendship_id, provider, storage_key, mime_type, size_bytes, status, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending_upload', $10)`,
      [
        mediaId,
        userId,
        scope,
        pairId || null,
        friendshipId || null,
        storage.provider,
        storageKey,
        mimeType,
        sizeBytes,
        expiresAt,
      ]
    );

    const uploadSpec = await storage.createPresignedUpload({
      key: storageKey,
      mimeType,
      sizeBytes,
    });

    return {
      mediaId,
      scope,
      expiresAt,
      uploadSpec,
    };
  }

  async function confirmUpload({ userId, mediaId }) {
    const { rows } = await db.query(
      `SELECT id, uploader_id, scope, pair_id, friendship_id, storage_key, status, expires_at, deleted_at
       FROM media_metadata
       WHERE id = $1`,
      [mediaId]
    );

    if (rows.length === 0) {
      throw new AppError(404, 'MEDIA_NOT_FOUND', 'Media record not found');
    }

    const media = rows[0];
    if (media.uploader_id !== userId) {
      throw new AppError(403, 'FORBIDDEN', 'You do not own this media upload');
    }
    if (media.deleted_at) {
      throw new AppError(410, 'MEDIA_DELETED', 'Media has been deleted');
    }

    await assertScopeAuthorized({
      userId,
      scope: media.scope,
      pairId: media.pair_id,
      friendshipId: media.friendship_id,
    });

    const exists = await storage.verifyObjectExists({ key: media.storage_key });
    if (!exists) {
      throw new AppError(400, 'UPLOAD_INCOMPLETE', 'Uploaded image not found in object storage');
    }

    await db.query(
      `UPDATE media_metadata SET status = 'uploaded' WHERE id = $1`,
      [mediaId]
    );

    const viewUrl = await storage.createSignedViewUrl({
      key: media.storage_key,
      expiresInSeconds: 300,
    });

    return {
      mediaId,
      status: 'uploaded',
      viewUrl,
    };
  }

  async function getAuthorizedViewUrl({ userId, mediaId }) {
    const { rows } = await db.query(
      `SELECT id, uploader_id, scope, pair_id, friendship_id, storage_key, status, expires_at, deleted_at
       FROM media_metadata
       WHERE id = $1`,
      [mediaId]
    );

    if (rows.length === 0) {
      throw new AppError(404, 'MEDIA_NOT_FOUND', 'Media not found');
    }

    const media = rows[0];
    if (media.deleted_at || media.status !== 'uploaded') {
      throw new AppError(410, 'MEDIA_UNAVAILABLE', 'Media is unavailable or deleted');
    }

    if (media.scope === 'stranger_temp' && media.expires_at && new Date(media.expires_at) <= new Date()) {
      throw new AppError(410, 'MEDIA_EXPIRED', 'Temporary stranger photo has expired');
    }

    await assertScopeAuthorized({
      userId,
      scope: media.scope,
      pairId: media.pair_id,
      friendshipId: media.friendship_id,
    });

    const viewUrl = await storage.createSignedViewUrl({
      key: media.storage_key,
      expiresInSeconds: 300,
    });

    return { mediaId, viewUrl };
  }

  async function deleteMediaRows(rows) {
    let deletedCount = 0;
    for (const row of rows) {
      try {
        await storage.deleteObject({ key: row.storage_key });
        await db.query(
          `UPDATE media_metadata
           SET status = 'deleted', deleted_at = NOW()
           WHERE id = $1`,
          [row.id]
        );
        deletedCount += 1;
      } catch (err) {
        logger.error({ err, mediaId: row.id }, 'Failed deleting remote media object');
        await db.query(
          `UPDATE media_metadata SET status = 'failed' WHERE id = $1`,
          [row.id]
        );
      }
    }
    return deletedCount;
  }

  async function deletePairTempMedia(pairId) {
    const { rows } = await db.query(
      `SELECT id, storage_key
       FROM media_metadata
       WHERE pair_id = $1 AND scope = 'stranger_temp' AND deleted_at IS NULL`,
      [pairId]
    );
    return deleteMediaRows(rows);
  }

  async function deleteFriendshipMedia(friendshipId) {
    const { rows } = await db.query(
      `SELECT id, storage_key
       FROM media_metadata
       WHERE friendship_id = $1 AND deleted_at IS NULL`,
      [friendshipId]
    );
    return deleteMediaRows(rows);
  }

  async function deleteAllUserMedia(userId) {
    const { rows } = await db.query(
      `SELECT id, storage_key
       FROM media_metadata
       WHERE uploader_id = $1 AND deleted_at IS NULL`,
      [userId]
    );
    return deleteMediaRows(rows);
  }

  async function sweepExpiredTempMedia() {
    const { rows } = await db.query(
      `SELECT id, storage_key
       FROM media_metadata
       WHERE scope = 'stranger_temp'
         AND deleted_at IS NULL
         AND expires_at <= NOW()
       LIMIT 100`
    );
    return deleteMediaRows(rows);
  }

  return {
    requestUpload,
    confirmUpload,
    getAuthorizedViewUrl,
    deletePairTempMedia,
    deleteFriendshipMedia,
    deleteAllUserMedia,
    sweepExpiredTempMedia,
  };
}
