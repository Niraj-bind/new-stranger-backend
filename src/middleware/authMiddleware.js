import { AppError } from '../utils/errors.js';
import { verifyAccessToken } from '../modules/auth/authTokens.js';

/**
 * Authenticates Bearer JWT and verifies the user account is still active in PostgreSQL.
 * Never trusts client-supplied gender or user IDs.
 */
export function createAuthMiddleware(db) {
  return async function requireAuth(req, _res, next) {
    try {
      const header = req.headers.authorization || '';
      if (!header.startsWith('Bearer ')) {
        throw new AppError(401, 'UNAUTHORIZED', 'Missing bearer token');
      }

      const token = header.slice(7).trim();
      const payload = verifyAccessToken(token);

      const { rows } = await db.query(
        `SELECT id, username, name, age, sex, account_status, created_at
         FROM users
         WHERE id = $1`,
        [payload.sub]
      );

      if (rows.length === 0) {
        throw new AppError(401, 'UNAUTHORIZED', 'Account not found');
      }

      const user = rows[0];
      if (user.account_status !== 'active') {
        throw new AppError(
          403,
          'ACCOUNT_RESTRICTED',
          `Account is ${user.account_status}`
        );
      }

      req.user = {
        id: user.id,
        username: user.username,
        name: user.name,
        age: user.age,
        sex: user.sex,
        createdAt: user.created_at,
      };
      return next();
    } catch (err) {
      if (err instanceof AppError) return next(err);
      return next(new AppError(401, 'INVALID_TOKEN', 'Invalid or expired token'));
    }
  };
}
