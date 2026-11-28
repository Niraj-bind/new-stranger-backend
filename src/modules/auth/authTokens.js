import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { getEnv } from '../../config/env.js';

export function signAccessToken(user) {
  const env = getEnv();
  return jwt.sign(
    {
      sub: user.id,
      username: user.username,
      sex: user.sex,
      type: 'access',
    },
    env.JWT_ACCESS_SECRET,
    { expiresIn: env.JWT_ACCESS_EXPIRES_IN }
  );
}

export function signRefreshToken(user, tokenId) {
  const env = getEnv();
  return jwt.sign(
    {
      sub: user.id,
      jti: tokenId,
      type: 'refresh',
    },
    env.JWT_REFRESH_SECRET,
    { expiresIn: env.JWT_REFRESH_EXPIRES_IN }
  );
}

export function verifyAccessToken(token) {
  const env = getEnv();
  const payload = jwt.verify(token, env.JWT_ACCESS_SECRET);
  if (payload.type !== 'access' || !payload.sub) {
    throw new Error('Invalid access token type');
  }
  return payload;
}

export function verifyRefreshToken(token) {
  const env = getEnv();
  const payload = jwt.verify(token, env.JWT_REFRESH_SECRET);
  if (payload.type !== 'refresh' || !payload.sub || !payload.jti) {
    throw new Error('Invalid refresh token type');
  }
  return payload;
}

export function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}
