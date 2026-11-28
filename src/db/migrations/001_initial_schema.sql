-- NEW STRANGER: Initial Normalized PostgreSQL Schema
-- CRITICAL PRIVACY RULE: There is NO table for stranger-to-stranger messages.
-- Only mutual-friend messages (persistent_messages) are persisted.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version VARCHAR(128) PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 1. Users (no email/phone stored; immutable public profile after registration)
CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  username VARCHAR(32) NOT NULL UNIQUE,
  name VARCHAR(60) NOT NULL,
  age SMALLINT NOT NULL CHECK (age >= 18 AND age <= 120),
  sex VARCHAR(10) NOT NULL CHECK (sex IN ('male', 'female')),
  password_hash TEXT NOT NULL,
  recovery_key_hash TEXT NOT NULL,
  account_status VARCHAR(20) NOT NULL DEFAULT 'active'
    CHECK (account_status IN ('active', 'suspended', 'banned', 'deleted')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_users_status ON users (account_status);
CREATE INDEX IF NOT EXISTS idx_users_sex_status ON users (sex, account_status);

-- 2. Refresh Tokens (hashed opaque JWT/token identifiers for rotation & revocation)
CREATE TABLE IF NOT EXISTS refresh_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user ON refresh_tokens (user_id, revoked_at);

-- 3. Pairs (lifecycle audit only — zero message content)
CREATE TABLE IF NOT EXISTS pairs (
  id UUID PRIMARY KEY,
  male_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  female_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'ended')),
  ended_reason VARCHAR(32),
  ended_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ,
  CONSTRAINT chk_pairs_distinct_users CHECK (male_user_id <> female_user_id)
);

CREATE INDEX IF NOT EXISTS idx_pairs_male_status ON pairs (male_user_id, status);
CREATE INDEX IF NOT EXISTS idx_pairs_female_status ON pairs (female_user_id, status);
CREATE INDEX IF NOT EXISTS idx_pairs_status_started ON pairs (status, started_at DESC);

-- 4. Friend Requests (mutual acceptance workflow during active pair)
CREATE TABLE IF NOT EXISTS friend_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pair_id UUID NOT NULL REFERENCES pairs(id) ON DELETE CASCADE,
  sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  receiver_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status VARCHAR(20) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'rejected', 'cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  responded_at TIMESTAMPTZ,
  CONSTRAINT chk_friend_requests_distinct CHECK (sender_id <> receiver_id)
);

-- Prevent duplicate active requests in a pair from the same sender
CREATE UNIQUE INDEX IF NOT EXISTS uq_friend_req_pair_sender
  ON friend_requests (pair_id, sender_id)
  WHERE status IN ('pending', 'accepted');

CREATE INDEX IF NOT EXISTS idx_friend_requests_receiver_status
  ON friend_requests (receiver_id, status, created_at DESC);

-- 5. Friendships (canonical ordering user_low_id < user_high_id prevents conflicting pairs)
CREATE TABLE IF NOT EXISTS friendships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_low_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_high_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  origin_pair_id UUID REFERENCES pairs(id) ON DELETE SET NULL,
  activated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_friendships_order CHECK (user_low_id < user_high_id),
  CONSTRAINT uq_friendships_pair UNIQUE (user_low_id, user_high_id)
);

CREATE INDEX IF NOT EXISTS idx_friendships_low ON friendships (user_low_id);
CREATE INDEX IF NOT EXISTS idx_friendships_high ON friendships (user_high_id);

-- 6. Media Metadata (tracks both temporary stranger photos and permanent friend photos)
CREATE TABLE IF NOT EXISTS media_metadata (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  uploader_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope VARCHAR(20) NOT NULL CHECK (scope IN ('stranger_temp', 'friend_perm')),
  pair_id UUID REFERENCES pairs(id) ON DELETE SET NULL,
  friendship_id UUID REFERENCES friendships(id) ON DELETE CASCADE,
  provider VARCHAR(20) NOT NULL CHECK (provider IN ('s3', 'cloudinary')),
  storage_key TEXT NOT NULL UNIQUE,
  mime_type VARCHAR(64) NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 5242880),
  status VARCHAR(20) NOT NULL DEFAULT 'pending_upload'
    CHECK (status IN ('pending_upload', 'uploaded', 'deleting', 'deleted', 'failed')),
  expires_at TIMESTAMPTZ,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_media_scope_target CHECK (
    (scope = 'stranger_temp' AND pair_id IS NOT NULL AND expires_at IS NOT NULL) OR
    (scope = 'friend_perm' AND friendship_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_media_temp_cleanup
  ON media_metadata (scope, status, expires_at)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_media_pair ON media_metadata (pair_id)
  WHERE pair_id IS NOT NULL;

-- 7. Persistent Messages (FRIENDS ONLY — messages sent strictly after friendship activation)
CREATE TABLE IF NOT EXISTS persistent_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  friendship_id UUID NOT NULL REFERENCES friendships(id) ON DELETE CASCADE,
  sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message_type VARCHAR(16) NOT NULL CHECK (message_type IN ('text', 'image')),
  body TEXT,
  media_id UUID REFERENCES media_metadata(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_persistent_msg_payload CHECK (
    (message_type = 'text' AND body IS NOT NULL AND char_length(body) > 0 AND char_length(body) <= 2000) OR
    (message_type = 'image' AND media_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_persistent_msgs_friendship_created
  ON persistent_messages (friendship_id, created_at DESC);

-- 8. Blocks
CREATE TABLE IF NOT EXISTS blocks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  blocker_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_blocks_distinct CHECK (blocker_id <> blocked_id),
  CONSTRAINT uq_blocks_pair UNIQUE (blocker_id, blocked_id)
);

CREATE INDEX IF NOT EXISTS idx_blocks_blocker ON blocks (blocker_id);
CREATE INDEX IF NOT EXISTS idx_blocks_blocked ON blocks (blocked_id);

-- 9. Reports
CREATE TABLE IF NOT EXISTS reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  reporter_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reported_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pair_id UUID REFERENCES pairs(id) ON DELETE SET NULL,
  friendship_id UUID REFERENCES friendships(id) ON DELETE SET NULL,
  reason VARCHAR(40) NOT NULL
    CHECK (reason IN ('harassment', 'underage_suspected', 'explicit_abuse', 'spam', 'scam', 'other')),
  details VARCHAR(500),
  status VARCHAR(20) NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'reviewing', 'resolved', 'dismissed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_reports_distinct CHECK (reporter_id <> reported_id)
);

CREATE INDEX IF NOT EXISTS idx_reports_status_created ON reports (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_reports_reported ON reports (reported_id);

-- 10. Moderation Actions
CREATE TABLE IF NOT EXISTS moderation_actions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  target_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  report_id UUID REFERENCES reports(id) ON DELETE SET NULL,
  action_type VARCHAR(30) NOT NULL
    CHECK (action_type IN ('warning', 'temp_suspend', 'permanent_ban', 'unban')),
  reason VARCHAR(300) NOT NULL,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_moderation_target ON moderation_actions (target_user_id, created_at DESC);
