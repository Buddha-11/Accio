import crypto from 'node:crypto';
import { createApp } from '../src/app.js';
import { runMigrations } from '../src/db/migrate.js';
import { closeDb, query } from '../src/config/db.js';
import { closeRedis, redis, REDIS_KEYS } from '../src/config/redis.js';
import { env } from '../src/config/env.js';
import { startDispatchWorker } from '../src/modules/dispatch/dispatch.worker.js';
import { closeDispatchQueue } from '../src/modules/dispatch/dispatch.queue.js';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
      args[key] = val;
    }
  }
  return args;
}

const cli = parseArgs(process.argv.slice(2));
const CONFIG = {
  riders: Number(cli.riders ?? process.env.SIM_RIDERS ?? 100),
  orders: Number(cli.orders ?? process.env.SIM_ORDERS ?? 200),
  restaurants: Number(cli.restaurants ?? process.env.SIM_RESTAURANTS ?? 15),
  customers: Number(cli.customers ?? process.env.SIM_CUSTOMERS ?? 50),
  capacity: Number(cli.capacity ?? process.env.SIM_CAPACITY ?? 2),
  durationSec: Number(cli.duration ?? process.env.SIM_DURATION_SEC ?? 25),
  baseUrl: cli['base-url'] ?? process.env.SIM_BASE_URL ?? '',
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function signWebhook(rawBody) {
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', env.WEBHOOK_SECRET).update(`${ts}.${rawBody}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

let unexpected429Count = 0;

async function api(baseUrl, method, path, { token, headers = {}, body } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
  if (res.status === 429) unexpected429Count++;
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, body: json };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

async function main() {
  let server = null;
  let worker = null;
  let baseUrl = CONFIG.baseUrl;

  await runMigrations();

  if (!baseUrl) {
    // Clean stale geo entries from previous runs for clean simulation metrics
    await redis.del(REDIS_KEYS.RIDERS_GEO, REDIS_KEYS.RIDERS_LAST_SEEN);
    worker = startDispatchWorker();
    const app = createApp();
    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  }

  console.log('Starting Tomato load simulator:', { ...CONFIG, baseUrl });
  const simStartMs = Date.now();

  try {
    // 1. Seed actors via official eval hook
    const near = { lat: 12.9716, lng: 77.5946 };
    const seedRes = await api(baseUrl, 'POST', '/api/eval/actors', {
      body: {
        riders: CONFIG.riders,
        restaurants: CONFIG.restaurants,
        customers: CONFIG.customers,
        near,
        rider_capacity: CONFIG.capacity,
      },
    });
    if (seedRes.status !== 201) {
      throw new Error(`Failed to seed actors: ${JSON.stringify(seedRes)}`);
    }

    const { riders, restaurants, customers } = seedRes.body;
    const riderState = riders.map((r) => ({
      ...r,
      lat: near.lat + (Math.random() - 0.5) * 0.02,
      lng: near.lng + (Math.random() - 0.5) * 0.02,
      activeOrders: new Set(),
    }));

    let running = true;
    let totalPings = 0;
    let maxObservedActive = 0;

    // 2. Rider movement loop (pings every 5 seconds)
    const movementTimer = setInterval(() => {
      if (!running) return;
      Promise.all(
        riderState.map(async (r) => {
          r.lat = Number((r.lat + (Math.random() - 0.5) * 0.0008).toFixed(6));
          r.lng = Number((r.lng + (Math.random() - 0.5) * 0.0008).toFixed(6));
          const res = await api(baseUrl, 'POST', `/api/riders/${r.id}/location`, {
            token: r.token,
            body: { lat: r.lat, lng: r.lng },
          });
          if (res.status === 200) totalPings++;
        })
      ).catch(() => {});
    }, 5000);

    // 3. Rider offer polling & fulfillment loop
    const orderFulfillmentTasks = [];
    const pollOffers = async () => {
      while (running) {
        // Poll in batches of 25 riders to keep local socket usage smooth
        for (let i = 0; i < riderState.length && running; i += 25) {
          const batch = riderState.slice(i, i + 25);
          await Promise.all(
            batch.map(async (r) => {
              const offersRes = await api(baseUrl, 'GET', `/api/riders/${r.id}/offers`, {
                token: r.token,
              });
              const offers = offersRes.body?.offers || [];
              for (const offer of offers) {
                const acc = await api(
                  baseUrl,
                  'POST',
                  `/api/riders/${r.id}/offers/${offer.offer_id}/accept`,
                  { token: r.token }
                );
                if (acc.status === 200 && acc.body?.accepted) {
                  r.activeOrders.add(offer.order_id);
                  if (r.activeOrders.size > maxObservedActive) {
                    maxObservedActive = r.activeOrders.size;
                  }
                  const fulfillPromise = (async () => {
                    await sleep(250 + Math.random() * 350);
                    await api(baseUrl, 'POST', `/api/orders/${offer.order_id}/status`, {
                      token: r.token,
                      body: { status: 'PICKED_UP' },
                    });
                    await sleep(400 + Math.random() * 500);
                    await api(baseUrl, 'POST', `/api/orders/${offer.order_id}/status`, {
                      token: r.token,
                      body: { status: 'DELIVERED' },
                    });
                    r.activeOrders.delete(offer.order_id);
                  })();
                  orderFulfillmentTasks.push(fulfillPromise);
                }
              }
            })
          );
        }
        await sleep(200);
      }
    };

    const pollLoopPromise = pollOffers();

    // 4. Create orders spread across ~65% of durationSec
    const orderIds = [];
    const dispatchWindowMs = Math.max(2000, CONFIG.durationSec * 1000 * 0.65);
    const waveSize = 10;
    const totalWaves = Math.ceil(CONFIG.orders / waveSize);
    const waveIntervalMs = Math.max(50, Math.floor(dispatchWindowMs / totalWaves));

    for (let wave = 0; wave < totalWaves; wave++) {
      const count = Math.min(waveSize, CONFIG.orders - wave * waveSize);
      await Promise.all(
        Array.from({ length: count }, async (_, idx) => {
          const orderNum = wave * waveSize + idx;
          const customer = customers[orderNum % customers.length];
          const restaurant = restaurants[orderNum % restaurants.length];
          const total = 150 + (orderNum % 10) * 35;

          const created = await api(baseUrl, 'POST', '/api/orders', {
            token: customer.token,
            headers: { 'Idempotency-Key': `sim-${simStartMs}-${orderNum}` },
            body: {
              restaurant_id: restaurant.id,
              items: [{ name: 'Combo Meal', quantity: 1, price: total }],
              total,
            },
          });
          if (created.status !== 201) return;
          const orderId = created.body.id;
          orderIds.push(orderId);

          const rawWebhook = JSON.stringify({
            id: `evt_sim_${simStartMs}_${orderNum}`,
            type: 'payment.succeeded',
            data: { order_id: orderId, amount: total },
          });
          await api(baseUrl, 'POST', '/api/payments/webhook', {
            headers: {
              'Content-Type': 'application/json',
              'X-Signature': signWebhook(rawWebhook),
            },
            body: rawWebhook,
          });

          await api(baseUrl, 'POST', `/api/orders/${orderId}/status`, {
            token: restaurant.token,
            body: { status: 'ACCEPTED' },
          });
          await api(baseUrl, 'POST', `/api/orders/${orderId}/status`, {
            token: restaurant.token,
            body: { status: 'READY' },
          });
        })
      );
      if (wave < totalWaves - 1) {
        await sleep(waveIntervalMs);
      }
    }

    // 5. Allow remaining in-flight offers & deliveries to settle
    const remainingMs = Math.max(4000, CONFIG.durationSec * 1000 - (Date.now() - simStartMs));
    const settleDeadline = Date.now() + remainingMs;
    while (Date.now() < settleDeadline) {
      const doneRes = await query(
        `SELECT COUNT(*)::int AS cnt FROM orders WHERE id = ANY($1::uuid[]) AND status = 'DELIVERED'`,
        [orderIds]
      );
      if (doneRes.rows[0].cnt >= orderIds.length) break;
      await sleep(500);
    }

    running = false;
    clearInterval(movementTimer);
    await pollLoopPromise;
    await Promise.allSettled(orderFulfillmentTasks);

    // 6. Verify invariants directly in PostgreSQL
    const riderIds = riders.map((r) => r.id);

    const doubleAssignRes = await query(
      `SELECT COUNT(*)::int AS cnt
       FROM (
         SELECT order_id
         FROM dispatch_offers
         WHERE order_id = ANY($1::uuid[]) AND status = 'ACCEPTED'
         GROUP BY order_id
         HAVING COUNT(*) > 1
       ) t`,
      [orderIds]
    );

    const capacityOverflowRes = await query(
      `SELECT COUNT(*)::int AS cnt
       FROM riders
       WHERE id = ANY($1::uuid[]) AND active_order_count > capacity`,
      [riderIds]
    );

    const statusRes = await query(
      `SELECT status, COUNT(*)::int AS cnt
       FROM orders
       WHERE id = ANY($1::uuid[])
       GROUP BY status`,
      [orderIds]
    );

    const assignedRes = await query(
      `SELECT COUNT(*)::int AS cnt
       FROM orders
       WHERE id = ANY($1::uuid[]) AND assigned_rider_id IS NOT NULL`,
      [orderIds]
    );

    const latencyRes = await query(
      `SELECT EXTRACT(EPOCH FROM (d.responded_at - o.ready_at)) * 1000 AS ms
       FROM dispatch_offers d
       JOIN orders o ON o.id = d.order_id
       WHERE d.order_id = ANY($1::uuid[])
         AND d.status = 'ACCEPTED'
         AND d.responded_at IS NOT NULL
         AND o.ready_at IS NOT NULL`,
      [orderIds]
    );

    const latencies = latencyRes.rows
      .map((r) => Math.max(0, Number(r.ms)))
      .sort((a, b) => a - b);

    const statusBreakdown = Object.fromEntries(statusRes.rows.map((r) => [r.status, r.cnt]));
    const doubleAssignments = doubleAssignRes.rows[0].cnt;
    const capacityOverflows = capacityOverflowRes.rows[0].cnt;
    const elapsedSec = ((Date.now() - simStartMs) / 1000).toFixed(1);

    const summary = {
      elapsed_seconds: Number(elapsedSec),
      riders: CONFIG.riders,
      rider_capacity: CONFIG.capacity,
      orders_created: orderIds.length,
      orders_assigned: assignedRes.rows[0].cnt,
      status_breakdown: statusBreakdown,
      location_pings_sent: totalPings,
      max_concurrent_orders_per_rider: maxObservedActive,
      double_assignments: doubleAssignments,
      capacity_overflows: capacityOverflows,
      unexpected_429s: unexpected429Count,
      dispatch_latency_ms: {
        p50: Math.round(percentile(latencies, 50)),
        p95: Math.round(percentile(latencies, 95)),
      },
    };

    console.log('\n=== TOMATO SIMULATOR SUMMARY ===');
    console.log(JSON.stringify(summary, null, 2));

    if (
      doubleAssignments > 0 ||
      capacityOverflows > 0 ||
      maxObservedActive > CONFIG.capacity ||
      unexpected429Count > 0
    ) {
      console.error('SIMULATOR INVARIANT VIOLATION DETECTED!');
      process.exitCode = 1;
    } else {
      console.log(
        'ALL SIMULATOR INVARIANTS PASSED (0 double assignments, 0 capacity overflows, 0 unexpected 429s).'
      );
    }
  } finally {
    if (server) {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    }
    if (worker) await worker.close();
    await closeDispatchQueue();
    await closeRedis();
    await closeDb();
  }
}

main()
  .then(() => process.exit(process.exitCode || 0))
  .catch((err) => {
    console.error('Simulator failed:', err);
    process.exit(1);
  });
