import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import { query, withTx } from '../../config/db.js';
import { AppError } from '../../common/errors.js';

export function signToken({ id, role, email, restaurantId }) {
  const payload = { sub: id, role, email };
  if (restaurantId) payload.restaurantId = restaurantId;
  return jwt.sign(payload, env.JWT_SECRET, { expiresIn: env.JWT_EXPIRES_IN });
}

export function verifyToken(token) {
  try {
    const decoded = jwt.verify(token, env.JWT_SECRET);
    return {
      id: decoded.sub,
      role: decoded.role,
      email: decoded.email,
      restaurantId: decoded.restaurantId || null,
    };
  } catch {
    throw new AppError(401, 'UNAUTHORIZED', 'Invalid or expired authentication token');
  }
}

export async function registerUser({
  name,
  email,
  password,
  role,
  lat,
  lng,
  capacity = 2,
  restaurant_name,
}) {
  const passwordHash = await bcrypt.hash(password, 10);

  return withTx(async (client) => {
    const existing = await client.query('SELECT id FROM users WHERE email = $1', [email]);
    if (existing.rowCount > 0) {
      throw new AppError(409, 'EMAIL_EXISTS', 'A user with this email already exists');
    }

    const userRes = await client.query(
      `INSERT INTO users (name, email, password_hash, role, default_lat, default_lng)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, name, email, role, created_at`,
      [name, email, passwordHash, role, lat ?? null, lng ?? null]
    );
    const user = userRes.rows[0];

    let restaurantId = null;
    if (role === 'rider') {
      await client.query(
        'INSERT INTO riders (id, capacity) VALUES ($1, $2)',
        [user.id, capacity]
      );
    } else if (role === 'restaurant') {
      const restRes = await client.query(
        `INSERT INTO restaurants (id, owner_user_id, name, lat, lng)
         VALUES ($1, $1, $2, $3, $4)
         RETURNING id`,
        [user.id, restaurant_name || name, lat ?? 12.9716, lng ?? 77.5946]
      );
      restaurantId = restRes.rows[0].id;
    }

    const token = signToken({ id: user.id, role: user.role, email: user.email, restaurantId });
    return { user, token, ...(restaurantId ? { restaurant_id: restaurantId } : {}) };
  });
}

export async function loginUser({ email, password }) {
  const res = await query(
    'SELECT id, name, email, role, password_hash FROM users WHERE email = $1',
    [email]
  );
  if (res.rowCount === 0) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }

  const user = res.rows[0];
  const valid = await bcrypt.compare(password, user.password_hash);
  if (!valid) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }

  let restaurantId = null;
  if (user.role === 'restaurant') {
    const restRes = await query('SELECT id FROM restaurants WHERE owner_user_id = $1 LIMIT 1', [
      user.id,
    ]);
    restaurantId = restRes.rows[0]?.id || null;
  }

  const token = signToken({ id: user.id, role: user.role, email: user.email, restaurantId });
  return {
    user: { id: user.id, name: user.name, email: user.email, role: user.role },
    token,
  };
}
