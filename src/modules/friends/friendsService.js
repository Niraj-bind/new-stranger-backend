import { AppError } from '../../utils/errors.js';

function canonicalPair(a, b) {
  return a < b ? [a, b] : [b, a];
}

export function createFriendsService({ db, redis, mediaService = null }) {
  async function assertNotBlocked(userA, userB) {
    const { rows } = await db.query(
      `SELECT 1 FROM blocks
       WHERE (blocker_id = $1 AND blocked_id = $2)
          OR (blocker_id = $2 AND blocked_id = $1)
       LIMIT 1`,
      [userA, userB]
    );
    if (rows.length > 0) {
      throw new AppError(403, 'USER_BLOCKED', 'Operation unavailable due to a block');
    }
  }

  /**
   * Sends a friend request during an active anonymous pair.
   * A request alone NEVER activates a friendship; mutual acceptance is required.
   */
  async function sendFriendRequest({ senderId, pairId }) {
    const pair = await redis.hgetall(`pair:active:${pairId}`);
    if (!pair || !pair.pairId) {
      throw new AppError(403, 'PAIR_NOT_ACTIVE', 'Friend requests require an active chat');
    }

    if (pair.maleUserId !== senderId && pair.femaleUserId !== senderId) {
      throw new AppError(403, 'FORBIDDEN', 'Not a participant of this chat');
    }

    const receiverId =
      pair.maleUserId === senderId ? pair.femaleUserId : pair.maleUserId;

    await assertNotBlocked(senderId, receiverId);

    const [low, high] = canonicalPair(senderId, receiverId);
    const existingFriend = await db.query(
      `SELECT id FROM friendships WHERE user_low_id = $1 AND user_high_id = $2`,
      [low, high]
    );
    if (existingFriend.rows.length > 0) {
      throw new AppError(409, 'ALREADY_FRIENDS', 'You are already friends');
    }

    // Check if there is already a pending or accepted request in this pair by this sender
    const existingReq = await db.query(
      `SELECT id, status FROM friend_requests
       WHERE pair_id = $1 AND sender_id = $2 AND status IN ('pending', 'accepted')`,
      [pairId, senderId]
    );
    if (existingReq.rows.length > 0) {
      throw new AppError(
        409,
        'DUPLICATE_REQUEST',
        'A friend request was already sent in this chat'
      );
    }

    const { rows } = await db.query(
      `INSERT INTO friend_requests (pair_id, sender_id, receiver_id, status)
       VALUES ($1, $2, $3, 'pending')
       RETURNING id, pair_id, sender_id, receiver_id, status, created_at`,
      [pairId, senderId, receiverId]
    );

    const reqRow = rows[0];
    const senderInfo = await db.query(
      `SELECT id, username, age, sex FROM users WHERE id = $1`,
      [senderId]
    );

    return {
      request: {
        id: reqRow.id,
        pairId: reqRow.pair_id,
        senderId: reqRow.sender_id,
        receiverId: reqRow.receiver_id,
        status: reqRow.status,
        createdAt: reqRow.created_at,
      },
      from: senderInfo.rows[0],
    };
  }

  /**
   * Receiver accepts or rejects a pending friend request.
   * Only mutual acceptance creates a friendship record.
   * NEVER migrates or recovers old stranger messages.
   */
  async function respondToFriendRequest({ userId, requestId, decision }) {
    if (!['accept', 'reject'].includes(decision)) {
      throw new AppError(400, 'INVALID_DECISION', 'Decision must be accept or reject');
    }

    await db.query('BEGIN');
    try {
      const { rows } = await db.query(
        `SELECT id, pair_id, sender_id, receiver_id, status
         FROM friend_requests
         WHERE id = $1`,
        [requestId]
      );

      if (rows.length === 0) {
        throw new AppError(404, 'REQUEST_NOT_FOUND', 'Friend request not found');
      }

      const reqRow = rows[0];
      if (reqRow.receiver_id !== userId) {
        throw new AppError(403, 'FORBIDDEN', 'Only the receiver can respond to this request');
      }
      if (reqRow.status !== 'pending') {
        throw new AppError(409, 'REQUEST_ALREADY_HANDLED', `Request is already ${reqRow.status}`);
      }

      await assertNotBlocked(reqRow.sender_id, reqRow.receiver_id);

      const newStatus = decision === 'accept' ? 'accepted' : 'rejected';
      await db.query(
        `UPDATE friend_requests
         SET status = $2, responded_at = NOW()
         WHERE id = $1`,
        [requestId, newStatus]
      );

      let friendship = null;
      if (decision === 'accept') {
        const [low, high] = canonicalPair(reqRow.sender_id, reqRow.receiver_id);
        const existing = await db.query(
          `SELECT id, user_low_id, user_high_id, origin_pair_id, activated_at
           FROM friendships
           WHERE user_low_id = $1 AND user_high_id = $2`,
          [low, high]
        );

        if (existing.rows.length > 0) {
          friendship = existing.rows[0];
        } else {
          const inserted = await db.query(
            `INSERT INTO friendships (user_low_id, user_high_id, origin_pair_id)
             VALUES ($1, $2, $3)
             RETURNING id, user_low_id, user_high_id, origin_pair_id, activated_at`,
            [low, high, reqRow.pair_id]
          );
          friendship = inserted.rows[0];
        }

        // Cancel any other pending request between the same pair so no conflicting state remains
        await db.query(
          `UPDATE friend_requests
           SET status = 'cancelled', responded_at = NOW()
           WHERE pair_id = $1 AND id <> $2 AND status = 'pending'`,
          [reqRow.pair_id, requestId]
        );
      }

      await db.query('COMMIT');

      return {
        requestId,
        pairId: reqRow.pair_id,
        senderId: reqRow.sender_id,
        receiverId: reqRow.receiver_id,
        status: newStatus,
        friendshipId: friendship ? friendship.id : null,
        activatedAt: friendship ? friendship.activated_at : null,
      };
    } catch (err) {
      await db.query('ROLLBACK');
      throw err;
    }
  }

  async function getPendingRequestsForPair({ userId, pairId }) {
    const { rows } = await db.query(
      `SELECT fr.id, fr.pair_id, fr.sender_id, fr.receiver_id, fr.status, fr.created_at,
              u.username AS sender_username, u.age AS sender_age, u.sex AS sender_sex
       FROM friend_requests fr
       JOIN users u ON u.id = fr.sender_id
       WHERE fr.pair_id = $1
         AND (fr.sender_id = $2 OR fr.receiver_id = $2)
         AND fr.status = 'pending'`,
      [pairId, userId]
    );
    return rows.map((r) => ({
      id: r.id,
      pairId: r.pair_id,
      senderId: r.sender_id,
      receiverId: r.receiver_id,
      status: r.status,
      createdAt: r.created_at,
      from: {
        id: r.sender_id,
        username: r.sender_username,
        age: r.sender_age,
        sex: r.sender_sex,
      },
    }));
  }

  async function listFriends(userId) {
    const { rows } = await db.query(
      `SELECT f.id AS friendship_id, f.activated_at,
              u.id AS friend_id, u.username, u.age, u.sex
       FROM friendships f
       JOIN users u ON u.id = CASE
         WHEN f.user_low_id = $1 THEN f.user_high_id
         ELSE f.user_low_id
       END
       WHERE (f.user_low_id = $1 OR f.user_high_id = $1)
         AND u.account_status = 'active'
       ORDER BY f.activated_at DESC`,
      [userId]
    );

    const friends = await Promise.all(
      rows.map(async (row) => {
        const online = Boolean(await redis.hexists('online:users', row.friend_id));
        const { rows: lastMsg } = await db.query(
          `SELECT id, sender_id, message_type, body, created_at
           FROM persistent_messages
           WHERE friendship_id = $1
           ORDER BY created_at DESC
           LIMIT 1`,
          [row.friendship_id]
        );
        return {
          friendshipId: row.friendship_id,
          activatedAt: row.activated_at,
          friend: {
            id: row.friend_id,
            username: row.username,
            age: row.age,
            sex: row.sex,
            online,
          },
          lastMessage: lastMsg[0]
            ? {
                id: lastMsg[0].id,
                senderId: lastMsg[0].sender_id,
                type: lastMsg[0].message_type,
                preview:
                  lastMsg[0].message_type === 'image'
                    ? 'Photo'
                    : lastMsg[0].body,
                createdAt: lastMsg[0].created_at,
              }
            : null,
        };
      })
    );

    return friends;
  }

  async function getFriendIds(userId) {
    const { rows } = await db.query(
      `SELECT CASE
         WHEN user_low_id = $1 THEN user_high_id
         ELSE user_low_id
       END AS friend_id
       FROM friendships
       WHERE user_low_id = $1 OR user_high_id = $1`,
      [userId]
    );
    return rows.map((r) => r.friend_id);
  }

  async function assertFriendshipMember(userId, friendshipId) {
    const { rows } = await db.query(
      `SELECT id, user_low_id, user_high_id, activated_at
       FROM friendships
       WHERE id = $1 AND (user_low_id = $2 OR user_high_id = $2)`,
      [friendshipId, userId]
    );
    if (rows.length === 0) {
      throw new AppError(403, 'NOT_FRIENDS', 'Active friendship required');
    }
    const f = rows[0];
    const partnerId = f.user_low_id === userId ? f.user_high_id : f.user_low_id;
    await assertNotBlocked(userId, partnerId);
    return { friendship: f, partnerId };
  }

  async function sendPersistentMessage({ senderId, friendshipId, type, text, mediaId }) {
    const { partnerId } = await assertFriendshipMember(senderId, friendshipId);

    let cleanBody = null;
    let viewUrl = null;

    if (type === 'text') {
      cleanBody = (text || '').trim();
      if (!cleanBody || cleanBody.length > 2000) {
        throw new AppError(400, 'INVALID_MESSAGE', 'Message must be 1 to 2000 characters');
      }
    } else if (type === 'image') {
      if (!mediaId) {
        throw new AppError(400, 'MEDIA_REQUIRED', 'mediaId is required for image messages');
      }
      if (!mediaService) {
        throw new AppError(500, 'MEDIA_UNAVAILABLE', 'Media service unavailable');
      }
      const view = await mediaService.getAuthorizedViewUrl({
        userId: senderId,
        mediaId,
      });
      viewUrl = view.viewUrl;
    } else {
      throw new AppError(400, 'INVALID_MESSAGE_TYPE', 'Unsupported message type');
    }

    const { rows } = await db.query(
      `INSERT INTO persistent_messages (friendship_id, sender_id, message_type, body, media_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, friendship_id, sender_id, message_type, body, media_id, created_at`,
      [friendshipId, senderId, type, cleanBody, mediaId || null]
    );

    const msg = rows[0];
    return {
      partnerId,
      message: {
        messageId: msg.id,
        friendshipId: msg.friendship_id,
        senderId: msg.sender_id,
        type: msg.message_type,
        ...(msg.body ? { text: msg.body } : {}),
        ...(msg.media_id ? { mediaId: msg.media_id, viewUrl } : {}),
        sentAt: msg.created_at,
      },
    };
  }

  async function getPersistentMessages({ userId, friendshipId, limit = 50, before = null }) {
    await assertFriendshipMember(userId, friendshipId);
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);

    const params = [friendshipId];
    let query = `
      SELECT id, friendship_id, sender_id, message_type, body, media_id, created_at
      FROM persistent_messages
      WHERE friendship_id = $1
    `;
    if (before) {
      params.push(before);
      query += ` AND created_at < $${params.length}`;
    }
    params.push(safeLimit);
    query += ` ORDER BY created_at DESC LIMIT $${params.length}`;

    const { rows } = await db.query(query, params);
    const ordered = rows.reverse();

    const formatted = await Promise.all(
      ordered.map(async (msg) => {
        let viewUrl = null;
        if (msg.message_type === 'image' && msg.media_id && mediaService) {
          try {
            const view = await mediaService.getAuthorizedViewUrl({
              userId,
              mediaId: msg.media_id,
            });
            viewUrl = view.viewUrl;
          } catch {
            viewUrl = null;
          }
        }
        return {
          messageId: msg.id,
          friendshipId: msg.friendship_id,
          senderId: msg.sender_id,
          type: msg.message_type,
          ...(msg.body ? { text: msg.body } : {}),
          ...(msg.media_id ? { mediaId: msg.media_id, viewUrl } : {}),
          sentAt: msg.created_at,
        };
      })
    );

    return formatted;
  }

  async function removeFriend({ userId, friendshipId }) {
    const { rows } = await db.query(
      `SELECT id, user_low_id, user_high_id
       FROM friendships
       WHERE id = $1 AND (user_low_id = $2 OR user_high_id = $2)`,
      [friendshipId, userId]
    );
    if (rows.length === 0) {
      throw new AppError(404, 'FRIENDSHIP_NOT_FOUND', 'Friendship not found');
    }

    if (mediaService) {
      await mediaService.deleteFriendshipMedia(friendshipId);
    }

    await db.query(`DELETE FROM friendships WHERE id = $1`, [friendshipId]);
    const f = rows[0];
    const partnerId = f.user_low_id === userId ? f.user_high_id : f.user_low_id;
    return { removed: true, friendshipId, partnerId };
  }

  return {
    sendFriendRequest,
    respondToFriendRequest,
    getPendingRequestsForPair,
    listFriends,
    getFriendIds,
    sendPersistentMessage,
    getPersistentMessages,
    removeFriend,
  };
}
