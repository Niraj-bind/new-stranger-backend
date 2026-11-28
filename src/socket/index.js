import { Server } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { z } from 'zod';
import { verifyAccessToken } from '../modules/auth/authTokens.js';
import { AppError } from '../utils/errors.js';
import { logger } from '../config/logger.js';

const chatSendSchema = z.object({
  pairId: z.string().uuid(),
  clientMsgId: z.string().max(64).optional(),
  type: z.enum(['text', 'image']),
  text: z.string().max(2000).optional(),
  mediaId: z.string().uuid().optional(),
});

const friendChatSendSchema = z.object({
  friendshipId: z.string().uuid(),
  clientMsgId: z.string().max(64).optional(),
  type: z.enum(['text', 'image']),
  text: z.string().max(2000).optional(),
  mediaId: z.string().uuid().optional(),
});

const friendReqSendSchema = z.object({
  pairId: z.string().uuid(),
});

const friendReqRespondSchema = z.object({
  requestId: z.string().uuid(),
  decision: z.enum(['accept', 'reject']),
});

const skipSchema = z.object({
  pairId: z.string().uuid().optional(),
});

function createSocketRateTracker(maxPerMinute) {
  const buckets = new Map();
  return (userId) => {
    const now = Date.now();
    const entry = buckets.get(userId);
    if (!entry || now >= entry.resetAt) {
      buckets.set(userId, { count: 1, resetAt: now + 60000 });
      return true;
    }
    if (entry.count >= maxPerMinute) return false;
    entry.count += 1;
    return true;
  };
}

function formatError(err) {
  if (err instanceof AppError) {
    return { code: err.code, message: err.message };
  }
  return { code: 'INTERNAL_ERROR', message: 'Operation failed' };
}

export function createSocketServer({
  httpServer,
  db,
  redis,
  pubClient = null,
  subClient = null,
  corsOrigin = '*',
  matchingService,
  ephemeralChatService,
  friendsService,
  statsService,
}) {
  const io = new Server(httpServer, {
    cors: {
      origin: corsOrigin === '*' ? true : corsOrigin.split(',').map((s) => s.trim()),
      credentials: true,
    },
    transports: ['websocket', 'polling'],
  });

  if (pubClient && subClient) {
    io.adapter(createAdapter(pubClient, subClient));
  }

  const allowMessage = createSocketRateTracker(120);
  const allowFriendRequest = createSocketRateTracker(15);

  async function broadcastStats() {
    try {
      const stats = await statsService.getLiveStats();
      io.emit('stats:update', stats);
    } catch (err) {
      logger.error({ err }, 'Failed broadcasting live stats');
    }
  }

  async function notifyPairCreated(matchPayload) {
    const { pairId, startedAt, self, partner } = matchPayload;
    if (!self || !partner) return;

    io.in(`user:${self.id}`).socketsJoin(`pair:${pairId}`);
    io.in(`user:${partner.id}`).socketsJoin(`pair:${pairId}`);

    io.to(`user:${self.id}`).emit('match:found', {
      pairId,
      startedAt,
      partner: {
        username: partner.username,
        age: partner.age,
        sex: partner.sex,
      },
    });

    io.to(`user:${partner.id}`).emit('match:found', {
      pairId,
      startedAt,
      partner: {
        username: self.username,
        age: self.age,
        sex: self.sex,
      },
    });
  }

  async function notifyFriendsPresence(userId, online) {
    try {
      const friendIds = await friendsService.getFriendIds(userId);
      for (const fid of friendIds) {
        io.to(`user:${fid}`).emit('friend:presence', { friendId: userId, online });
      }
    } catch (err) {
      logger.error({ err }, 'Failed notifying friend presence');
    }
  }

  // Authenticate every Socket.IO handshake
  io.use(async (socket, next) => {
    try {
      const rawToken =
        socket.handshake.auth?.token ||
        (socket.handshake.headers?.authorization || '').replace(/^Bearer\s+/i, '');
      if (!rawToken) {
        return next(new Error('UNAUTHORIZED'));
      }
      const payload = verifyAccessToken(rawToken);
      const { rows } = await db.query(
        `SELECT id, username, name, age, sex, account_status
         FROM users WHERE id = $1`,
        [payload.sub]
      );
      if (rows.length === 0 || rows[0].account_status !== 'active') {
        return next(new Error('UNAUTHORIZED'));
      }
      socket.user = {
        id: rows[0].id,
        username: rows[0].username,
        age: rows[0].age,
        sex: rows[0].sex,
      };
      return next();
    } catch {
      return next(new Error('INVALID_TOKEN'));
    }
  });

  io.on('connection', async (socket) => {
    const user = socket.user;
    socket.join(`user:${user.id}`);

    const connState = await matchingService.registerConnection({
      user,
      socketId: socket.id,
    });

    if (connState.status === 'paired' && connState.pairId) {
      socket.join(`pair:${connState.pairId}`);
      const buffer = await ephemeralChatService.getActivePairBuffer({
        userId: user.id,
        pairId: connState.pairId,
      });
      socket.emit('pair:resumed', {
        pairId: connState.pairId,
        messages: buffer,
      });
    }

    await notifyFriendsPresence(user.id, true);
    await broadcastStats();

    socket.on('queue:join', async (ack) => {
      try {
        const res = await matchingService.joinQueue(user);
        if (res.status === 'matched') {
          await notifyPairCreated(res);
          await broadcastStats();
          if (typeof ack === 'function') ack({ ok: true, status: 'matched', pairId: res.pairId });
          return;
        }
        if (res.status === 'already_paired') {
          socket.join(`pair:${res.pairId}`);
          socket.emit('match:found', {
            pairId: res.pairId,
            startedAt: res.startedAt,
            partner: res.partner,
          });
          if (typeof ack === 'function') ack({ ok: true, status: 'already_paired', pairId: res.pairId });
          return;
        }
        socket.emit('queue:searching', { status: 'searching' });
        await broadcastStats();
        if (typeof ack === 'function') ack({ ok: true, status: 'searching' });
      } catch (err) {
        if (typeof ack === 'function') ack({ ok: false, error: formatError(err) });
      }
    });

    socket.on('queue:leave', async (ack) => {
      try {
        const res = await matchingService.leaveQueue(user);
        await broadcastStats();
        if (typeof ack === 'function') ack({ ok: true, ...res });
      } catch (err) {
        if (typeof ack === 'function') ack({ ok: false, error: formatError(err) });
      }
    });

    socket.on('pair:skip', async (payload, ack) => {
      try {
        const parsed = skipSchema.safeParse(payload || {});
        if (!parsed.success) {
          throw new AppError(400, 'VALIDATION_ERROR', 'Invalid skip payload');
        }
        const res = await matchingService.skipPair(user, parsed.data.pairId);
        if (!res.skipped) {
          if (typeof ack === 'function') ack({ ok: true, skipped: false, reason: res.reason });
          return;
        }

        // Notify both participants old pair ended and disconnect room
        io.to(`user:${res.maleUserId}`).emit('pair:ended', {
          pairId: res.pairId,
          reason: 'skipped',
          autoRequeued: res.requeued.includes(res.maleUserId),
        });
        io.to(`user:${res.femaleUserId}`).emit('pair:ended', {
          pairId: res.pairId,
          reason: 'skipped',
          autoRequeued: res.requeued.includes(res.femaleUserId),
        });
        io.in(`pair:${res.pairId}`).socketsLeave(`pair:${res.pairId}`);

        // Emit searching status to any requeued user who didn't immediately match
        const matchedIds = new Set();
        for (const m of res.immediateMatches || []) {
          matchedIds.add(m.self.id);
          matchedIds.add(m.partner.id);
          await notifyPairCreated(m);
        }
        for (const uid of res.requeued || []) {
          if (!matchedIds.has(uid)) {
            io.to(`user:${uid}`).emit('queue:searching', { status: 'searching' });
          }
        }

        await broadcastStats();
        if (typeof ack === 'function') ack({ ok: true, skipped: true, pairId: res.pairId });
      } catch (err) {
        if (typeof ack === 'function') ack({ ok: false, error: formatError(err) });
      }
    });

    socket.on('chat:send', async (payload, ack) => {
      try {
        if (!allowMessage(user.id)) {
          throw new AppError(429, 'RATE_LIMITED', 'Too many messages, slow down');
        }
        const parsed = chatSendSchema.safeParse(payload);
        if (!parsed.success) {
          throw new AppError(400, 'VALIDATION_ERROR', 'Invalid chat message payload');
        }
        const msg = await ephemeralChatService.sendStrangerMessage({
          user,
          ...parsed.data,
        });
        io.to(`pair:${parsed.data.pairId}`).emit('chat:message', msg);
        if (typeof ack === 'function') {
          ack({ ok: true, messageId: msg.messageId, clientMsgId: msg.clientMsgId, sentAt: msg.sentAt });
        }
      } catch (err) {
        if (typeof ack === 'function') ack({ ok: false, error: formatError(err) });
      }
    });

    socket.on('friend:request:send', async (payload, ack) => {
      try {
        if (!allowFriendRequest(user.id)) {
          throw new AppError(429, 'RATE_LIMITED', 'Too many friend requests');
        }
        const parsed = friendReqSendSchema.safeParse(payload);
        if (!parsed.success) {
          throw new AppError(400, 'VALIDATION_ERROR', 'Invalid friend request payload');
        }
        const res = await friendsService.sendFriendRequest({
          senderId: user.id,
          pairId: parsed.data.pairId,
        });
        io.to(`user:${res.request.receiverId}`).emit('friend:request:received', {
          requestId: res.request.id,
          pairId: res.request.pairId,
          from: {
            username: res.from.username,
            age: res.from.age,
            sex: res.from.sex,
          },
          createdAt: res.request.createdAt,
        });
        if (typeof ack === 'function') ack({ ok: true, request: res.request });
      } catch (err) {
        if (typeof ack === 'function') ack({ ok: false, error: formatError(err) });
      }
    });

    socket.on('friend:request:respond', async (payload, ack) => {
      try {
        const parsed = friendReqRespondSchema.safeParse(payload);
        if (!parsed.success) {
          throw new AppError(400, 'VALIDATION_ERROR', 'Invalid friend response payload');
        }
        const res = await friendsService.respondToFriendRequest({
          userId: user.id,
          ...parsed.data,
        });
        io.to(`user:${res.senderId}`).emit('friend:request:updated', res);
        io.to(`user:${res.receiverId}`).emit('friend:request:updated', res);
        if (typeof ack === 'function') ack({ ok: true, ...res });
      } catch (err) {
        if (typeof ack === 'function') ack({ ok: false, error: formatError(err) });
      }
    });

    socket.on('friend:chat:send', async (payload, ack) => {
      try {
        if (!allowMessage(user.id)) {
          throw new AppError(429, 'RATE_LIMITED', 'Too many messages, slow down');
        }
        const parsed = friendChatSendSchema.safeParse(payload);
        if (!parsed.success) {
          throw new AppError(400, 'VALIDATION_ERROR', 'Invalid friend chat message');
        }
        const res = await friendsService.sendPersistentMessage({
          senderId: user.id,
          ...parsed.data,
        });
        const outbound = {
          ...res.message,
          clientMsgId: parsed.data.clientMsgId || null,
        };
        io.to(`user:${user.id}`).emit('friend:message', outbound);
        io.to(`user:${res.partnerId}`).emit('friend:message', outbound);
        if (typeof ack === 'function') ack({ ok: true, message: outbound });
      } catch (err) {
        if (typeof ack === 'function') ack({ ok: false, error: formatError(err) });
      }
    });

    socket.on('disconnect', async () => {
      const disc = await matchingService.handleUserDisconnect(user.id, {
        socketId: socket.id,
        reason: 'partner_disconnected',
        requeuePartner: true,
      });

      if (disc?.ignoredStaleDisconnect) return;

      if (disc?.endedPair?.ended) {
        const ep = disc.endedPair;
        io.to(`user:${ep.partnerId}`).emit('pair:ended', {
          pairId: ep.pairId,
          reason: 'partner_disconnected',
          autoRequeued: ep.partnerRequeued,
        });
        io.in(`pair:${ep.pairId}`).socketsLeave(`pair:${ep.pairId}`);

        if (ep.partnerImmediateMatch) {
          await notifyPairCreated(ep.partnerImmediateMatch);
        } else if (ep.partnerRequeued) {
          io.to(`user:${ep.partnerId}`).emit('queue:searching', { status: 'searching' });
        }
      }

      await notifyFriendsPresence(user.id, false);
      await broadcastStats();
    });
  });

  return { io, broadcastStats };
}
