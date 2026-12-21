import { AppError } from '../../common/errors.js';
import { verifyToken } from './auth.service.js';

function extractBearerToken(req, allowQueryToken = false) {
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) {
    return header.slice(7).trim();
  }
  if (allowQueryToken && typeof req.query?.token === 'string' && req.query.token.length > 0) {
    return req.query.token.trim();
  }
  return null;
}

export function authenticate({ allowQueryToken = false } = {}) {
  return (req, _res, next) => {
    const token = extractBearerToken(req, allowQueryToken);
    if (!token) {
      return next(new AppError(401, 'UNAUTHORIZED', 'Missing authentication token'));
    }
    try {
      req.user = verifyToken(token);
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

export function requireRole(...allowedRoles) {
  return (req, _res, next) => {
    if (!req.user) {
      return next(new AppError(401, 'UNAUTHORIZED', 'Authentication required'));
    }
    if (!allowedRoles.includes(req.user.role)) {
      return next(
        new AppError(403, 'FORBIDDEN', `Role '${req.user.role}' is not permitted for this action`)
      );
    }
    return next();
  };
}
