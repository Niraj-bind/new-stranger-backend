/**
 * Atomic Redis Lua scripts for NEW STRANGER matching, skipping, and presence cleanup.
 *
 * Keyspace:
 *   online:users                 Hash  userId -> socketId
 *   online:unmatched:male        Set   userIds connected & unmatched (male)
 *   online:unmatched:female      Set   userIds connected & unmatched (female)
 *   queue:male                   List  FIFO searching male userIds
 *   queue:female                 List  FIFO searching female userIds
 *   user:state:<userId>          Hash  { status, sex, pairId, socketId, username, age, updatedAt }
 *   pair:active:<pairId>         Hash  { pairId, maleUserId, femaleUserId, startedAt }
 *   active:pairs                 Set   active pairIds
 *   recent_pair:<minId>:<maxId>  Str   "1" (EX recentPairTtl)
 *   user:blocks:<userId>         Set   blocked userIds
 *   ephem:msgs:<pairId>          List  transient stranger messages (deleted on pair end)
 */

export const MATCH_OR_ENQUEUE_LUA = `
local userId = ARGV[1]
local sex = ARGV[2]
local candidatePairId = ARGV[3]
local nowIso = ARGV[4]
local recentTtl = tonumber(ARGV[5])

local onlineSocket = redis.call('HGET', 'online:users', userId)
if not onlineSocket then
  return cjson.encode({ status = 'offline' })
end

local stateKey = 'user:state:' .. userId
local currentStatus = redis.call('HGET', stateKey, 'status')
local existingPairId = redis.call('HGET', stateKey, 'pairId')

-- Never match an already paired user again
if currentStatus == 'paired' and existingPairId and existingPairId ~= '' then
  if redis.call('EXISTS', 'pair:active:' .. existingPairId) == 1 then
    return cjson.encode({ status = 'already_paired', pairId = existingPairId })
  end
end

local ownQueue = 'queue:' .. sex
local ownUnmatched = 'online:unmatched:' .. sex
local oppSex = (sex == 'male') and 'female' or 'male'
local oppQueue = 'queue:' .. oppSex
local oppUnmatched = 'online:unmatched:' .. oppSex

-- Remove any duplicate entries of caller from own queue before matching/enqueuing
redis.call('LREM', ownQueue, 0, userId)

local skippedCandidates = {}
local matchedId = nil

-- Scan opposite-gender queue only (strict opposite-gender enforcement)
local oppLen = redis.call('LLEN', oppQueue)
for i = 1, oppLen do
  local candId = redis.call('LPOP', oppQueue)
  if not candId then
    break
  end

  if candId ~= userId then
    local candSocket = redis.call('HGET', 'online:users', candId)
    local candStateKey = 'user:state:' .. candId
    local candStatus = redis.call('HGET', candStateKey, 'status')
    local candSex = redis.call('HGET', candStateKey, 'sex')

    if candSocket and candStatus == 'searching' and candSex == oppSex then
      local minId = (userId < candId) and userId or candId
      local maxId = (userId < candId) and candId or userId
      local recentKey = 'recent_pair:' .. minId .. ':' .. maxId
      local isRecent = redis.call('EXISTS', recentKey) == 1
      local isBlockedA = redis.call('SISMEMBER', 'user:blocks:' .. userId, candId) == 1
      local isBlockedB = redis.call('SISMEMBER', 'user:blocks:' .. candId, userId) == 1

      if (not isRecent) and (not isBlockedA) and (not isBlockedB) then
        matchedId = candId
        break
      else
        table.insert(skippedCandidates, candId)
      end
    end
  end
end

-- Push back skipped (still eligible-for-others) candidates in original FIFO order
for _, candId in ipairs(skippedCandidates) do
  redis.call('RPUSH', oppQueue, candId)
end

if matchedId then
  local maleId = (sex == 'male') and userId or matchedId
  local femaleId = (sex == 'female') and userId or matchedId
  local pairKey = 'pair:active:' .. candidatePairId

  redis.call('HSET', pairKey,
    'pairId', candidatePairId,
    'maleUserId', maleId,
    'femaleUserId', femaleId,
    'startedAt', nowIso
  )
  redis.call('SADD', 'active:pairs', candidatePairId)

  redis.call('HSET', stateKey, 'status', 'paired', 'pairId', candidatePairId, 'updatedAt', nowIso)
  redis.call('HSET', 'user:state:' .. matchedId, 'status', 'paired', 'pairId', candidatePairId, 'updatedAt', nowIso)

  redis.call('SREM', ownUnmatched, userId)
  redis.call('SREM', oppUnmatched, matchedId)

  -- Mark recent pair immediately to prevent any duplicate/race rematch
  local minId = (userId < matchedId) and userId or matchedId
  local maxId = (userId < matchedId) and matchedId or userId
  redis.call('SET', 'recent_pair:' .. minId .. ':' .. maxId, '1', 'EX', recentTtl)

  return cjson.encode({
    status = 'matched',
    pairId = candidatePairId,
    partnerId = matchedId,
    maleUserId = maleId,
    femaleUserId = femaleId,
    startedAt = nowIso
  })
end

-- No eligible opposite-gender partner found: enqueue caller honestly
redis.call('HSET', stateKey, 'status', 'searching', 'pairId', '', 'updatedAt', nowIso)
redis.call('SADD', ownUnmatched, userId)
redis.call('RPUSH', ownQueue, userId)

return cjson.encode({ status = 'searching' })
`;

/**
 * Atomic Skip Script:
 * - Ends existing pair immediately and idempotently (simultaneous skips are safe)
 * - Deletes ephemeral stranger message buffer
 * - Sets recent_pair cooldown TTL
 * - Immediately and independently adds BOTH still-connected users to their respective queues
 */
export const SKIP_PAIR_LUA = `
local userId = ARGV[1]
local requestedPairId = ARGV[2]
local nowIso = ARGV[3]
local recentTtl = tonumber(ARGV[4])

local stateKey = 'user:state:' .. userId
local currentPairId = redis.call('HGET', stateKey, 'pairId')

local pairId = requestedPairId
if (not pairId) or pairId == '' then
  pairId = currentPairId
end

if (not pairId) or pairId == '' then
  return cjson.encode({ skipped = false, reason = 'NOT_PAIRED' })
end

-- Verify caller is actually in this pair or pair still active
local pairKey = 'pair:active:' .. pairId
if redis.call('EXISTS', pairKey) == 0 then
  return cjson.encode({ skipped = false, reason = 'ALREADY_ENDED' })
end

local maleId = redis.call('HGET', pairKey, 'maleUserId')
local femaleId = redis.call('HGET', pairKey, 'femaleUserId')

if userId ~= maleId and userId ~= femaleId then
  return cjson.encode({ skipped = false, reason = 'UNAUTHORIZED' })
end

-- Destroy active pair & discard ephemeral messages immediately
redis.call('DEL', pairKey)
redis.call('SREM', 'active:pairs', pairId)
redis.call('DEL', 'ephem:msgs:' .. pairId)

-- Prevent immediate rematch between these two users
local minId = (maleId < femaleId) and maleId or femaleId
local maxId = (maleId < femaleId) and femaleId or maleId
redis.call('SET', 'recent_pair:' .. minId .. ':' .. maxId, '1', 'EX', recentTtl)

-- Independently requeue both participants if they are still connected
local requeued = {}
local participants = { { id = maleId, sex = 'male' }, { id = femaleId, sex = 'female' } }
for _, p in ipairs(participants) do
  local pStateKey = 'user:state:' .. p.id
  local isOnline = redis.call('HEXISTS', 'online:users', p.id) == 1
  if isOnline then
    redis.call('HSET', pStateKey, 'status', 'searching', 'pairId', '', 'updatedAt', nowIso)
    redis.call('SADD', 'online:unmatched:' .. p.sex, p.id)
    redis.call('LREM', 'queue:' .. p.sex, 0, p.id)
    redis.call('RPUSH', 'queue:' .. p.sex, p.id)
    table.insert(requeued, p.id)
  else
    redis.call('HSET', pStateKey, 'status', 'offline', 'pairId', '', 'updatedAt', nowIso)
    redis.call('SREM', 'online:unmatched:' .. p.sex, p.id)
    redis.call('LREM', 'queue:' .. p.sex, 0, p.id)
  end
end

return cjson.encode({
  skipped = true,
  pairId = pairId,
  maleUserId = maleId,
  femaleUserId = femaleId,
  requeued = requeued
})
`;

/**
 * Atomic End Pair Without Requeue (used for block, account deletion, or disconnect).
 */
export const END_PAIR_LUA = `
local userId = ARGV[1]
local pairId = ARGV[2]
local requeuePartner = ARGV[3] == '1'
local nowIso = ARGV[4]
local recentTtl = tonumber(ARGV[5])

local pairKey = 'pair:active:' .. pairId
if redis.call('EXISTS', pairKey) == 0 then
  return cjson.encode({ ended = false, reason = 'ALREADY_ENDED' })
end

local maleId = redis.call('HGET', pairKey, 'maleUserId')
local femaleId = redis.call('HGET', pairKey, 'femaleUserId')

if userId ~= maleId and userId ~= femaleId then
  return cjson.encode({ ended = false, reason = 'UNAUTHORIZED' })
end

redis.call('DEL', pairKey)
redis.call('SREM', 'active:pairs', pairId)
redis.call('DEL', 'ephem:msgs:' .. pairId)

local minId = (maleId < femaleId) and maleId or femaleId
local maxId = (maleId < femaleId) and femaleId or maleId
redis.call('SET', 'recent_pair:' .. minId .. ':' .. maxId, '1', 'EX', recentTtl)

local partnerId = (userId == maleId) and femaleId or maleId
local partnerSex = (userId == maleId) and 'female' or 'male'
local actorSex = (userId == maleId) and 'male' or 'female'

-- Actor moves to idle if online, else offline
if redis.call('HEXISTS', 'online:users', userId) == 1 then
  redis.call('HSET', 'user:state:' .. userId, 'status', 'idle', 'pairId', '', 'updatedAt', nowIso)
  redis.call('SADD', 'online:unmatched:' .. actorSex, userId)
else
  redis.call('HSET', 'user:state:' .. userId, 'status', 'offline', 'pairId', '', 'updatedAt', nowIso)
  redis.call('SREM', 'online:unmatched:' .. actorSex, userId)
end
redis.call('LREM', 'queue:' .. actorSex, 0, userId)

local partnerRequeued = false
if redis.call('HEXISTS', 'online:users', partnerId) == 1 then
  if requeuePartner then
    redis.call('HSET', 'user:state:' .. partnerId, 'status', 'searching', 'pairId', '', 'updatedAt', nowIso)
    redis.call('SADD', 'online:unmatched:' .. partnerSex, partnerId)
    redis.call('LREM', 'queue:' .. partnerSex, 0, partnerId)
    redis.call('RPUSH', 'queue:' .. partnerSex, partnerId)
    partnerRequeued = true
  else
    redis.call('HSET', 'user:state:' .. partnerId, 'status', 'idle', 'pairId', '', 'updatedAt', nowIso)
    redis.call('SADD', 'online:unmatched:' .. partnerSex, partnerId)
    redis.call('LREM', 'queue:' .. partnerSex, 0, partnerId)
  end
else
  redis.call('HSET', 'user:state:' .. partnerId, 'status', 'offline', 'pairId', '', 'updatedAt', nowIso)
  redis.call('SREM', 'online:unmatched:' .. partnerSex, partnerId)
  redis.call('LREM', 'queue:' .. partnerSex, 0, partnerId)
end

return cjson.encode({
  ended = true,
  pairId = pairId,
  maleUserId = maleId,
  femaleUserId = femaleId,
  partnerId = partnerId,
  partnerRequeued = partnerRequeued
})
`;
