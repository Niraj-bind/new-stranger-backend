import http from 'node:http';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { io as ioc } from 'socket.io-client';
import { createTestDb } from './helpers/testDb.js';
import { InMemoryRedis } from './helpers/inMemoryRedis.js';
import { createApp } from '../src/app.js';
import { createAuthService } from '../src/modules/auth/authService.js';
import { createMatchingService } from '../src/modules/matching/matchingService.js';
import { createMediaService } from '../src/modules/media/mediaService.js';
import { createEphemeralChatService } from '../src/modules/chat/ephemeralChatService.js';
import { createFriendsService } from '../src/modules/friends/friendsService.js';
import { createStatsService } from '../src/modules/stats/statsService.js';
import { createSocketServer } from '../src/socket/index.js';
import { resetEnvCache } from '../src/config/env.js';

function waitForEvent(socket, event, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timeout waiting for ${event}`)),
      timeoutMs
    );
    socket.once(event, (data) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

describe('Socket.IO End-to-End Real-Time Flows', () => {
  let httpServer;
  let ioServer;
  let baseUrl;
  let pool;
  let redis;
  let authService;
  const clients = [];

  beforeEach(async () => {
    process.env.DATABASE_URL = 'postgresql://test:test@localhost:5432/test';
    process.env.REDIS_URL = 'redis://localhost:6379';
    process.env.JWT_ACCESS_SECRET = 'a'.repeat(64);
    process.env.JWT_REFRESH_SECRET = 'b'.repeat(64);
    resetEnvCache();

    ({ pool } = await createTestDb());
    redis = new InMemoryRedis();
    authService = createAuthService(pool);

    const storage = {
      provider: 's3',
      async createPresignedUpload() { return {}; },
      async verifyObjectExists() { return true; },
      async createSignedViewUrl({ key }) { return `https://signed/${key}`; },
      async deleteObject() {},
    };
    const mediaService = createMediaService({ db: pool, redis, storage });
    const matchingService = createMatchingService({ db: pool, redis, mediaService });
    const ephemeralChatService = createEphemeralChatService({ redis, mediaService });
    const friendsService = createFriendsService({ db: pool, redis, mediaService });
    const statsService = createStatsService(redis);

    const { app } = createApp({ db: pool, redis, matchingService, mediaService });
    httpServer = http.createServer(app);
    ({ io: ioServer } = createSocketServer({
      httpServer,
      db: pool,
      redis,
      matchingService,
      ephemeralChatService,
      friendsService,
      statsService,
    }));

    await new Promise((resolve) => {
      httpServer.listen(0, '127.0.0.1', () => {
        const addr = httpServer.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    for (const c of clients) {
      if (c.connected) c.disconnect();
    }
    clients.length = 0;
    ioServer?.close();
    await new Promise((resolve) => httpServer?.close(resolve) || resolve());
  });

  async function connectUser(name, sex) {
    const reg = await authService.register({
      name,
      age: 22,
      sex,
      password: 'Password123!',
    });
    const client = ioc(baseUrl, {
      auth: { token: reg.accessToken },
      transports: ['websocket'],
      forceNew: true,
    });
    clients.push(client);
    await waitForEvent(client, 'connect');
    return { user: reg.user, client };
  }

  it('rejects unauthenticated socket connections', async () => {
    const bad = ioc(baseUrl, {
      auth: { token: 'invalid.jwt.token' },
      transports: ['websocket'],
      forceNew: true,
    });
    clients.push(bad);
    const err = await waitForEvent(bad, 'connect_error');
    expect(err.message).toBe('INVALID_TOKEN');
  });

  it('matches opposite genders, relays ephemeral chat, executes skip, and supports friend acceptance', async () => {
    const male = await connectUser('Karan', 'male');
    const female = await connectUser('Meera', 'female');

    const mSearchingP = waitForEvent(male.client, 'queue:searching');
    male.client.emit('queue:join');
    await mSearchingP;

    const mMatchP = waitForEvent(male.client, 'match:found');
    const fMatchP = waitForEvent(female.client, 'match:found');
    female.client.emit('queue:join');

    const [mMatch, fMatch] = await Promise.all([mMatchP, fMatchP]);
    expect(mMatch.pairId).toBe(fMatch.pairId);
    expect(mMatch.partner.username).toBe(female.user.username);
    expect(fMatch.partner.username).toBe(male.user.username);

    // Real-time stranger chat relay
    const fMsgP = waitForEvent(female.client, 'chat:message');
    male.client.emit('chat:send', {
      pairId: mMatch.pairId,
      clientMsgId: 'c1',
      type: 'text',
      text: 'Hello Meera!',
    });
    const receivedMsg = await fMsgP;
    expect(receivedMsg.text).toBe('Hello Meera!');

    // Mutual friend request & accept during active chat
    const reqReceivedP = waitForEvent(female.client, 'friend:request:received');
    male.client.emit('friend:request:send', { pairId: mMatch.pairId });
    const reqPayload = await reqReceivedP;

    const mUpdatedP = waitForEvent(male.client, 'friend:request:updated');
    female.client.emit('friend:request:respond', {
      requestId: reqPayload.requestId,
      decision: 'accept',
    });
    const updated = await mUpdatedP;
    expect(updated.status).toBe('accepted');

    // Skip ends old pair and puts both into searching independently
    const mEndedP = waitForEvent(male.client, 'pair:ended');
    const fEndedP = waitForEvent(female.client, 'pair:ended');
    const mRequeueP = waitForEvent(male.client, 'queue:searching');
    const fRequeueP = waitForEvent(female.client, 'queue:searching');

    male.client.emit('pair:skip', { pairId: mMatch.pairId });

    const [mEnded, fEnded] = await Promise.all([mEndedP, fEndedP, mRequeueP, fRequeueP]);
    expect(mEnded.reason).toBe('skipped');
    expect(mEnded.autoRequeued).toBe(true);
    expect(fEnded.autoRequeued).toBe(true);
  });
});
