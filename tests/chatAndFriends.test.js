import { describe, it, expect, beforeEach } from 'vitest';
import { createTestDb } from './helpers/testDb.js';
import { InMemoryRedis } from './helpers/inMemoryRedis.js';
import { createAuthService } from '../src/modules/auth/authService.js';
import { createMatchingService } from '../src/modules/matching/matchingService.js';
import { createMediaService } from '../src/modules/media/mediaService.js';
import { createEphemeralChatService } from '../src/modules/chat/ephemeralChatService.js';
import { createFriendsService } from '../src/modules/friends/friendsService.js';
import { createSafetyService } from '../src/modules/safety/safetyService.js';
import { resetEnvCache } from '../src/config/env.js';

function createFakeStorage() {
  const objects = new Set();
  return {
    provider: 's3',
    objects,
    async createPresignedUpload({ key }) {
      objects.add(key);
      return { method: 'PUT', uploadUrl: `https://storage.test/${key}` };
    },
    async verifyObjectExists({ key }) {
      return objects.has(key);
    },
    async createSignedViewUrl({ key }) {
      return `https://storage.test/signed/${key}`;
    },
    async deleteObject({ key }) {
      objects.delete(key);
    },
  };
}

describe('Stranger Non-Persistence, Media Cleanup, Friendship & Safety', () => {
  let pool;
  let redis;
  let storage;
  let authService;
  let matchingService;
  let mediaService;
  let ephemeralChatService;
  let friendsService;
  let safetyService;

  async function registerAndConnect(name, sex, socketId) {
    const reg = await authService.register({
      name,
      age: 22,
      sex,
      password: 'Password123!',
    });
    await matchingService.registerConnection({ user: reg.user, socketId });
    return reg.user;
  }

  beforeEach(async () => {
    process.env.DATABASE_URL = 'postgresql://test:test@localhost:5432/test';
    process.env.REDIS_URL = 'redis://localhost:6379';
    process.env.JWT_ACCESS_SECRET = 'a'.repeat(64);
    process.env.JWT_REFRESH_SECRET = 'b'.repeat(64);
    process.env.TEMP_MEDIA_TTL_SECONDS = '300';
    resetEnvCache();

    ({ pool } = await createTestDb());
    redis = new InMemoryRedis();
    storage = createFakeStorage();
    authService = createAuthService(pool);
    mediaService = createMediaService({ db: pool, redis, storage });
    matchingService = createMatchingService({ db: pool, redis, mediaService });
    ephemeralChatService = createEphemeralChatService({ redis, mediaService });
    friendsService = createFriendsService({ db: pool, redis, mediaService });
    safetyService = createSafetyService({ db: pool, redis, matchingService });
  });

  it('never persists stranger messages in PostgreSQL and purges them + temp media on skip', async () => {
    const male = await registerAndConnect('Aarav', 'male', 's1');
    const female = await registerAndConnect('Diya', 'female', 's2');

    await matchingService.joinQueue(male);
    const match = await matchingService.joinQueue(female);

    // Send stranger text message
    const txt = await ephemeralChatService.sendStrangerMessage({
      user: male,
      pairId: match.pairId,
      type: 'text',
      text: 'This must never hit Postgres!',
    });
    expect(txt.text).toBe('This must never hit Postgres!');

    // Upload temporary stranger photo
    const upload = await mediaService.requestUpload({
      userId: female.id,
      scope: 'stranger_temp',
      pairId: match.pairId,
      mimeType: 'image/jpeg',
      sizeBytes: 1024,
    });
    const confirmed = await mediaService.confirmUpload({
      userId: female.id,
      mediaId: upload.mediaId,
    });
    expect(confirmed.status).toBe('uploaded');
    expect(storage.objects.size).toBe(1);

    // Send photo message
    await ephemeralChatService.sendStrangerMessage({
      user: female,
      pairId: match.pairId,
      type: 'image',
      mediaId: upload.mediaId,
    });

    // Verify ZERO rows in persistent_messages
    const dbMsgs = await pool.query(`SELECT COUNT(*)::int AS cnt FROM persistent_messages`);
    expect(dbMsgs.rows[0].cnt).toBe(0);

    // Skip pair -> deletes ephemeral messages and temporary storage object
    await matchingService.skipPair(male, match.pairId);
    // Allow async cleanup promise inside skipPair to flush
    await new Promise((r) => setTimeout(r, 30));

    expect(await redis.llen(`ephem:msgs:${match.pairId}`)).toBe(0);
    expect(storage.objects.size).toBe(0);

    // Old temporary media is inaccessible
    await expect(
      mediaService.getAuthorizedViewUrl({ userId: male.id, mediaId: upload.mediaId })
    ).rejects.toThrow();

    // Old stranger chat is inaccessible
    await expect(
      ephemeralChatService.sendStrangerMessage({
        user: male,
        pairId: match.pairId,
        type: 'text',
        text: 'too late',
      })
    ).rejects.toThrow();
  });

  it('requires mutual acceptance for friendship and keeps old stranger chat separate from persistent friend chat', async () => {
    const male = await registerAndConnect('Rohan', 'male', 's1');
    const female = await registerAndConnect('Ananya', 'female', 's2');

    await matchingService.joinQueue(male);
    const match = await matchingService.joinQueue(female);

    // Stranger message before friendship
    await ephemeralChatService.sendStrangerMessage({
      user: male,
      pairId: match.pairId,
      type: 'text',
      text: 'Anonymous hi before friendship',
    });

    // Male sends friend request
    const reqRes = await friendsService.sendFriendRequest({
      senderId: male.id,
      pairId: match.pairId,
    });
    expect(reqRes.request.status).toBe('pending');

    // Duplicate request from same sender prevented
    await expect(
      friendsService.sendFriendRequest({ senderId: male.id, pairId: match.pairId })
    ).rejects.toThrow();

    // Request alone must NOT create friendship
    expect(await friendsService.listFriends(male.id)).toHaveLength(0);
    expect(await friendsService.listFriends(female.id)).toHaveLength(0);

    // Sender cannot accept their own request
    await expect(
      friendsService.respondToFriendRequest({
        userId: male.id,
        requestId: reqRes.request.id,
        decision: 'accept',
      })
    ).rejects.toThrow();

    // Receiver accepts -> mutual friendship activated
    const acceptRes = await friendsService.respondToFriendRequest({
      userId: female.id,
      requestId: reqRes.request.id,
      decision: 'accept',
    });
    expect(acceptRes.status).toBe('accepted');
    expect(acceptRes.friendshipId).toBeTruthy();

    // Old stranger message is NOT migrated to persistent_messages
    const historyBefore = await friendsService.getPersistentMessages({
      userId: male.id,
      friendshipId: acceptRes.friendshipId,
    });
    expect(historyBefore).toHaveLength(0);

    // Messages sent AFTER friendship activation ARE persisted
    await friendsService.sendPersistentMessage({
      senderId: female.id,
      friendshipId: acceptRes.friendshipId,
      type: 'text',
      text: 'Hey friend! Glad we connected.',
    });

    const historyAfter = await friendsService.getPersistentMessages({
      userId: male.id,
      friendshipId: acceptRes.friendshipId,
    });
    expect(historyAfter).toHaveLength(1);
    expect(historyAfter[0].text).toBe('Hey friend! Glad we connected.');

    // Friends list reflects online status
    const maleFriends = await friendsService.listFriends(male.id);
    expect(maleFriends).toHaveLength(1);
    expect(maleFriends[0].friend.username).toBe(female.username);
    expect(maleFriends[0].friend.online).toBe(true);
  });

  it('rejecting a friend request does not create friendship', async () => {
    const male = await registerAndConnect('Neil', 'male', 's1');
    const female = await registerAndConnect('Ira', 'female', 's2');

    await matchingService.joinQueue(male);
    const match = await matchingService.joinQueue(female);

    const reqRes = await friendsService.sendFriendRequest({
      senderId: male.id,
      pairId: match.pairId,
    });
    const rej = await friendsService.respondToFriendRequest({
      userId: female.id,
      requestId: reqRes.request.id,
      decision: 'reject',
    });
    expect(rej.status).toBe('rejected');
    expect(rej.friendshipId).toBeNull();
    expect(await friendsService.listFriends(male.id)).toHaveLength(0);
  });

  it('blocks user, ends active pair/friendship, and auto-suspends after 5 distinct reports', async () => {
    const offender = await registerAndConnect('BadUser', 'male', 's1');
    const female = await registerAndConnect('Victim', 'female', 's2');

    await matchingService.joinQueue(offender);
    const match = await matchingService.joinQueue(female);

    const blockRes = await safetyService.blockUser({
      blockerId: female.id,
      pairId: match.pairId,
    });
    expect(blockRes.blocked).toBe(true);
    expect(blockRes.endedPair.ended).toBe(true);
    expect(await matchingService.getActivePairForUser(offender.id)).toBeNull();

    // 5 distinct reporters suspend the account
    for (let i = 0; i < 5; i += 1) {
      const r = await authService.register({
        name: `Reporter${i}`,
        age: 23,
        sex: 'female',
        password: 'Password123!',
      });
      await safetyService.reportUser({
        reporterId: r.user.id,
        targetUserId: offender.id,
        reason: 'harassment',
        details: 'Abusive behavior',
      });
    }

    const { rows } = await pool.query(
      `SELECT account_status FROM users WHERE id = $1`,
      [offender.id]
    );
    expect(rows[0].account_status).toBe('suspended');
  });
});
