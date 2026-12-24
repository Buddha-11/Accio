import crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { runMigrations } from '../../src/db/migrate.js';
import { closeDb, query } from '../../src/config/db.js';
import { closeRedis, redis, REDIS_KEYS } from '../../src/config/redis.js';
import { startDispatchWorker } from '../../src/modules/dispatch/dispatch.worker.js';
import { closeDispatchQueue } from '../../src/modules/dispatch/dispatch.queue.js';
import { env } from '../../src/config/env.js';

function signWebhook(rawBody) {
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', env.WEBHOOK_SECRET).update(`${ts}.${rawBody}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('Tomato Backend — Phase 6 Bonus Features', () => {
  let app;
  let worker;

  beforeAll(async () => {
    await runMigrations();
    await redis.del(REDIS_KEYS.RIDERS_GEO, REDIS_KEYS.RIDERS_LAST_SEEN);
    worker = startDispatchWorker();
    app = createApp();
  });

  afterAll(async () => {
    await worker.close();
    await closeDispatchQueue();
    await closeRedis();
    await closeDb();
  });

  async function seedActors({ riders = 2, restaurants = 1, customers = 2, near, rider_capacity = 2 }) {
    const res = await request(app)
      .post('/api/eval/actors')
      .send({ riders, restaurants, customers, near, rider_capacity });
    expect(res.status).toBe(201);
    return res.body;
  }

  async function createReadyOrder({ customer, restaurant, deliveryLat, deliveryLng, total = 250 }) {
    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .send({
        restaurant_id: restaurant.id,
        total,
        delivery_lat: deliveryLat,
        delivery_lng: deliveryLng,
      });
    expect(orderRes.status).toBe(201);
    const orderId = orderRes.body.id;

    const raw = JSON.stringify({
      id: `evt_${crypto.randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: total },
    });
    const payRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhook(raw))
      .send(raw);
    expect(payRes.status).toBe(200);

    const accRes = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'ACCEPTED' });
    expect(accRes.status).toBe(200);

    const readyRes = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'READY' });
    expect(readyRes.status).toBe(200);

    return orderId;
  }

  async function waitForOffer(riders, orderId, timeoutMs = 6000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      for (const r of riders) {
        const res = await request(app)
          .get(`/api/riders/${r.id}/offers`)
          .set('Authorization', `Bearer ${r.token}`);
        const match = res.body?.offers?.find((o) => o.order_id === orderId);
        if (match) return { rider: r, offer: match };
      }
      await sleep(100);
    }
    return null;
  }

  it('Bonus 1: enforces Redis sliding-window rate limits per actor and returns 429 RATE_LIMITED with headers', async () => {
    const near = { lat: 15.2993, lng: 74.124 };
    const { restaurants, customers } = await seedActors({
      riders: 0,
      restaurants: 1,
      customers: 2,
      near,
    });

    const order1 = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customers[0].token}`)
      .send({ restaurant_id: restaurants[0].id, total: 120 });
    const order2 = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customers[1].token}`)
      .send({ restaurant_id: restaurants[0].id, total: 140 });

    const prevLimit = env.RATE_LIMIT_SUPPORT_MAX;
    env.RATE_LIMIT_SUPPORT_MAX = 3;

    try {
      for (let i = 0; i < 3; i++) {
        const res = await request(app)
          .post('/api/support/ask')
          .set('Authorization', `Bearer ${customers[0].token}`)
          .send({ order_id: order1.body.id, question: 'Where is my order?' });
        expect(res.status).toBe(200);
        expect(res.headers['x-ratelimit-limit']).toBe('3');
        expect(res.headers['x-ratelimit-remaining']).toBe(String(2 - i));
        expect(res.headers['x-ratelimit-reset']).toBeTruthy();
      }

      // 4th call for customer 0 exceeds limit -> 429 RATE_LIMITED
      const blocked = await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customers[0].token}`)
        .send({ order_id: order1.body.id, question: 'Still waiting?' });
      expect(blocked.status).toBe(429);
      expect(blocked.body.error.code).toBe('RATE_LIMITED');
      expect(blocked.headers['x-ratelimit-remaining']).toBe('0');
      expect(blocked.headers['retry-after']).toBeTruthy();

      // Distinct actor (customer 1) is NOT throttled despite same IP
      const otherActor = await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customers[1].token}`)
        .send({ order_id: order2.body.id, question: 'Where is my order?' });
      expect(otherActor.status).toBe(200);
    } finally {
      env.RATE_LIMIT_SUPPORT_MAX = prevLimit;
    }
  });

  it('Bonus 2: batches a second route-aligned READY order onto an active capacity-2 rider over a farther idle rider', async () => {
    const near = { lat: 26.9124, lng: 75.7873 };
    const { riders, restaurants, customers } = await seedActors({
      riders: 2,
      restaurants: 1,
      customers: 2,
      near,
      rider_capacity: 2,
    });

    const restRow = await query('SELECT lat, lng FROM restaurants WHERE id = $1', [restaurants[0].id]);
    const rLat = restRow.rows[0].lat;
    const rLng = restRow.rows[0].lng;

    // Rider 0 is right at the restaurant; Rider 1 (idle) is ~1.8 km away
    await request(app)
      .post(`/api/riders/${riders[0].id}/location`)
      .set('Authorization', `Bearer ${riders[0].token}`)
      .send({ lat: rLat, lng: rLng });

    await request(app)
      .post(`/api/riders/${riders[1].id}/location`)
      .set('Authorization', `Bearer ${riders[1].token}`)
      .send({ lat: rLat + 0.016, lng: rLng });

    // Order 1 heading North
    const order1Id = await createReadyOrder({
      customer: customers[0],
      restaurant: restaurants[0],
      deliveryLat: rLat + 0.02,
      deliveryLng: rLng,
    });

    const offer1 = await waitForOffer(riders, order1Id);
    expect(offer1).toBeTruthy();
    expect(offer1.rider.id).toBe(riders[0].id);

    const acc1 = await request(app)
      .post(`/api/riders/${riders[0].id}/offers/${offer1.offer.offer_id}/accept`)
      .set('Authorization', `Bearer ${riders[0].token}`);
    expect(acc1.status).toBe(200);

    // Order 2 from same restaurant also heading North (aligned route)
    const order2Id = await createReadyOrder({
      customer: customers[1],
      restaurant: restaurants[0],
      deliveryLat: rLat + 0.025,
      deliveryLng: rLng + 0.001,
    });

    const offer2 = await waitForOffer(riders, order2Id);
    expect(offer2).toBeTruthy();
    // Active Rider 0 should win the batch offer over farther idle Rider 1
    expect(offer2.rider.id).toBe(riders[0].id);

    const offerMetaRes = await query('SELECT metadata FROM dispatch_offers WHERE id = $1', [
      offer2.offer.offer_id,
    ]);
    expect(offerMetaRes.rows[0].metadata.is_batched).toBe(true);
    expect(typeof offerMetaRes.rows[0].metadata.batch_detour_km).toBe('number');

    const acc2 = await request(app)
      .post(`/api/riders/${riders[0].id}/offers/${offer2.offer.offer_id}/accept`)
      .set('Authorization', `Bearer ${riders[0].token}`);
    expect(acc2.status).toBe(200);

    const riderDb = await query('SELECT active_order_count, capacity FROM riders WHERE id = $1', [
      riders[0].id,
    ]);
    expect(riderDb.rows[0].active_order_count).toBe(2);
    expect(riderDb.rows[0].active_order_count).toBeLessThanOrEqual(riderDb.rows[0].capacity);
  });

  it('Bonus 3: calculates HIGH surge under high unassigned demand and exposes GET /api/dispatch/surge', async () => {
    // Isolated region with 0 riders so 4 READY orders create HIGH surge
    const near = { lat: 23.0225, lng: 72.5714 };
    const { restaurants, customers } = await seedActors({
      riders: 0,
      restaurants: 1,
      customers: 1,
      near,
    });

    const restRow = await query('SELECT lat, lng FROM restaurants WHERE id = $1', [restaurants[0].id]);
    const rLat = restRow.rows[0].lat;
    const rLng = restRow.rows[0].lng;

    // Clear any leftover READY test orders in this isolated test cell from previous runs
    await query(
      `UPDATE orders o
       SET status = 'CANCELLED', cancelled_at = NOW()
       FROM restaurants r
       WHERE o.restaurant_id = r.id
         AND o.status = 'READY'
         AND r.lat BETWEEN $1 AND $2
         AND r.lng BETWEEN $3 AND $4`,
      [rLat - 0.1, rLat + 0.1, rLng - 0.1, rLng + 0.1]
    );

    // Baseline surge should be NORMAL
    const beforeRes = await request(app).get(`/api/dispatch/surge?lat=${rLat}&lng=${rLng}`);
    expect(beforeRes.status).toBe(200);
    expect(beforeRes.body.surge_level).toBe('NORMAL');

    // Create 4 READY orders with no online riders nearby
    for (let i = 0; i < 4; i++) {
      await createReadyOrder({
        customer: customers[0],
        restaurant: restaurants[0],
        deliveryLat: rLat + 0.01,
        deliveryLng: rLng + 0.01,
      });
    }

    const highRes = await request(app).get(`/api/dispatch/surge?lat=${rLat}&lng=${rLng}`);
    expect(highRes.status).toBe(200);
    expect(highRes.body.surge_level).toBe('HIGH');
    expect(highRes.body.surge_multiplier).toBe(1.5);
    expect(highRes.body.demand_ready_orders).toBeGreaterThanOrEqual(4);
    expect(highRes.body.adjustments.initial_radius_km).toBe(12);
    expect(highRes.body.adjustments.priority_boost).toBe(true);
    expect(highRes.body.adjustments.batch_detour_km).toBeGreaterThan(2.5);
  });
});
