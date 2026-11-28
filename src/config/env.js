import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config({ path: new URL('../../../.env', import.meta.url).pathname });
dotenv.config();

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  CORS_ORIGIN: z.string().default('*'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  REDIS_URL: z.string().min(1, 'REDIS_URL is required'),
  JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be at least 32 chars'),
  JWT_REFRESH_SECRET: z.string().min(32, 'JWT_REFRESH_SECRET must be at least 32 chars'),
  JWT_ACCESS_EXPIRES_IN: z.string().default('15m'),
  JWT_REFRESH_EXPIRES_IN: z.string().default('30d'),
  STORAGE_PROVIDER: z.enum(['s3', 'cloudinary']).default('s3'),
  S3_REGION: z.string().default('auto'),
  S3_ENDPOINT: z.string().optional().default(''),
  S3_BUCKET: z.string().default('new-stranger-media'),
  S3_ACCESS_KEY_ID: z.string().optional().default(''),
  S3_SECRET_ACCESS_KEY: z.string().optional().default(''),
  S3_FORCE_PATH_STYLE: z
    .string()
    .optional()
    .transform((v) => v === 'true')
    .default('true'),
  CLOUDINARY_CLOUD_NAME: z.string().optional().default(''),
  CLOUDINARY_API_KEY: z.string().optional().default(''),
  CLOUDINARY_API_SECRET: z.string().optional().default(''),
  MIN_AGE: z.coerce.number().int().min(18).default(18),
  RECENT_PAIR_TTL_SECONDS: z.coerce.number().int().min(10).default(120),
  EPHEMERAL_MSG_TTL_SECONDS: z.coerce.number().int().min(30).default(300),
  EPHEMERAL_MSG_MAX_COUNT: z.coerce.number().int().min(1).max(100).default(50),
  TEMP_MEDIA_TTL_SECONDS: z.coerce.number().int().min(60).default(300),
  MEDIA_SWEEP_INTERVAL_MS: z.coerce.number().int().min(5000).default(60000),
});

let cachedEnv = null;

/**
 * Loads and validates environment variables once per process.
 * Fails fast in production if required secrets are missing or insecure.
 */
export function getEnv(overrides = {}) {
  if (cachedEnv && Object.keys(overrides).length === 0) {
    return cachedEnv;
  }

  const raw = { ...process.env, ...overrides };
  const parsed = envSchema.safeParse(raw);

  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  if (Object.keys(overrides).length === 0) {
    cachedEnv = parsed.data;
  }
  return parsed.data;
}

export function resetEnvCache() {
  cachedEnv = null;
}
