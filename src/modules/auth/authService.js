import crypto from 'node:crypto';
import argon2 from 'argon2';
import { AppError } from '../../utils/errors.js';
import { getEnv } from '../../config/env.js';
import {
  hashToken,
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
} from './authTokens.js';

const ALPHANUM = 'abcdefghijklmnopqrstuvwxyz0123456789';
const RECOVERY_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/**
 * Generates a pure alphanumeric username derived from the user's name + random suffix.
 * Example: "Aarav Sharma" -> "aaravsh9k4m2p"
 */
export function generateCandidateUsername(name) {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 12);
  const prefix = cleaned.length >= 3 ? cleaned : `${cleaned}user`.slice(0, 6);

  let suffix = '';
  const bytes = crypto.randomBytes(6);
  for (let i = 0; i < 6; i += 1) {
    suffix += ALPHANUM[bytes[i] % ALPHANUM.length];
  }
  return `${prefix}${suffix}`;
}

/**
 * Generates a high-entropy 24-character recovery key formatted in 6 groups of 4.
 * Shown once at registration/recovery; stored only as Argon2id hash.
 */
export function generateRecoveryKey() {
  const bytes = crypto.randomBytes(24);
  let raw = '';
  for (let i = 0; i < 24; i += 1) {
    raw += RECOVERY_CHARS[bytes[i] % RECOVERY_CHARS.length];
  }
  return raw.match(/.{1,4}/g).join('-');
}

function normalizeRecoveryKey(key) {
  return key.replace(/[\s-]/g, '').toUpperCase();
}

async function hashSecret(plain) {
  return argon2.hash(plain, {
    type: argon2.argon2id,
    memoryCost: 19456,
    timeCost: 2,
    parallelism: 1,
  });
}

async function verifySecret(hash, plain) {
  return argon2.verify(hash, plain);
}

export function createAuthService(db) {
  async function issueSession(user) {
    const tokenId = crypto.randomUUID();
    const accessToken = signAccessToken(user);
    const refreshToken = signRefreshToken(user, tokenId);
    const tokenHash = hashToken(refreshToken);
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    await db.query(
      `INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at)
       VALUES ($1, $2, $3, $4)`,
      [tokenId, user.id, tokenHash, expiresAt]
    );

    return { accessToken, refreshToken };
  }

  async function register({ name, age, sex, password }) {
    const env = getEnv();
    if (age < env.MIN_AGE || age > 120) {
      throw new AppError(
        400,
        'AGE_NOT_ELIGIBLE',
        `You must be at least ${env.MIN_AGE} years old to register`
      );
    }

    const passwordHash = await hashSecret(password);
    const recoveryKey = generateRecoveryKey();
    const recoveryKeyHash = await hashSecret(normalizeRecoveryKey(recoveryKey));

    let createdUser = null;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const username = generateCandidateUsername(name);
      try {
        const { rows } = await db.query(
          `INSERT INTO users (username, name, age, sex, password_hash, recovery_key_hash)
           VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING id, username, name, age, sex, account_status, created_at`,
          [username, name.trim(), age, sex, passwordHash, recoveryKeyHash]
        );
        createdUser = rows[0];
        break;
      } catch (err) {
        if (err.code === '23505') {
          continue; // username collision, retry
        }
        throw err;
      }
    }

    if (!createdUser) {
      throw new AppError(
        503,
        'USERNAME_GENERATION_FAILED',
        'Could not allocate a unique username, please retry'
      );
    }

    const tokens = await issueSession(createdUser);

    return {
      user: {
        id: createdUser.id,
        username: createdUser.username,
        name: createdUser.name,
        age: createdUser.age,
        sex: createdUser.sex,
        createdAt: createdUser.created_at,
      },
      recoveryKey,
      ...tokens,
    };
  }

  async function login({ username, password }) {
    const cleanUsername = username.trim().toLowerCase();
    const { rows } = await db.query(
      `SELECT id, username, name, age, sex, password_hash, account_status, created_at
       FROM users
       WHERE username = $1`,
      [cleanUsername]
    );

    if (rows.length === 0) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid username or password');
    }

    const user = rows[0];
    if (user.account_status !== 'active') {
      throw new AppError(
        403,
        'ACCOUNT_RESTRICTED',
        `Account is ${user.account_status}`
      );
    }

    const valid = await verifySecret(user.password_hash, password);
    if (!valid) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid username or password');
    }

    const tokens = await issueSession(user);

    return {
      user: {
        id: user.id,
        username: user.username,
        name: user.name,
        age: user.age,
        sex: user.sex,
        createdAt: user.created_at,
      },
      ...tokens,
    };
  }

  async function recover({ username, recoveryKey, newPassword }) {
    const cleanUsername = username.trim().toLowerCase();
    const { rows } = await db.query(
      `SELECT id, username, name, age, sex, recovery_key_hash, account_status, created_at
       FROM users
       WHERE username = $1`,
      [cleanUsername]
    );

    if (rows.length === 0) {
      throw new AppError(401, 'INVALID_RECOVERY', 'Invalid username or recovery key');
    }

    const user = rows[0];
    if (user.account_status !== 'active') {
      throw new AppError(
        403,
        'ACCOUNT_RESTRICTED',
        `Account is ${user.account_status}`
      );
    }

    const validKey = await verifySecret(
      user.recovery_key_hash,
      normalizeRecoveryKey(recoveryKey)
    );
    if (!validKey) {
      throw new AppError(401, 'INVALID_RECOVERY', 'Invalid username or recovery key');
    }

    const newPasswordHash = await hashSecret(newPassword);
    const nextRecoveryKey = generateRecoveryKey();
    const nextRecoveryKeyHash = await hashSecret(
      normalizeRecoveryKey(nextRecoveryKey)
    );

    await db.query('BEGIN');
    try {
      await db.query(
        `UPDATE users
         SET password_hash = $1, recovery_key_hash = $2
         WHERE id = $3`,
        [newPasswordHash, nextRecoveryKeyHash, user.id]
      );
      await db.query(
        `UPDATE refresh_tokens
         SET revoked_at = NOW()
         WHERE user_id = $1 AND revoked_at IS NULL`,
        [user.id]
      );
      await db.query('COMMIT');
    } catch (err) {
      await db.query('ROLLBACK');
      throw err;
    }

    const tokens = await issueSession(user);
    return {
      user: {
        id: user.id,
        username: user.username,
        name: user.name,
        age: user.age,
        sex: user.sex,
        createdAt: user.created_at,
      },
      recoveryKey: nextRecoveryKey,
      ...tokens,
    };
  }

  async function refresh({ refreshToken }) {
    let payload;
    try {
      payload = verifyRefreshToken(refreshToken);
    } catch {
      throw new AppError(401, 'INVALID_REFRESH_TOKEN', 'Invalid or expired refresh token');
    }

    const tokenHash = hashToken(refreshToken);
    const { rows } = await db.query(
      `SELECT rt.id AS token_id, rt.user_id, rt.revoked_at, rt.expires_at,
              u.id, u.username, u.name, u.age, u.sex, u.account_status, u.created_at
       FROM refresh_tokens rt
       JOIN users u ON u.id = rt.user_id
       WHERE rt.token_hash = $1`,
      [tokenHash]
    );

    if (rows.length === 0) {
      throw new AppError(401, 'INVALID_REFRESH_TOKEN', 'Refresh token not recognized');
    }

    const row = rows[0];
    if (row.revoked_at || new Date(row.expires_at) <= new Date()) {
      throw new AppError(401, 'INVALID_REFRESH_TOKEN', 'Refresh token revoked or expired');
    }

    if (row.account_status !== 'active') {
      throw new AppError(403, 'ACCOUNT_RESTRICTED', `Account is ${row.account_status}`);
    }

    await db.query(
      `UPDATE refresh_tokens SET revoked_at = NOW() WHERE id = $1`,
      [row.token_id]
    );

    const tokens = await issueSession(row);
    return {
      user: {
        id: row.id,
        username: row.username,
        name: row.name,
        age: row.age,
        sex: row.sex,
        createdAt: row.created_at,
      },
      ...tokens,
    };
  }

  async function logout({ refreshToken }) {
    if (!refreshToken) return { ok: true };
    const tokenHash = hashToken(refreshToken);
    await db.query(
      `UPDATE refresh_tokens SET revoked_at = NOW()
       WHERE token_hash = $1 AND revoked_at IS NULL`,
      [tokenHash]
    );
    return { ok: true };
  }

  return { register, login, recover, refresh, logout };
}
