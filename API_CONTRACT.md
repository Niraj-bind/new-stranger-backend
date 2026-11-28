# NEW STRANGER — Backend API & Socket.IO Contract

Base URL: `https://<render-service>.onrender.com/api/v1`

## 1. REST API Endpoints

### Health
- `GET /health` -> `200 { status: "ok", service: "new-stranger-backend", timestamp }`

### Auth (`/api/v1/auth`)
- `POST /auth/register`
  - Body: `{ name, age (18..120), sex ("male"|"female"), password (min 8) }`
  - `201`: `{ user: { id, username, name, age, sex, createdAt }, recoveryKey, accessToken, refreshToken }`
  - Errors: `400 VALIDATION_ERROR`, `400 AGE_NOT_ELIGIBLE`
- `POST /auth/login`
  - Body: `{ username, password }`
  - `200`: `{ user, accessToken, refreshToken }`
  - Errors: `401 INVALID_CREDENTIALS`, `403 ACCOUNT_RESTRICTED`
- `POST /auth/recover`
  - Body: `{ username, recoveryKey, newPassword }`
  - `200`: `{ user, recoveryKey (rotated), accessToken, refreshToken }`
- `POST /auth/refresh`
  - Body: `{ refreshToken }` -> `200 { user, accessToken, refreshToken }`
- `POST /auth/logout`
  - Body: `{ refreshToken }` -> `200 { ok: true }`

### Users (`/api/v1/users`) — Bearer Auth Required
- `GET /users/me` -> `200 { user }`
- `PATCH /users/me` / `PUT /users/me` -> `403 PROFILE_IMMUTABLE`
- `DELETE /users/me` — Body: `{ password }` -> `200 { deleted: true }`

### Media (`/api/v1/media`) — Bearer Auth Required
- `POST /media/presign-upload`
  - Body: `{ scope ("stranger_temp"|"friend_perm"), pairId?, friendshipId?, mimeType ("image/jpeg"|"image/png"|"image/webp"), sizeBytes (1..5242880) }`
  - `201`: `{ mediaId, scope, expiresAt, uploadSpec }`
- `POST /media/confirm`
  - Body: `{ mediaId }` -> `200 { mediaId, status: "uploaded", viewUrl }`
- `GET /media/:mediaId/view-url` -> `200 { mediaId, viewUrl }` (denied with `403`/`410` after stranger pair ends or expires)

### Friends (`/api/v1/friends`) — Bearer Auth Required
- `GET /friends` -> `200 { friends: [{ friendshipId, activatedAt, friend: { id, username, age, sex, online }, lastMessage }] }`
- `GET /friends/:friendshipId/messages?limit=50&before=<iso>` -> `200 { messages }`
- `POST /friends/:friendshipId/messages` — Body: `{ type ("text"|"image"), text?, mediaId? }` -> `201 { messageId, ... }`
- `DELETE /friends/:friendshipId` -> `200 { removed: true, friendshipId, partnerId }`

### Safety (`/api/v1/safety`) — Bearer Auth Required
- `POST /safety/block` — Body: `{ targetUserId?, pairId? }` -> `200 { blocked: true }`
- `DELETE /safety/block/:blockedId` -> `200 { unblocked: true, blockedId }`
- `POST /safety/report` — Body: `{ targetUserId?, pairId?, friendshipId?, reason, details? }` -> `201 { reportId, status, autoSuspended, createdAt }`

### Live Stats (`/api/v1/stats`) — Bearer Auth Required
- `GET /stats` -> `200 { onlineUnmatchedFemales, onlineUnmatchedMales, activePairs }`

---

## 2. Socket.IO Events
Handshake Auth: `io(url, { auth: { token: accessToken }, transports: ['websocket'] })`

### Client -> Server (all support ack `(res) => void`)
- `queue:join` -> ack `{ ok, status: 'matched'|'searching'|'already_paired', pairId? }`
- `queue:leave` -> ack `{ ok, left }`
- `pair:skip` `{ pairId? }` -> ack `{ ok, skipped, pairId? }`
- `chat:send` `{ pairId, clientMsgId?, type: 'text'|'image', text?, mediaId? }` -> ack `{ ok, messageId, clientMsgId, sentAt }`
- `friend:request:send` `{ pairId }` -> ack `{ ok, request }`
- `friend:request:respond` `{ requestId, decision: 'accept'|'reject' }` -> ack `{ ok, status, friendshipId? }`
- `friend:chat:send` `{ friendshipId, clientMsgId?, type: 'text'|'image', text?, mediaId? }` -> ack `{ ok, message }`

### Server -> Client
- `stats:update` `{ onlineUnmatchedFemales, onlineUnmatchedMales, activePairs }`
- `queue:searching` `{ status: 'searching' }`
- `match:found` `{ pairId, startedAt, partner: { username, age, sex } }`
- `pair:resumed` `{ pairId, messages }`
- `pair:ended` `{ pairId, reason: 'skipped'|'partner_disconnected'|'blocked'|'ended', autoRequeued }`
- `chat:message` `{ messageId, clientMsgId, pairId, senderUsername, type, text?, mediaId?, viewUrl?, sentAt }`
- `friend:request:received` `{ requestId, pairId, from: { username, age, sex }, createdAt }`
- `friend:request:updated` `{ requestId, pairId, senderId, receiverId, status, friendshipId, activatedAt }`
- `friend:message` `{ messageId, friendshipId, senderId, type, text?, mediaId?, viewUrl?, sentAt }`
- `friend:presence` `{ friendId, online }`
