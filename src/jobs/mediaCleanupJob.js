import { getEnv } from '../config/env.js';
import { logger } from '../config/logger.js';

export function startMediaCleanupJob(mediaService) {
  const env = getEnv();
  const intervalMs = env.MEDIA_SWEEP_INTERVAL_MS;

  const timer = setInterval(async () => {
    try {
      const cleaned = await mediaService.sweepExpiredTempMedia();
      if (cleaned > 0) {
        logger.info({ cleaned }, 'Swept expired temporary stranger media');
      }
    } catch (err) {
      logger.error({ err }, 'Media cleanup sweep failed');
    }
  }, intervalMs);

  timer.unref();
  return () => clearInterval(timer);
}
