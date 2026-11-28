import pino from 'pino';

/**
 * Privacy-enforced logger.
 * Explicitly redacts message bodies, captions, image URLs, signed URLs,
 * passwords, recovery keys, and authorization tokens so transient stranger
 * data or credentials can never leak into stdout/log aggregators.
 */
export const logger = pino({
  level: process.env.LOG_LEVEL || (process.env.NODE_ENV === 'test' ? 'silent' : 'info'),
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      '*.password',
      '*.passwordHash',
      '*.recoveryKey',
      '*.recoveryKeyHash',
      '*.refreshToken',
      '*.accessToken',
      '*.text',
      '*.body',
      '*.caption',
      '*.signedUrl',
      '*.viewUrl',
      '*.uploadUrl',
      '*.imageUrl',
    ],
    censor: '[REDACTED]',
  },
});
