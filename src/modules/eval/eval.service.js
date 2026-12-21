import crypto from 'node:crypto';
import { withTx } from '../../config/db.js';
import { redis, REDIS_KEYS } from '../../config/redis.js';
import { env } from '../../config/env.js';
import { signToken } from '../auth/auth.service.js';

// ~100m-500m small jitter around `near` so actors are spread realistically in the city
function jitterCoord(base, maxDeltaDeg = 0.005) {
  return Number((base + (Math.random() * 2 - 1) * maxDeltaDeg).toFixed(6));
}

export async function seedEvalActors({
  riders: riderCount = 0,
  restaurants: restaurantCount = 0,
  customers: customerCount = 0,
  near = { lat: 12.9716, lng: 77.5946 },
  rider_capacity = 2,
}) {
  const batchTag = crypto.randomBytes(4).toString('hex');
  // Pre-hashed dummy password for eval actors (they authenticate via returned JWT tokens)
  const dummyHash = '$2a$04$evalactorsdummyhashnotusedforpasswordlogin000000000000';

  const result = await withTx(async (client) => {
    const riders = [];
    const restaurants = [];
    const customers = [];

    for (let i = 0; i < riderCount; i++) {
      const id = crypto.randomUUID();
      const email = `eval-rider-${batchTag}-${i}@tomato.test`;
      const lat = jitterCoord(near.lat, 0.004);
      const lng = jitterCoord(near.lng, 0.004);

      await client.query(
        `INSERT INTO users (id, role, name, email, password_hash, default_lat, default_lng)
         VALUES ($1, 'rider', $2, $3, $4, $5, $6)`,
        [id, `Eval Rider ${i + 1}`, email, dummyHash, lat, lng]
      );
      await client.query(
        `INSERT INTO riders (id, capacity, active_order_count)
         VALUES ($1, $2, 0)`,
        [id, rider_capacity]
      );

      const token = signToken({ id, role: 'rider', email });
      riders.push({ id, token, capacity: rider_capacity, _lat: lat, _lng: lng });
    }

    for (let i = 0; i < restaurantCount; i++) {
      const id = crypto.randomUUID();
      const email = `eval-restaurant-${batchTag}-${i}@tomato.test`;
      const lat = jitterCoord(near.lat, 0.003);
      const lng = jitterCoord(near.lng, 0.003);

      await client.query(
        `INSERT INTO users (id, role, name, email, password_hash, default_lat, default_lng)
         VALUES ($1, 'restaurant', $2, $3, $4, $5, $6)`,
        [id, `Eval Restaurant ${i + 1}`, email, dummyHash, lat, lng]
      );
      await client.query(
        `INSERT INTO restaurants (id, owner_user_id, name, lat, lng)
         VALUES ($1, $1, $2, $3, $4)`,
        [id, `Eval Restaurant ${i + 1}`, lat, lng]
      );

      const token = signToken({ id, role: 'restaurant', email, restaurantId: id });
      restaurants.push({ id, token });
    }

    for (let i = 0; i < customerCount; i++) {
      const id = crypto.randomUUID();
      const email = `eval-customer-${batchTag}-${i}@tomato.test`;
      const lat = jitterCoord(near.lat, 0.005);
      const lng = jitterCoord(near.lng, 0.005);

      await client.query(
        `INSERT INTO users (id, role, name, email, password_hash, default_lat, default_lng)
         VALUES ($1, 'customer', $2, $3, $4, $5, $6)`,
        [id, `Eval Customer ${i + 1}`, email, dummyHash, lat, lng]
      );

      const token = signToken({ id, role: 'customer', email });
      customers.push({ id, token });
    }

    return { riders, restaurants, customers };
  });

  // Seed seeded riders into Redis GEO + online TTL so they are immediately online and dispatchable
  if (result.riders.length > 0) {
    const nowMs = Date.now();
    const pipeline = redis.pipeline();
    for (const r of result.riders) {
      pipeline.geoadd(REDIS_KEYS.RIDERS_GEO, r._lng, r._lat, r.id);
      pipeline.set(
        REDIS_KEYS.riderOnline(r.id),
        JSON.stringify({ lat: r._lat, lng: r._lng, speedKmh: 25, updatedAt: nowMs }),
        'EX',
        env.RIDER_OFFLINE_SECONDS
      );
      pipeline.zadd(REDIS_KEYS.RIDERS_LAST_SEEN, nowMs, r.id);
    }
    await pipeline.exec();
  }

  return {
    riders: result.riders.map(({ id, token, capacity }) => ({ id, token, capacity })),
    restaurants: result.restaurants,
    customers: result.customers,
  };
}
