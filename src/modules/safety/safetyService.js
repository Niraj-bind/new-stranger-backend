import { AppError } from '../../utils/errors.js';

function canonicalPair(a, b) {
  return a < b ? [a, b] : [b, a];
}

export function createSafetyService({ db, redis, matchingService }) {
  async function resolveTargetUserId({ actorId, targetUserId, pairId }) {
    if (pairId) {
      const active = await redis.hgetall(`pair:active:${pairId}`);
      if (active && active.pairId) {
        if (active.maleUserId === actorId) return active.femaleUserId;
        if (active.femaleUserId === actorId) return active.maleUserId;
      }
      const { rows } = await db.query(
        `SELECT male_user_id, female_user_id FROM pairs WHERE id = $1`,
        [pairId]
      );
      if (rows.length > 0) {
        if (rows[0].male_user_id === actorId) return rows[0].female_user_id;
        if (rows[0].female_user_id === actorId) return rows[0].male_user_id;
      }
    }
    return targetUserId;
  }

  async function blockUser({ blockerId, targetUserId, pairId = null }) {
    const blockedId = await resolveTargetUserId({
      actorId: blockerId,
      targetUserId,
      pairId,
    });

    if (!blockedId || blockedId === blockerId) {
      throw new AppError(400, 'INVALID_TARGET', 'Invalid user to block');
    }

    await db.query(
      `INSERT INTO blocks (blocker_id, blocked_id)
       VALUES ($1, $2)
       ON CONFLICT (blocker_id, blocked_id) DO NOTHING`,
      [blockerId, blockedId]
    );

    await matchingService.syncUserBlocksToRedis(blockerId);

    // Remove any existing friendship between them
    const [low, high] = canonicalPair(blockerId, blockedId);
    await db.query(
      `DELETE FROM friendships WHERE user_low_id = $1 AND user_high_id = $2`,
      [low, high]
    );
    await db.query(
      `UPDATE friend_requests
       SET status = 'cancelled', responded_at = NOW()
       WHERE status = 'pending'
         AND ((sender_id = $1 AND receiver_id = $2) OR (sender_id = $2 AND receiver_id = $1))`,
      [blockerId, blockedId]
    );

    // End active pair immediately if they are currently paired
    let endedPair = null;
    const activePair = await matchingService.getActivePairForUser(blockerId);
    if (
      activePair &&
      (activePair.maleUserId === blockedId || activePair.femaleUserId === blockedId)
    ) {
      endedPair = await matchingService.endPair(blockerId, activePair.pairId, {
        reason: 'blocked',
        requeuePartner: false,
      });
    }

    return { blocked: true, blockedId, endedPair };
  }

  async function unblockUser({ blockerId, blockedId }) {
    await db.query(
      `DELETE FROM blocks WHERE blocker_id = $1 AND blocked_id = $2`,
      [blockerId, blockedId]
    );
    await matchingService.syncUserBlocksToRedis(blockerId);
    return { unblocked: true, blockedId };
  }

  async function reportUser({
    reporterId,
    targetUserId,
    pairId = null,
    friendshipId = null,
    reason,
    details = null,
  }) {
    const reportedId = await resolveTargetUserId({
      actorId: reporterId,
      targetUserId,
      pairId,
    });

    if (!reportedId || reportedId === reporterId) {
      throw new AppError(400, 'INVALID_TARGET', 'Invalid user to report');
    }

    const { rows } = await db.query(
      `INSERT INTO reports (reporter_id, reported_id, pair_id, friendship_id, reason, details)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, status, created_at`,
      [reporterId, reportedId, pairId, friendshipId, reason, details]
    );

    // Automated moderation safeguard for repeat reports from distinct users
    const { rows: countRows } = await db.query(
      `SELECT COUNT(DISTINCT reporter_id) AS distinct_reporters
       FROM reports
       WHERE reported_id = $1 AND status = 'open'`,
      [reportedId]
    );

    const distinctReporters = Number(countRows[0]?.distinct_reporters || 0);
    let autoSuspended = false;

    if (distinctReporters >= 5) {
      await db.query(
        `UPDATE users SET account_status = 'suspended' WHERE id = $1 AND account_status = 'active'`,
        [reportedId]
      );
      await db.query(
        `INSERT INTO moderation_actions (target_user_id, report_id, action_type, reason, expires_at)
         VALUES ($1, $2, 'temp_suspend', 'Automated threshold suspension pending review', NOW() + INTERVAL '7 days')`,
        [reportedId, rows[0].id]
      );
      autoSuspended = true;
    }

    return {
      reportId: rows[0].id,
      status: rows[0].status,
      autoSuspended,
      createdAt: rows[0].created_at,
    };
  }

  return { blockUser, unblockUser, reportUser };
}
