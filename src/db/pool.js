import pg from 'pg';
import { getEnv } from '../config/env.js';
import { logger } from '../config/logger.js';

const { Pool } = pg;

export function createPool(connectionString) {
  const isProd = process.env.NODE_ENV === 'production';
  const pool = new Pool({
    connectionString,
    max: 20,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
    ssl: isProd ? { rejectUnauthorized: false } : false,
  });

  pool.on('error', (err) => {
    logger.error({ err }, 'Unexpected PostgreSQL pool error');
  });

  return pool;
}

let defaultPool = null;

export function getPool() {
  if (!defaultPool) {
    const env = getEnv();
    defaultPool = createPool(env.DATABASE_URL);
  }
  return defaultPool;
}
