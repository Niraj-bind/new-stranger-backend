import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { createTestDb } from './helpers/testDb.js';
import { createApp } from '../src/app.js';
import { resetEnvCache } from '../src/config/env.js';

describe('Authentication & Profile Module', () => {
  let app;
  let pool;

  beforeEach(async () => {
    process.env.DATABASE_URL = 'postgresql://test:test@localhost:5432/test';
    process.env.REDIS_URL = 'redis://localhost:6379';
    process.env.JWT_ACCESS_SECRET = 'a'.repeat(64);
    process.env.JWT_REFRESH_SECRET = 'b'.repeat(64);
    process.env.MIN_AGE = '18';
    resetEnvCache();

    ({ pool } = await createTestDb());
    ({ app } = createApp({ db: pool }));
  });

  it('registers a valid 18+ user, generates unique alphanumeric username, and blocks profile editing', async () => {
    const res = await request(app).post('/api/v1/auth/register').send({
      name: 'Aarav Sharma',
      age: 22,
      sex: 'male',
      password: 'StrongPassword123!',
    });

    expect(res.status).toBe(201);
    expect(res.body.user.username).toMatch(/^[a-z0-9]+$/);
    expect(res.body.user.name).toBe('Aarav Sharma');
    expect(res.body.user.age).toBe(22);
    expect(res.body.user.sex).toBe('male');
    expect(res.body.recoveryKey).toBeTruthy();
    expect(res.body.accessToken).toBeTruthy();
    expect(res.body.refreshToken).toBeTruthy();

    // Immutable profile check
    const patchRes = await request(app)
      .patch('/api/v1/users/me')
      .set('Authorization', `Bearer ${res.body.accessToken}`)
      .send({ sex: 'female', age: 25 });
    expect(patchRes.status).toBe(403);
    expect(patchRes.body.error.code).toBe('PROFILE_IMMUTABLE');

    const meRes = await request(app)
      .get('/api/v1/users/me')
      .set('Authorization', `Bearer ${res.body.accessToken}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body.user.username).toBe(res.body.user.username);
  });

  it('rejects minors under 18 and invalid sex values', async () => {
    const minorRes = await request(app).post('/api/v1/auth/register').send({
      name: 'Young User',
      age: 17,
      sex: 'female',
      password: 'StrongPassword123!',
    });
    expect(minorRes.status).toBe(400);
    expect(minorRes.body.error.code).toBe('AGE_NOT_ELIGIBLE');

    const invalidSexRes = await request(app).post('/api/v1/auth/register').send({
      name: 'Alex',
      age: 21,
      sex: 'other',
      password: 'StrongPassword123!',
    });
    expect(invalidSexRes.status).toBe(400);
  });

  it('guarantees unique permanent usernames across identical names', async () => {
    const usernames = new Set();
    for (let i = 0; i < 6; i += 1) {
      const res = await request(app).post('/api/v1/auth/register').send({
        name: 'Diya',
        age: 21,
        sex: 'female',
        password: 'StrongPassword123!',
      });
      expect(res.status).toBe(201);
      usernames.add(res.body.user.username);
    }
    expect(usernames.size).toBe(6);
  });

  it('supports login, account recovery with key rotation, token refresh, and account deletion', async () => {
    const reg = await request(app).post('/api/v1/auth/register').send({
      name: 'Priya',
      age: 24,
      sex: 'female',
      password: 'OldPassword123!',
    });
    const { username } = reg.body.user;
    const { recoveryKey } = reg.body;

    // Login
    const loginRes = await request(app).post('/api/v1/auth/login').send({
      username,
      password: 'OldPassword123!',
    });
    expect(loginRes.status).toBe(200);

    // Recover using recovery key
    const recoverRes = await request(app).post('/api/v1/auth/recover').send({
      username,
      recoveryKey,
      newPassword: 'NewPassword456!',
    });
    expect(recoverRes.status).toBe(200);
    expect(recoverRes.body.recoveryKey).not.toBe(recoveryKey);

    // Old password must fail now
    const oldLogin = await request(app).post('/api/v1/auth/login').send({
      username,
      password: 'OldPassword123!',
    });
    expect(oldLogin.status).toBe(401);

    // Refresh token rotation
    const refreshRes = await request(app).post('/api/v1/auth/refresh').send({
      refreshToken: recoverRes.body.refreshToken,
    });
    expect(refreshRes.status).toBe(200);
    expect(refreshRes.body.accessToken).toBeTruthy();

    // Account deletion
    const delRes = await request(app)
      .delete('/api/v1/users/me')
      .set('Authorization', `Bearer ${refreshRes.body.accessToken}`)
      .send({ password: 'NewPassword456!' });
    expect(delRes.status).toBe(200);
    expect(delRes.body.deleted).toBe(true);

    // Subsequent profile access fails
    const afterDel = await request(app)
      .get('/api/v1/users/me')
      .set('Authorization', `Bearer ${refreshRes.body.accessToken}`);
    expect(afterDel.status).toBe(401);
  });
});
