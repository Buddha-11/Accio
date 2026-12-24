# Tomato Backend

Real-time food delivery dispatch, high-frequency rider location ingestion, live SSE order tracking with dynamic ETA, signed payment webhooks, and grounded AI support.

## Quick Start

### 1. Start PostgreSQL & Redis
```bash
docker compose up -d postgres redis
```

### 2. Configure Environment
Copy `.env.example` to `.env` (defaults are pre-configured for local Docker):
```bash
cp .env.example .env
```

Key environment variables:
| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `DATABASE_URL` | `postgres://tomato:tomato@localhost:5432/tomato` | PostgreSQL connection string |
| `REDIS_URL` | `redis://localhost:6379` | Redis (GEO, Pub/Sub, BullMQ, active-order cache) |
| `JWT_SECRET` | `tomato_dev_jwt_secret_change_in_prod` | JWT signing secret |
| `WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC-SHA256 secret for `POST /api/payments/webhook` |
| `ENABLE_EVAL_HOOKS` | `true` | Enables `POST /api/eval/actors` evaluation hook |
| `OFFER_TIMEOUT_SECONDS` | `30` | Dispatch offer expiration window |
| `RIDER_OFFLINE_SECONDS` | `60` | Silence threshold before a rider goes offline |
| `GEMINI_API_KEY` | *(optional)* | Enables Gemini tool-calling on `/api/support/ask` (falls back to deterministic tool-grounded responder if unset) |

### 3. Install, Migrate & Run
```bash
npm install
npm run migrate
npm start
```

Or run the entire stack (Postgres + Redis + API) via Docker Compose:
```bash
docker compose up --build
```

Interactive OpenAPI 3.0 docs are served at **`http://localhost:3000/docs`** (raw JSON at `/docs/openapi.json`).

---

## API Overview

| Method & Path | Role / Auth | Description |
| :--- | :--- | :--- |
| `GET /health` | Public | Health check for PostgreSQL and Redis |
| `GET /docs` | Public | Swagger UI OpenAPI 3.0 documentation |
| `POST /api/auth/register` | Public | Register `customer`, `restaurant`, `rider`, or `admin` |
| `POST /api/auth/login` | Public | Login and obtain JWT |
| `POST /api/orders` | `customer`, `admin` | Create order (supports `Idempotency-Key` header) |
| `GET /api/orders/:id` | Owner / Assigned / `admin` | Fetch order (`id`, `status`, `total`, metadata) |
| `POST /api/orders/:id/status` | Role-gated | Atomic state machine (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` + `CANCELLED`) |
| `GET /api/orders/:id/track` | Owner / Assigned / `admin` | Live SSE stream (`snapshot`, `assigned`, `location`, `status` + dynamic `eta_minutes`) |
| `POST /api/riders/:id/location` | `rider` (self), `admin` | 100% Redis-only GPS ping (updates GEO, 60s TTL, and live ETA broadcast) |
| `GET /api/riders/:id/offers` | `rider` (self), `admin` | List active pending offers (`{ offers: [{ offer_id, order_id }] }`) |
| `POST /api/riders/:id/offers/:offerId/accept` | `rider` (self), `admin` | Concurrency-safe atomic offer acceptance |
| `POST /api/payments/webhook` | `X-Signature` HMAC | Raw-body HMAC-SHA256 verification, replay window, idempotent dedup; unlocks `ACCEPTED` |
| `GET /api/dispatch/surge` | Public | Real-time geo-cell surge level (`NORMAL`/`ELEVATED`/`HIGH`), demand/supply ratio & tuning |
| `POST /api/support/ask` | Authenticated | Tool-grounded order Q&A + ops delay classification |
| `POST /api/eval/actors` | `ENABLE_EVAL_HOOKS=true` | Bulk-seed riders, restaurants, customers with JWTs |

### Live Tracking (SSE) Example
Supports either `Authorization: Bearer <jwt>` or `?token=<jwt>` (for browser `EventSource`):
```bash
curl -N -H "Authorization: Bearer <CUSTOMER_JWT>" \
  http://localhost:3000/api/orders/<ORDER_ID>/track
```
Sample events:
```text
event: snapshot
data: {"type":"snapshot","order_id":"...","status":"READY","assigned_rider_id":null,"rider_location":null,"eta_minutes":8,"timestamp":"..."}

event: location
data: {"type":"location","order_id":"...","status":"PICKED_UP","assigned_rider_id":"...","rider_location":{"lat":12.974,"lng":77.597},"eta_minutes":4,"timestamp":"..."}
```

---

## Testing & Load Simulation

### Integration & Concurrency Race Tests
Requires PostgreSQL and Redis running (`docker compose up -d postgres redis`):
```bash
npm test
```
Covers RBAC, validation, `Idempotency-Key` replay/conflict, illegal transitions, HMAC webhook forgery/replay/dedup, payment-first gating, Redis GEO + offline TTL, 20-way concurrent accept race, rider capacity enforcement under parallel accepts, offer timeout + late-accept rejection, SSE tracking, and grounded AI support.

### Load Simulator
Quick verification run (100 riders, 200 orders, 20s):
```bash
npm run simulate -- --riders 100 --orders 200 --duration 20
```
Full 2-minute stress run (100 riders, 300 orders):
```bash
npm run simulate -- --riders 100 --orders 300 --duration 120
```
At completion, the simulator queries PostgreSQL directly and verifies **0 double assignments**, **0 capacity overflows**, and reports p50/p95 dispatch latency.

---

## Architecture & Walkthrough Notes

### 1. Double-Assignment & Capacity Overflow Prevention
- **Single active offer per order:** PostgreSQL partial unique index `UNIQUE (order_id) WHERE status = 'PENDING'` on `dispatch_offers` guarantees concurrent dispatch workers cannot offer the same order to two riders simultaneously.
- **Deterministic row locking on accept:** `POST /api/riders/:id/offers/:offerId/accept` runs in one ACID transaction locking `orders → riders → dispatch_offers` (`FOR UPDATE`) in a fixed order to avoid deadlocks. It verifies `assigned_rider_id IS NULL`, `active_order_count < capacity`, and `offer.status = 'PENDING' AND expires_at > NOW()` before atomically assigning the order and incrementing `active_order_count`.
- **Database backstops:** Partial unique index `UNIQUE (order_id) WHERE status = 'ACCEPTED'` on `dispatch_offers` and `CHECK (active_order_count >= 0 AND active_order_count <= capacity)` on `riders` enforce invariants at the storage engine level.

### 2. Late Accept After the 30-Second Timeout
- Each offer records an authoritative `expires_at = NOW() + 30s` in PostgreSQL and schedules a BullMQ delayed `offer-timeout` job (`delay: 30000ms`).
- When the delayed job fires, it atomically runs `UPDATE dispatch_offers SET status = 'EXPIRED' WHERE id = $1 AND status = 'PENDING' RETURNING order_id` and re-enqueues `dispatch-order` to offer to the next nearest eligible rider.
- If a rider submits a late `accept` after `expires_at`—even in the millisecond before the delayed job executes—the `FOR UPDATE` transaction checks `expires_at <= NOW()` and immediately rejects with `409 Conflict` (`OFFER_EXPIRED`), leaving capacity and assignment untouched.

### 3. Scaling High-Frequency Location Writes
- `POST /api/riders/:id/location` is **100% Redis-only** (zero PostgreSQL reads or writes).
- Active assigned order coordinates per rider are cached in Redis (`rider:active_orders:<riderId>`) on assignment/pickup/delivery/cancellation.
- Each 5-second ping executes two pipelined Redis operations: updating `riders:geo` (`GEOADD`), refreshing `rider:online:<id>` (`SET ... EX 60` for O(1) offline detection), updating `riders:last_seen` (pruned every 10s), and publishing live coordinates + dynamic ETA to `order:track:<orderId>` via Redis Pub/Sub only for active orders.

---

## Bonus Features

1. **Redis Sliding-Window Rate Limiting** ([rate-limit.js](src/common/rate-limit.js)): Atomic Lua sliding-window limiter returning `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, and `429 RATE_LIMITED`. Keyed by authenticated `user.id` (falling back to IP only on `/api/auth/*`), with `/health`, `/docs`, `/api/eval/*`, and `/api/payments/webhook` exempt.
2. **Route-Aware 2-Order Batching** ([geo.js](src/common/geo.js), [dispatch.service.js](src/modules/dispatch/dispatch.service.js)): Riders with `active_order_count === 1` and `capacity >= 2` receive a ranking bonus when a second `READY` order has nearby pickup (≤ 1.5 km) and aligned drop-off route (cosine similarity ≥ 0.5 or detour ≤ 2.5 km), with `is_batched` and `batch_detour_km` recorded in offer/event metadata.
3. **Surge-Aware Dispatch** ([surge.service.js](src/modules/dispatch/surge.service.js), `GET /api/dispatch/surge?lat=...&lng=...`): Compares unassigned `READY` orders against available online rider capacity slots per ~5.5 km geo cell (`NORMAL` / `ELEVATED` / `HIGH`). Under surge, dispatch widens initial `GEOSEARCH` radius (up to 12 km), boosts BullMQ retry priority for waiting orders, and relaxes batching detour tolerance (up to 3.5 km).

