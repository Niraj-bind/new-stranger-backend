import { AppError } from '../utils/errors.js';

/**
 * Validates request body/query/params using a Zod schema.
 */
export function validateBody(schema) {
  return (req, _res, next) => {
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return next(
        new AppError(400, 'VALIDATION_ERROR', 'Invalid request payload', {
          issues: parsed.error.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        })
      );
    }
    req.validatedBody = parsed.data;
    return next();
  };
}
