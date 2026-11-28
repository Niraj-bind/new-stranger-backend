import { describe, it, expect, beforeEach } from 'vitest';
import { createTestDb } from './helpers/testDb.js';
import { InMemoryRedis } from './helpers/inMemoryRedis.js';
import { createAuthService } from '../src/modules/auth/authService.js';
import { createMatchingService } from '../src/modules/matching/matchingService.js';
import { createStatsService } from '../src/modules/stats/statsService.js';
import { resetEnvCache } from '../src/config/env.js';

describe('Matching Engine, Opposite-Gender Enforcement & Atomic Skip', () => {
  let pool;
  let redis;
  let authService;
  let matchingService;
  let statsService;

  async function createAndConnectUser(name, sex, socketId) {
    const reg = await authService.register({
      name,
      age: 22,
      sex,
      password: 'Password123!',
    });
    await matchingService.registerConnection({
      user: reg.user,
      socketId,
    });
    return reg.user;
  }

  beforeEach(async () => {
    process.env.DATABASE_URL = 'postgresql://test:test@localhost:5432/test';
    process.env.REDIS_URL = 'redis://localhost:6379';
    process.env.JWT_ACCESS_SECRET = 'a'.repeat(64);
    process.env.JWT_REFRESH_SECRET = 'b'.repeat(64);
    process.env.RECENT_PAIR_TTL_SECONDS = '120';
    resetEnvCache();

    ({ pool } = await createTestDb());
    redis = new InMemoryRedis();
    authService = createAuthService(pool);
    matchingService = createMatchingService({ db: pool, redis });
    statsService = createStatsService(redis);
  });

  it('strictly prohibits same-gender matching and matches only opposite genders', async () => {
    const m1 = await createAndConnectUser('Rohan', 'male', 's-m1');
    const m2 = await createAndConnectUser('Karan', 'male', 's-m2');

    // Two males join queue -> neither matches
    const r1 = await matchingService.joinQueue(m1);
    const r2 = await matchingService.joinQueue(m2);
    expect(r1.status).toBe('searching');
    expect(r2.status).toBe('searching');

    let stats = await statsService.getLiveStats();
    expect(stats).toEqual({
      onlineUnmatchedFemales: 0,
      onlineUnmatchedMales: 2,
      activePairs: 0,
    });

    // Female joins -> matches with FIFO first male (m1)
    const f1 = await createAndConnectUser('Ananya', 'female', 's-f1');
    const r3 = await matchingService.joinQueue(f1);
    expect(r3.status).toBe('matched');
    expect(r3.partner.id).toBe(m1.id);
    expect(r3.partner.sex).toBe('male');

    stats = await statsService.getLiveStats();
    expect(stats).toEqual({
      onlineUnmatchedFemales: 0,
      onlineUnmatchedMales: 1,
      activePairs: 1,
    });
  });

  it('prevents duplicate pairing if an already paired user sends joinQueue again', async () => {
    const m1 = await createAndConnectUser('Vikram', 'male', 's-m1');
    const f1 = await createAndConnectUser('Neha', 'female', 's-f1');
    const f2 = await createAndConnectUser('Meera', 'female', 's-f2');

    await matchingService.joinQueue(m1);
    const matchRes = await matchingService.joinQueue(f1);
    expect(matchRes.status).toBe('matched');

    // m1 tries to join queue again while already paired
    const dupJoin = await matchingService.joinQueue(m1);
    expect(dupJoin.status).toBe('already_paired');
    expect(dupJoin.pairId).toBe(matchRes.pairId);

    // f2 joins queue and must NOT match already-paired m1
    const f2Join = await matchingService.joinQueue(f2);
    expect(f2Join.status).toBe('searching');
  });

  it('on SKIP: ends pair, clears ephemeral msgs, prevents immediate rematch, and independently requeues both users', async () => {
    const m1 = await createAndConnectUser('Aman', 'male', 's-m1');
    const f1 = await createAndConnectUser('Sana', 'female', 's-f1');

    await matchingService.joinQueue(m1);
    const match = await matchingService.joinQueue(f1);
    expect(match.status).toBe('matched');

    // Simulate ephemeral stranger messages in Redis buffer
    await redis.rpush(`ephem:msgs:${match.pairId}`, JSON.stringify({ text: 'secret' }));
    expect(await redis.llen(`ephem:msgs:${match.pairId}`)).toBe(1);

    // Male presses SKIP while no other users are online
    const skipRes = await matchingService.skipPair(m1, match.pairId);
    expect(skipRes.skipped).toBe(true);
    expect(skipRes.requeued).toEqual(expect.arrayContaining([m1.id, f1.id]));

    // Ephemeral messages are immediately purged
    expect(await redis.llen(`ephem:msgs:${match.pairId}`)).toBe(0);

    // Neither immediately rematches the other
    expect(await matchingService.getActivePairForUser(m1.id)).toBeNull();
    expect(await matchingService.getActivePairForUser(f1.id)).toBeNull();

    // Both are independently in their respective queues & counted as unmatched
    expect(await redis.lrange('queue:male', 0, -1)).toContain(m1.id);
    expect(await redis.lrange('queue:female', 0, -1)).toContain(f1.id);

    const stats = await statsService.getLiveStats();
    expect(stats).toEqual({
      onlineUnmatchedFemales: 1,
      onlineUnmatchedMales: 1,
      activePairs: 0,
    });

    // If a new female f2 joins, m1 matches with f2 immediately
    const f2 = await createAndConnectUser('Riya', 'female', 's-f2');
    const nextMatch = await matchingService.joinQueue(f2);
    expect(nextMatch.status).toBe('matched');
    expect(nextMatch.partner.id).toBe(m1.id);
  });

  it('handles simultaneous skip requests idempotently without duplicate pairs', async () => {
    const m1 = await createAndConnectUser('Dev', 'male', 's-m1');
    const f1 = await createAndConnectUser('Kavya', 'female', 's-f1');

    await matchingService.joinQueue(m1);
    const match = await matchingService.joinQueue(f1);

    const [s1, s2] = await Promise.all([
      matchingService.skipPair(m1, match.pairId),
      matchingService.skipPair(f1, match.pairId),
    ]);

    const skippedCount = [s1.skipped, s2.skipped].filter(Boolean).length;
    expect(skippedCount).toBe(1);
    expect((await statsService.getLiveStats()).activePairs).toBe(0);
  });

  it('cleans up live counters on disconnect and requeues remaining partner', async () => {
    const m1 = await createAndConnectUser('Kabir', 'male', 's-m1');
    const f1 = await createAndConnectUser('Zoya', 'female', 's-f1');

    await matchingService.joinQueue(m1);
    await matchingService.joinQueue(f1);

    // Male disconnects abruptly
    const disc = await matchingService.handleUserDisconnect(m1.id, { socketId: 's-m1' });
    expect(disc.endedPair.ended).toBe(true);
    expect(disc.endedPair.partnerRequeued).toBe(true);

    const stats = await statsService.getLiveStats();
    expect(stats).toEqual({
      onlineUnmatchedFemales: 1,
      onlineUnmatchedMales: 0,
      activePairs: 0,
    });
  });

  it('never matches blocked users', async () => {
    const m1 = await createAndConnectUser('Arjun', 'male', 's-m1');
    const f1 = await createAndConnectUser('Tara', 'female', 's-f1');

    await pool.query(
      `INSERT INTO blocks (blocker_id, blocked_id) VALUES ($1, $2)`,
      [m1.id, f1.id]
    );
    await matchingService.syncUserBlocksToRedis(m1.id);

    await matchingService.joinQueue(m1);
    const r2 = await matchingService.joinQueue(f1);
    expect(r2.status).toBe('searching');
  });
});
