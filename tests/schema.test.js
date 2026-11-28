import crypto from 'node:crypto';
import { describe, it, expect, beforeEach } from 'vitest';
import { createTestDb } from './helpers/testDb.js';

describe('PostgreSQL Schema & Privacy Constraints', () => {
  let pool;

  beforeEach(async () => {
    ({ pool } = await createTestDb());
  });

  it('has all required normalized tables and NO stranger message table', async () => {
    const { rows } = await pool.query(`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
    `);
    const names = rows.map((r) => r.table_name);

    expect(names).toEqual(
      expect.arrayContaining([
        'users',
        'refresh_tokens',
        'pairs',
        'friend_requests',
        'friendships',
        'persistent_messages',
        'media_metadata',
        'blocks',
        'reports',
        'moderation_actions',
      ])
    );

    // Strictly verify there is no stranger message table
    expect(names.some((n) => n.includes('stranger') && n.includes('msg'))).toBe(false);
    expect(names.some((n) => n.includes('pair_messages'))).toBe(false);
  });

  it('enforces age >= 18 and sex IN (male, female) at DB level', async () => {
    await expect(
      pool.query(
        `INSERT INTO users (username, name, age, sex, password_hash, recovery_key_hash)
         VALUES ('minor_123', 'Young', 17, 'male', 'h1', 'r1')`
      )
    ).rejects.toThrow();

    await expect(
      pool.query(
        `INSERT INTO users (username, name, age, sex, password_hash, recovery_key_hash)
         VALUES ('other_123', 'Alex', 22, 'other', 'h1', 'r1')`
      )
    ).rejects.toThrow();
  });

  it('enforces unique friendships with canonical ordering and only allows persistent_messages for friendships', async () => {
    const id1 = '00000000-0000-4000-8000-000000000001';
    const id2 = '00000000-0000-4000-8000-000000000002';

    await pool.query(
      `INSERT INTO users (id, username, name, age, sex, password_hash, recovery_key_hash)
       VALUES ($1, 'aarav_a1b2', 'Aarav', 23, 'male', 'h1', 'r1'),
              ($2, 'diya_c3d4', 'Diya', 22, 'female', 'h2', 'r2')`,
      [id1, id2]
    );

    // Reversed order violates chk_friendships_order
    await expect(
      pool.query(
        `INSERT INTO friendships (user_low_id, user_high_id) VALUES ($1, $2)`,
        [id2, id1]
      )
    ).rejects.toThrow();

    const { rows: fRows } = await pool.query(
      `INSERT INTO friendships (user_low_id, user_high_id) VALUES ($1, $2) RETURNING id`,
      [id1, id2]
    );
    const friendshipId = fRows[0].id;

    // Duplicate friendship fails
    await expect(
      pool.query(
        `INSERT INTO friendships (user_low_id, user_high_id) VALUES ($1, $2)`,
        [id1, id2]
      )
    ).rejects.toThrow();

    // Persistent message requires valid friendship FK
    await expect(
      pool.query(
        `INSERT INTO persistent_messages (friendship_id, sender_id, message_type, body)
         VALUES ($1, $2, 'text', 'hello')`,
        [crypto.randomUUID(), id1]
      )
    ).rejects.toThrow();

    const { rows: mRows } = await pool.query(
      `INSERT INTO persistent_messages (friendship_id, sender_id, message_type, body)
       VALUES ($1, $2, 'text', 'Hello friend!') RETURNING id`,
      [friendshipId, id1]
    );
    expect(mRows[0].id).toBeTruthy();
  });
});
