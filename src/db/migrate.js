import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPool } from './pool.js';
import { logger } from '../config/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(__dirname, 'migrations');

/**
 * Runs all pending SQL migrations in deterministic filename order.
 * Can be called programmatically in tests or via `npm run migrate`.
 */
export async function runMigrations(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version VARCHAR(128) PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  const files = (await fs.readdir(MIGRATIONS_DIR))
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const { rows: appliedRows } = await db.query(
    'SELECT version FROM schema_migrations'
  );
  const applied = new Set(appliedRows.map((r) => r.version));

  const appliedNow = [];
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = await fs.readFile(path.join(MIGRATIONS_DIR, file), 'utf8');
    await db.query('BEGIN');
    try {
      await db.query(sql);
      await db.query(
        'INSERT INTO schema_migrations (version) VALUES ($1)',
        [file]
      );
      await db.query('COMMIT');
      appliedNow.push(file);
      logger.info({ migration: file }, 'Applied database migration');
    } catch (err) {
      await db.query('ROLLBACK');
      throw err;
    }
  }
  return appliedNow;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const pool = getPool();
  runMigrations(pool)
    .then((applied) => {
      logger.info({ applied }, 'Migrations complete');
      return pool.end();
    })
    .catch((err) => {
      logger.error({ err }, 'Migration failed');
      process.exit(1);
    });
}
