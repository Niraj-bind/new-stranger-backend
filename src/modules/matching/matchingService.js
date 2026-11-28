import crypto from 'node:crypto';
import { getEnv } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import {
  END_PAIR_LUA,
  MATCH_OR_ENQUEUE_LUA,
  SKIP_PAIR_LUA,
} from '../../redis/luaScripts.js';

export function createMatchingService({ db, redis, mediaService = null }) {
  async function syncUserBlocksToRedis(userId) {
    const { rows } = await db.query(
      `SELECT blocked_id FROM blocks WHERE blocker_id = $1`,
      [userId]
    );
    const key = `user:blocks:${userId}`;
    await redis.del(key);
    if (rows.length > 0) {
      await redis.sadd(key, ...rows.map((r) => r.blocked_id));
    }
  }

  async function registerConnection({ user, socketId }) {
    const nowIso = new Date().toISOString();
    await syncUserBlocksToRedis(user.id);

    await redis.hset('online:users', user.id, socketId);

    const stateKey = `user:state:${user.id}`;
    const existing = await redis.hgetall(stateKey);

    // Preserve valid active pair across brief reconnects
    if (existing?.status === 'paired' && existing?.pairId) {
      const pairExists = await redis.exists(`pair:active:${existing.pairId}`);
      if (pairExists) {
        await redis.hset(stateKey, 'socketId', socketId, 'updatedAt', nowIso);
        const pairData = await redis.hgetall(`pair:active:${existing.pairId}`);
        return {
          status: 'paired',
          pairId: existing.pairId,
          pairData,
        };
      }
    }

    await redis.hset(
      stateKey,
      'status',
      'idle',
      'sex',
      user.sex,
      'pairId',
      '',
      'socketId',
      socketId,
      'username',
      user.username,
      'age',
      String(user.age),
      'updatedAt',
      nowIso
    );
    await redis.sadd(`online:unmatched:${user.sex}`, user.id);
    await redis.lrem(`queue:${user.sex}`, 0, user.id);

    return { status: 'idle' };
  }

  async function fetchPublicProfile(userId) {
    const { rows } = await db.query(
      `SELECT id, username, age, sex FROM users WHERE id = $1 AND account_status = 'active'`,
      [userId]
    );
    if (rows.length === 0) return null;
    return {
      id: rows[0].id,
      username: rows[0].username,
      age: rows[0].age,
      sex: rows[0].sex,
    };
  }

  async function recordPairInDb({ pairId, maleUserId, femaleUserId, startedAt }) {
    await db.query(
      `INSERT INTO pairs (id, male_user_id, female_user_id, status, started_at)
       VALUES ($1, $2, $3, 'active', $4)
       ON CONFLICT (id) DO NOTHING`,
      [pairId, maleUserId, femaleUserId, startedAt]
    );
  }

  async function markPairEndedInDb({ pairId, reason, endedByUserId = null }) {
    await db.query(
      `UPDATE pairs
       SET status = 'ended', ended_reason = $2, ended_by_user_id = $3, ended_at = NOW()
       WHERE id = $1 AND status = 'active'`,
      [pairId, reason, endedByUserId]
    );
  }

  async function joinQueue(user) {
    const env = getEnv();
    const candidatePairId = crypto.randomUUID();
    const nowIso = new Date().toISOString();

    const raw = await redis.eval(
      MATCH_OR_ENQUEUE_LUA,
      0,
      user.id,
      user.sex,
      candidatePairId,
      nowIso,
      String(env.RECENT_PAIR_TTL_SECONDS)
    );
    const result = JSON.parse(raw);

    if (result.status === 'matched') {
      await recordPairInDb({
        pairId: result.pairId,
        maleUserId: result.maleUserId,
        femaleUserId: result.femaleUserId,
        startedAt: result.startedAt,
      });

      const [selfPublic, partnerPublic] = await Promise.all([
        fetchPublicProfile(user.id),
        fetchPublicProfile(result.partnerId),
      ]);

      return {
        status: 'matched',
        pairId: result.pairId,
        startedAt: result.startedAt,
        self: selfPublic,
        partner: partnerPublic,
      };
    }

    if (result.status === 'already_paired') {
      const pairData = await redis.hgetall(`pair:active:${result.pairId}`);
      const partnerId =
        pairData.maleUserId === user.id ? pairData.femaleUserId : pairData.maleUserId;
      const partner = await fetchPublicProfile(partnerId);
      return {
        status: 'already_paired',
        pairId: result.pairId,
        startedAt: pairData.startedAt,
        partner,
      };
    }

    return { status: result.status };
  }

  async function leaveQueue(user) {
    const nowIso = new Date().toISOString();
    const stateKey = `user:state:${user.id}`;
    const state = await redis.hgetall(stateKey);
    if (state?.status === 'paired') {
      return { left: false, reason: 'CURRENTLY_PAIRED' };
    }
    await redis.lrem(`queue:${user.sex}`, 0, user.id);
    if (await redis.hexists('online:users', user.id)) {
      await redis.hset(stateKey, 'status', 'idle', 'updatedAt', nowIso);
      await redis.sadd(`online:unmatched:${user.sex}`, user.id);
    }
    return { left: true };
  }

  /**
   * CRITICAL SKIP FLOW:
   * 1. Atomically ends pair, deletes ephemeral messages, marks recent_pair cooldown,
   *    and independently enqueues BOTH connected participants into their queues.
   * 2. Marks pair ended in PostgreSQL and triggers immediate temporary media cleanup.
   * 3. Immediately attempts opposite-gender matching for each requeued participant
   *    so neither waits unnecessarily if other strangers are already searching.
   */
  async function skipPair(user, requestedPairId = '') {
    const env = getEnv();
    const nowIso = new Date().toISOString();

    const raw = await redis.eval(
      SKIP_PAIR_LUA,
      0,
      user.id,
      requestedPairId || '',
      nowIso,
      String(env.RECENT_PAIR_TTL_SECONDS)
    );
    const result = JSON.parse(raw);

    if (!result.skipped) {
      return result;
    }

    await markPairEndedInDb({
      pairId: result.pairId,
      reason: 'skipped',
      endedByUserId: user.id,
    });

    if (mediaService) {
      mediaService.deletePairTempMedia(result.pairId).catch((err) => {
        logger.error({ err, pairId: result.pairId }, 'Temp media cleanup error on skip');
      });
    }

    const partnerId =
      user.id === result.maleUserId ? result.femaleUserId : result.maleUserId;

    // Immediately try matching each requeued participant independently
    const immediateMatches = [];
    for (const uid of result.requeued || []) {
      const profile = await fetchPublicProfile(uid);
      if (!profile) continue;
      // Check if still searching (could have matched as partner of previous iteration)
      const currentStatus = await redis.hget(`user:state:${uid}`, 'status');
      if (currentStatus !== 'searching') continue;
      const matchAttempt = await joinQueue(profile);
      if (matchAttempt.status === 'matched') {
        immediateMatches.push({
          forUserId: uid,
          ...matchAttempt,
        });
      }
    }

    return {
      skipped: true,
      pairId: result.pairId,
      maleUserId: result.maleUserId,
      femaleUserId: result.femaleUserId,
      partnerId,
      requeued: result.requeued || [],
      immediateMatches,
    };
  }

  async function endPair(userId, pairId, { reason = 'ended', requeuePartner = false } = {}) {
    const env = getEnv();
    const nowIso = new Date().toISOString();

    const raw = await redis.eval(
      END_PAIR_LUA,
      0,
      userId,
      pairId,
      requeuePartner ? '1' : '0',
      nowIso,
      String(env.RECENT_PAIR_TTL_SECONDS)
    );
    const result = JSON.parse(raw);

    if (!result.ended) return result;

    await markPairEndedInDb({
      pairId,
      reason,
      endedByUserId: userId,
    });

    if (mediaService) {
      mediaService.deletePairTempMedia(pairId).catch((err) => {
        logger.error({ err, pairId }, 'Temp media cleanup error on endPair');
      });
    }

    let partnerImmediateMatch = null;
    if (result.partnerRequeued) {
      const partnerProfile = await fetchPublicProfile(result.partnerId);
      if (partnerProfile) {
        const matchAttempt = await joinQueue(partnerProfile);
        if (matchAttempt.status === 'matched') {
          partnerImmediateMatch = matchAttempt;
        }
      }
    }

    return {
      ...result,
      partnerImmediateMatch,
    };
  }

  async function handleUserDisconnect(
    userId,
    { socketId = null, reason = 'partner_disconnected', requeuePartner = true } = {}
  ) {
    // Only disconnect if socketId matches the current active socket (prevents stale socket race)
    const activeSocketId = await redis.hget('online:users', userId);
    if (socketId && activeSocketId && activeSocketId !== socketId) {
      return { ignoredStaleDisconnect: true };
    }

    const stateKey = `user:state:${userId}`;
    const state = await redis.hgetall(stateKey);
    const sex = state?.sex;

    await redis.hdel('online:users', userId);
    if (sex) {
      await redis.srem(`online:unmatched:${sex}`, userId);
      await redis.lrem(`queue:${sex}`, 0, userId);
    }

    if (state?.status === 'paired' && state?.pairId) {
      const endRes = await endPair(userId, state.pairId, {
        reason,
        requeuePartner,
      });
      return { disconnected: true, endedPair: endRes };
    }

    await redis.hset(stateKey, 'status', 'offline', 'socketId', '', 'updatedAt', new Date().toISOString());
    return { disconnected: true };
  }

  async function getActivePairForUser(userId) {
    const state = await redis.hgetall(`user:state:${userId}`);
    if (state?.status !== 'paired' || !state?.pairId) return null;
    const pair = await redis.hgetall(`pair:active:${state.pairId}`);
    if (!pair || !pair.pairId) return null;
    return pair;
  }

  return {
    syncUserBlocksToRedis,
    registerConnection,
    joinQueue,
    leaveQueue,
    skipPair,
    endPair,
    handleUserDisconnect,
    getActivePairForUser,
  };
}
