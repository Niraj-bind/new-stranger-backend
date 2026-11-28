import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { newDb } from 'pg-mem';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_PATH = path.resolve(
  __dirname,
  '../../src/db/migrations/001_initial_schema.sql'
);

/**
 * Creates an isolated PostgreSQL-compatible test database using pg-mem
 * and executes the real SQL migrations.
 */
export async function createTestDb() {
  const mem = newDb({ autoCreateForeignKeyIndices: true });

  mem.public.registerFunction({
    name: 'gen_random_uuid',
    returns: 'uuid',
    implementation: () => crypto.randomUUID(),
    impure: true,
  });

  mem.public.registerFunction({
    name: 'char_length',
    args: ['text'],
    returns: 'int4',
    implementation: (str) => (str == null ? 0 : str.length),
  });

  const rawSql = await fs.readFile(MIGRATION_PATH, 'utf8');
  // pg-mem handles standard DDL; strip CREATE EXTENSION pgcrypto which is PG-server specific
  const sanitizedSql = rawSql.replace(/CREATE EXTENSION IF NOT EXISTS pgcrypto;/gi, '');
  mem.public.none(sanitizedSql);

  const { Pool } = mem.adapters.createPg();
  const pool = new Pool();
  return { pool, mem };
}
