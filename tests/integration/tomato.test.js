import crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { runMigrations } from '../../src/db/migrate.js';
import { closeDb, query } from '../../src/config/db.js';
import { closeRedis, redis, REDIS_KEYS } from '../../src/config/redis.js';
import { startDispatchWorker } from '../../src/modules/dispatch/dispatch.worker.js';
import { closeDispatchQueue } from '../../src/modules/dispatch/dispatch.queue.js';
import { findNearestOnlineRiders } from '../../src/modules/locations/locations.service.js';
import { env } from '../../src/config/env.js';

function signWebhook(rawBody, secret = env.WEBHOOK_SECRET, ts = Math.floor(Date.now() / 1000)) {
  const sig = crypto.createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('Tomato Backend — Integration & Concurrency Suite', () => {
  let app;
  let server;
  let baseUrl;
  let worker;

  beforeAll(async () => {
    await runMigrations();
    // Clean stale geo/dispatch state from any previous local runs
    await redis.del(REDIS_KEYS.RIDERS_GEO, REDIS_KEYS.RIDERS_LAST_SEEN);
    worker = startDispatchWorker();
    app = createApp();
    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    await worker.close();
    await closeDispatchQueue();
    await closeRedis();
    await closeDb();
  });

  async function seedActors({ riders = 2, restaurants = 1, customers = 1, near, rider_capacity = 2 }) {
    const res = await request(app)
      .post('/api/eval/actors')
      .send({
        riders,
        restaurants,
        customers,
        near: near || { lat: 12.9716, lng: 77.5946 },
        rider_capacity,
      });
    expect(res.status).toBe(201);
    return res.body;
  }

  async function payOrder(orderId, amount = 300, eventId = `evt_${crypto.randomUUID()}`) {
    const raw = JSON.stringify({
      id: eventId,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount },
    });
    return request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhook(raw))
      .send(raw);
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

  describe('M1 — Auth, RBAC & Validation', () => {
    it('enforces JWT authentication, role permissions, and consistent error JSON', async () => {
      const unauth = await request(app).get('/api/orders/00000000-0000-0000-0000-000000000000');
      expect(unauth.status).toBe(401);
      expect(unauth.body).toMatchObject({
        error: { code: 'UNAUTHORIZED', message: expect.any(String) },
      });

      // Register admin + seed customer/restaurant/rider
      const adminEmail = `admin-${Date.now()}@tomato.test`;
      const adminReg = await request(app).post('/api/auth/register').send({
        name: 'Ops Admin',
        email: adminEmail,
        password: 'password123',
        role: 'admin',
      });
      expect(adminReg.status).toBe(201);
      expect(adminReg.body.token).toBeTruthy();

      const { riders, restaurants, customers } = await seedActors({
        riders: 1,
        restaurants: 1,
        customers: 1,
      });

      // Rider cannot create orders
      const riderCreateOrder = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${riders[0].token}`)
        .send({ restaurant_id: restaurants[0].id, total: 100 });
      expect(riderCreateOrder.status).toBe(403);
      expect(riderCreateOrder.body.error.code).toBe('FORBIDDEN');

      // Customer cannot ping rider location
      const custPing = await request(app)
        .post(`/api/riders/${riders[0].id}/location`)
        .set('Authorization', `Bearer ${customers[0].token}`)
        .send({ lat: 12.97, lng: 77.59 });
      expect(custPing.status).toBe(403);
      expect(custPing.body.error.code).toBe('FORBIDDEN');

      // Validation error format
      const badOrder = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customers[0].token}`)
        .send({ restaurant_id: 'not-a-uuid', total: -5 });
      expect(badOrder.status).toBe(400);
      expect(badOrder.body.error.code).toBe('VALIDATION_ERROR');
      expect(Array.isArray(badOrder.body.error.details)).toBe(true);

      // Admin can inspect orders created by any customer
      const created = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customers[0].token}`)
        .send({ restaurant_id: restaurants[0].id, total: 220 });
      expect(created.status).toBe(201);

      const adminGet = await request(app)
        .get(`/api/orders/${created.body.id}`)
        .set('Authorization', `Bearer ${adminReg.body.token}`);
      expect(adminGet.status).toBe(200);
      expect(adminGet.body.id).toBe(created.body.id);
    });
  });

  describe('M2 — Order State Machine & Idempotency', () => {
    it('replays identical Idempotency-Key without duplicating and rejects payload mismatch with 409', async () => {
      const { restaurants, customers } = await seedActors({ riders: 0, restaurants: 1, customers: 1 });
      const key = `idem-${crypto.randomUUID()}`;
      const payload = {
        restaurant_id: restaurants[0].id,
        items: [{ name: 'Biryani', quantity: 1, price: 320 }],
        total: 320,
      };

      const [r1, r2] = await Promise.all([
        request(app)
          .post('/api/orders')
          .set('Authorization', `Bearer ${customers[0].token}`)
          .set('Idempotency-Key', key)
          .send(payload),
        request(app)
          .post('/api/orders')
          .set('Authorization', `Bearer ${customers[0].token}`)
          .set('Idempotency-Key', key)
          .send(payload),
      ]);

      expect(r1.status).toBe(201);
      expect(r2.status).toBe(201);
      expect(r1.body.id).toBe(r2.body.id);
      expect(r1.body.status).toBe('PLACED');
      expect(r1.body.total).toBe(320);

      // Different payload with same Idempotency-Key -> 409 conflict
      const mismatch = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customers[0].token}`)
        .set('Idempotency-Key', key)
        .send({ ...payload, total: 999 });
      expect(mismatch.status).toBe(409);
      expect(mismatch.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    });

    it('rejects illegal transitions and enforces cancellation rules', async () => {
      const { restaurants, customers } = await seedActors({ riders: 0, restaurants: 1, customers: 1 });
      const created = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customers[0].token}`)
        .send({ restaurant_id: restaurants[0].id, total: 180 });
      const orderId = created.body.id;

      // Illegal skip: PLACED -> READY
      const skipReady = await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${restaurants[0].token}`)
        .send({ status: 'READY' });
      expect(skipReady.status).toBe(409);
      expect(skipReady.body.error.code).toBe('INVALID_STATE_TRANSITION');

      // Customer cancels PLACED order -> allowed
      const cancelRes = await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${customers[0].token}`)
        .send({ status: 'CANCELLED' });
      expect(cancelRes.status).toBe(200);
      expect(cancelRes.body.status).toBe('CANCELLED');

      // Transition out of terminal CANCELLED state -> rejected
      const afterCancel = await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${restaurants[0].token}`)
        .send({ status: 'ACCEPTED' });
      expect(afterCancel.status).toBe(409);
      expect(afterCancel.body.error.code).toBe('INVALID_STATE_TRANSITION');
    });
  });

  describe('M6 — Payment Webhook Security & Payment-First Gate', () => {
    it('rejects forged signatures, expired timestamps, deduplicates replayed event IDs, and gates ACCEPTED', async () => {
      const { restaurants, customers } = await seedActors({ riders: 0, restaurants: 1, customers: 1 });
      const created = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customers[0].token}`)
        .send({ restaurant_id: restaurants[0].id, total: 450 });
      const orderId = created.body.id;

      // 1. Restaurant tries to ACCEPT before payment -> 402
      const prePay = await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${restaurants[0].token}`)
        .send({ status: 'ACCEPTED' });
      expect(prePay.status).toBe(402);
      expect(prePay.body.error.code).toBe('PAYMENT_REQUIRED');

      const eventId = `evt_${crypto.randomUUID()}`;
      const raw = JSON.stringify({
        id: eventId,
        type: 'payment.succeeded',
        data: { order_id: orderId, amount: 450 },
      });

      // 2. Forged signature (wrong secret) -> 401
      const forged = await request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', signWebhook(raw, 'whsec_wrong_secret'))
        .send(raw);
      expect(forged.status).toBe(401);
      expect(forged.body.error.code).toBe('INVALID_SIGNATURE');

      // 3. Expired timestamp (10 minutes old) -> 401
      const staleTs = Math.floor(Date.now() / 1000) - 600;
      const expired = await request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', signWebhook(raw, env.WEBHOOK_SECRET, staleTs))
        .send(raw);
      expect(expired.status).toBe(401);
      expect(expired.body.error.code).toBe('WEBHOOK_TIMESTAMP_EXPIRED');

      // 4. Valid signed webhook -> 200, unlocks ACCEPTED without auto-transitioning
      const valid = await request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', signWebhook(raw))
        .send(raw);
      expect(valid.status).toBe(200);
      expect(valid.body.duplicate).toBe(false);
      expect(valid.body.payment_status).toBe('SUCCEEDED');

      const orderAfterPay = await request(app)
        .get(`/api/orders/${orderId}`)
        .set('Authorization', `Bearer ${customers[0].token}`);
      expect(orderAfterPay.body.status).toBe('PLACED');
      expect(orderAfterPay.body.payment_status).toBe('SUCCEEDED');

      // 5. Duplicate webhook event ID -> 200 with duplicate: true
      const dup = await request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', signWebhook(raw))
        .send(raw);
      expect(dup.status).toBe(200);
      expect(dup.body.duplicate).toBe(true);

      // 6. Now restaurant can ACCEPT
      const accepted = await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${restaurants[0].token}`)
        .send({ status: 'ACCEPTED' });
      expect(accepted.status).toBe(200);
      expect(accepted.body.status).toBe('ACCEPTED');
    });
  });

  describe('M3 — Rider Location Store & Offline Detection', () => {
    it('returns nearest online riders via Redis GEO and excludes riders whose online TTL expired', async () => {
      // Use an isolated geo region so other tests do not interfere
      const near = { lat: 28.6139, lng: 77.209 };
      const { riders } = await seedActors({ riders: 2, restaurants: 0, customers: 0, near });

      // Place rider 0 closer than rider 1
      await request(app)
        .post(`/api/riders/${riders[0].id}/location`)
        .set('Authorization', `Bearer ${riders[0].token}`)
        .send({ lat: 28.614, lng: 77.209 });

      await request(app)
        .post(`/api/riders/${riders[1].id}/location`)
        .set('Authorization', `Bearer ${riders[1].token}`)
        .send({ lat: 28.625, lng: 77.209 });

      const bothOnline = await findNearestOnlineRiders({ lat: near.lat, lng: near.lng, radiusKm: 5 });
      expect(bothOnline.length).toBeGreaterThanOrEqual(2);
      expect(bothOnline[0].riderId).toBe(riders[0].id);
      expect(bothOnline[1].riderId).toBe(riders[1].id);

      // Simulate 60s silence expiry on rider 0 by expiring its online TTL key
      await redis.del(REDIS_KEYS.riderOnline(riders[0].id));

      const afterOffline = await findNearestOnlineRiders({ lat: near.lat, lng: near.lng, radiusKm: 5 });
      const ids = afterOffline.map((r) => r.riderId);
      expect(ids).not.toContain(riders[0].id);
      expect(ids).toContain(riders[1].id);
    });
  });

  describe('M4 — Concurrency-Safe Dispatch, Capacity Limits & Late Accept', () => {
    it('allows exactly 1 winner when 20 concurrent requests race to accept the same offer', async () => {
      const near = { lat: 19.076, lng: 72.8777 };
      const { riders, restaurants, customers } = await seedActors({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near,
        rider_capacity: 2,
      });

      const orderRes = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customers[0].token}`)
        .send({ restaurant_id: restaurants[0].id, total: 299 });
      const orderId = orderRes.body.id;

      await payOrder(orderId, 299);
      await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${restaurants[0].token}`)
        .send({ status: 'ACCEPTED' });
      await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${restaurants[0].token}`)
        .send({ status: 'READY' });

      const found = await waitForOffer(riders, orderId);
      expect(found).toBeTruthy();

      // Fire 20 parallel accept calls on the same offer
      const results = await Promise.all(
        Array.from({ length: 20 }, () =>
          request(app)
            .post(`/api/riders/${found.rider.id}/offers/${found.offer.offer_id}/accept`)
            .set('Authorization', `Bearer ${found.rider.token}`)
        )
      );

      const successes = results.filter((r) => r.status === 200);
      const conflicts = results.filter((r) => r.status === 409);
      expect(successes.length).toBe(1);
      expect(conflicts.length).toBe(19);

      const riderDb = await query('SELECT active_order_count FROM riders WHERE id = $1', [
        found.rider.id,
      ]);
      expect(riderDb.rows[0].active_order_count).toBe(1);

      const acceptedOffers = await query(
        `SELECT COUNT(*)::int AS cnt FROM dispatch_offers WHERE order_id = $1 AND status = 'ACCEPTED'`,
        [orderId]
      );
      expect(acceptedOffers.rows[0].cnt).toBe(1);
    });

    it('enforces rider capacity under 5 concurrent offer accepts (capacity = 2)', async () => {
      const near = { lat: 13.0827, lng: 80.2707 };
      const { riders, restaurants, customers } = await seedActors({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near,
        rider_capacity: 2,
      });

      const rider = riders[0];
      const orderIds = [];

      // Create 5 READY orders (all offered to the single rider in this geo region)
      for (let i = 0; i < 5; i++) {
        const orderRes = await request(app)
          .post('/api/orders')
          .set('Authorization', `Bearer ${customers[0].token}`)
          .send({ restaurant_id: restaurants[0].id, total: 150 + i });
        const orderId = orderRes.body.id;
        orderIds.push(orderId);
        await payOrder(orderId, 150 + i);
        await request(app)
          .post(`/api/orders/${orderId}/status`)
          .set('Authorization', `Bearer ${restaurants[0].token}`)
          .send({ status: 'ACCEPTED' });
        await request(app)
          .post(`/api/orders/${orderId}/status`)
          .set('Authorization', `Bearer ${restaurants[0].token}`)
          .send({ status: 'READY' });
      }

      // Wait until all 5 offers appear for this rider
      let pendingOffers = [];
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline) {
        const res = await request(app)
          .get(`/api/riders/${rider.id}/offers`)
          .set('Authorization', `Bearer ${rider.token}`);
        pendingOffers = res.body.offers.filter((o) => orderIds.includes(o.order_id));
        if (pendingOffers.length === 5) break;
        await sleep(100);
      }
      expect(pendingOffers.length).toBe(5);

      // Race all 5 accepts concurrently
      const results = await Promise.all(
        pendingOffers.map((o) =>
          request(app)
            .post(`/api/riders/${rider.id}/offers/${o.offer_id}/accept`)
            .set('Authorization', `Bearer ${rider.token}`)
        )
      );

      const successes = results.filter((r) => r.status === 200);
      const rejected = results.filter((r) => r.status === 409);
      expect(successes.length).toBe(2);
      expect(rejected.length).toBe(3);

      const riderDb = await query('SELECT active_order_count, capacity FROM riders WHERE id = $1', [
        rider.id,
      ]);
      expect(riderDb.rows[0].active_order_count).toBe(2);
      expect(riderDb.rows[0].active_order_count).toBeLessThanOrEqual(riderDb.rows[0].capacity);
    });

    it('rejects late accept after offer timeout with 409 and re-offers to the next nearest rider', async () => {
      const near = { lat: 22.5726, lng: 88.3639 };
      const { riders, restaurants, customers } = await seedActors({
        riders: 2,
        restaurants: 1,
        customers: 1,
        near,
        rider_capacity: 2,
      });

      // Position rider 0 right at the restaurant and rider 1 ~500m away
      const restRow = await query('SELECT lat, lng FROM restaurants WHERE id = $1', [restaurants[0].id]);
      const rLat = restRow.rows[0].lat;
      const rLng = restRow.rows[0].lng;

      await request(app)
        .post(`/api/riders/${riders[0].id}/location`)
        .set('Authorization', `Bearer ${riders[0].token}`)
        .send({ lat: rLat, lng: rLng });

      await request(app)
        .post(`/api/riders/${riders[1].id}/location`)
        .set('Authorization', `Bearer ${riders[1].token}`)
        .send({ lat: rLat + 0.004, lng: rLng + 0.004 });

      const orderRes = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customers[0].token}`)
        .send({ restaurant_id: restaurants[0].id, total: 260 });
      const orderId = orderRes.body.id;

      await payOrder(orderId, 260);
      await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${restaurants[0].token}`)
        .send({ status: 'ACCEPTED' });
      await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${restaurants[0].token}`)
        .send({ status: 'READY' });

      // First offer goes to nearest rider (rider 0)
      const first = await waitForOffer([riders[0]], orderId);
      expect(first).toBeTruthy();

      // Wait past OFFER_TIMEOUT_SECONDS (2s in test env)
      await sleep(2500);

      // Rider 0 tries a late accept -> must fail with 409 OFFER_EXPIRED
      const lateAccept = await request(app)
        .post(`/api/riders/${riders[0].id}/offers/${first.offer.offer_id}/accept`)
        .set('Authorization', `Bearer ${riders[0].token}`);
      expect(lateAccept.status).toBe(409);
      expect(lateAccept.body.error.code).toBe('OFFER_EXPIRED');

      // Order must now be offered to rider 1 (next nearest)
      const second = await waitForOffer([riders[1]], orderId, 5000);
      expect(second).toBeTruthy();
      expect(second.rider.id).toBe(riders[1].id);

      // Rider 1 accepts cleanly
      const secondAccept = await request(app)
        .post(`/api/riders/${riders[1].id}/offers/${second.offer.offer_id}/accept`)
        .set('Authorization', `Bearer ${riders[1].token}`);
      expect(secondAccept.status).toBe(200);
      expect(secondAccept.body.accepted).toBe(true);
    });
  });

  describe('M5 & M7 — Realtime SSE Tracking, ETA & Grounded AI Support', () => {
    it('streams snapshot, assignment, live rider location/ETA over SSE and grounds AI support answers in DB state', async () => {
      const near = { lat: 17.385, lng: 78.4867 };
      const { riders, restaurants, customers } = await seedActors({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near,
      });

      const orderRes = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customers[0].token}`)
        .send({
          restaurant_id: restaurants[0].id,
          total: 390,
          delivery_lat: near.lat + 0.01,
          delivery_lng: near.lng + 0.01,
        });
      const orderId = orderRes.body.id;

      // Support before payment -> grounded PLACED + PAYMENT_PENDING
      const supportBeforePay = await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customers[0].token}`)
        .send({ order_id: orderId, question: 'Why is my order not accepted yet?' });
      expect(supportBeforePay.status).toBe(200);
      expect(supportBeforePay.body.order_status).toBe('PLACED');
      expect(supportBeforePay.body.delay_reason).toBe('PAYMENT_PENDING');

      await payOrder(orderId, 390);
      await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${restaurants[0].token}`)
        .send({ status: 'ACCEPTED' });
      await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${restaurants[0].token}`)
        .send({ status: 'READY' });

      const found = await waitForOffer(riders, orderId);
      expect(found).toBeTruthy();

      // Subscribe to SSE tracking stream
      const controller = new AbortController();
      const events = [];
      const ssePromise = (async () => {
        const res = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
          headers: { Authorization: `Bearer ${customers[0].token}` },
          signal: controller.signal,
        });
        expect(res.status).toBe(200);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const parts = buffer.split('\n\n');
          buffer = parts.pop();
          for (const chunk of parts) {
            const line = chunk.split('\n').find((l) => l.startsWith('data: '));
            if (line) events.push(JSON.parse(line.slice(6)));
          }
        }
      })().catch(() => {});

      await sleep(150);

      // Rider accepts -> pings live location -> picks up
      await request(app)
        .post(`/api/riders/${found.rider.id}/offers/${found.offer.offer_id}/accept`)
        .set('Authorization', `Bearer ${found.rider.token}`);

      await request(app)
        .post(`/api/riders/${found.rider.id}/location`)
        .set('Authorization', `Bearer ${found.rider.token}`)
        .send({ lat: near.lat + 0.005, lng: near.lng + 0.005 });

      await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${found.rider.token}`)
        .send({ status: 'PICKED_UP' });

      await sleep(200);
      controller.abort();
      await ssePromise;

      const types = events.map((e) => e.type);
      expect(types).toContain('snapshot');
      expect(types).toContain('assigned');
      expect(types).toContain('location');
      expect(types).toContain('status');

      const locEvent = events.find((e) => e.type === 'location');
      expect(locEvent.rider_location).toEqual({
        lat: near.lat + 0.005,
        lng: near.lng + 0.005,
      });
      expect(typeof locEvent.eta_minutes).toBe('number');
      expect(locEvent.eta_minutes).toBeGreaterThan(0);

      // Grounded AI support reflects PICKED_UP and real ETA
      const supportPickedUp = await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customers[0].token}`)
        .send({ order_id: orderId, question: 'Where is my order?' });
      expect(supportPickedUp.status).toBe(200);
      expect(supportPickedUp.body.order_status).toBe('PICKED_UP');
      expect(supportPickedUp.body.delay_reason).toBe('NONE');
      expect(supportPickedUp.body.answer).toContain('PICKED_UP');
    });
  });
});
