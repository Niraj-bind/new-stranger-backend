import argon2 from 'argon2';
import { AppError } from '../../utils/errors.js';

export function createUserService({ db, matchingService, mediaService }) {
  async function getOwnProfile(userId) {
    const { rows } = await db.query(
      `SELECT id, username, name, age, sex, account_status, created_at
       FROM users
       WHERE id = $1 AND account_status = 'active'`,
      [userId]
    );
    if (rows.length === 0) {
      throw new AppError(404, 'USER_NOT_FOUND', 'User not found');
    }
    const u = rows[0];
    return {
      id: u.id,
      username: u.username,
      name: u.name,
      age: u.age,
      sex: u.sex,
      createdAt: u.created_at,
    };
  }

  /**
   * Permanently deletes the user's account and associated data after password verification:
   * - Ends any active pair & removes from Redis queues/presence
   * - Deletes uploaded media objects from S3/Cloudinary
   * - Deletes user record (cascades refresh_tokens, pairs, friendships, persistent_messages, blocks, etc.)
   */
  async function deleteAccount({ userId, password }) {
    const { rows } = await db.query(
      `SELECT id, password_hash, account_status FROM users WHERE id = $1`,
      [userId]
    );
    if (rows.length === 0) {
      throw new AppError(404, 'USER_NOT_FOUND', 'User not found');
    }

    const valid = await argon2.verify(rows[0].password_hash, password);
    if (!valid) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Password is incorrect');
    }

    if (matchingService) {
      await matchingService.handleUserDisconnect(userId, {
        reason: 'account_deleted',
        requeuePartner: true,
      });
    }

    if (mediaService) {
      await mediaService.deleteAllUserMedia(userId);
    }

    await db.query(`DELETE FROM users WHERE id = $1`, [userId]);

    return { deleted: true };
  }

  return { getOwnProfile, deleteAccount };
}
