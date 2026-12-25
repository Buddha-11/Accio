# Tomato Backend

Real-time food delivery dispatch, high-frequency rider location ingestion, live SSE order tracking with dynamic ETA, signed payment webhooks, and grounded AI support.

See [ARCHITECTURE.md](ARCHITECTURE.md) for system diagrams, database/Redis schema details, engineering trade-offs, and concurrency walkthroughs.

---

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
| `PORT` | `3000` | HTTP port (binds `0.0.0.0`) |
| `DATABASE_URL` | `postgres://tomato:tomato@localhost:5432/tomato` | PostgreSQL connection string |
| `DB_SSL` | `false` | Set `true` for managed cloud Postgres (Render/Neon/Supabase) when `DATABASE_URL` omits `sslmode=` |
| `REDIS_URL` | `redis://localhost:6379` | Redis (GEO, Pub/Sub, BullMQ, active-order cache, rate limits) |
| `JWT_SECRET` | `tomato_dev_jwt_secret_change_in_prod` | JWT signing secret (override in production) |
| `WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC-SHA256 secret for `POST /api/payments/webhook` |
| `ENABLE_EVAL_HOOKS` | `true` | Enables `POST /api/eval/actors` evaluation hook (`404` when `false`) |
| `OFFER_TIMEOUT_SECONDS` | `30` | Dispatch offer expiration window |
| `RIDER_OFFLINE_SECONDS` | `60` | Silence threshold before a rider goes offline |
| `RATE_LIMIT_WRITE_MAX` | `1000` | Per-actor per-route-group write limit per 60s window |
| `GEMINI_API_KEY` | *(optional)* | Enables Gemini tool-calling on `/api/support/ask` (deterministic DB-grounded fallback if unset) |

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

- **Landing JSON:** `GET /` returns `{ service, status, docs, openapi, health, surge }` (`200 OK`, unauthenticated).
- **Interactive OpenAPI 3.0 Docs:** `http://localhost:3000/docs` (raw JSON at `/docs/openapi.json`).

---

## Test Logins & Actor Setup

### Option A — Seed Actors via Eval Hook (`ENABLE_EVAL_HOOKS=true`)
Returns ready-to-use IDs and JWT tokens for `riders`, `restaurants`, and `customers` (and seeds riders online in Redis GEO):
```bash
curl -s -X POST http://localhost:3000/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{
    "riders": 2,
    "restaurants": 1,
    "customers": 1,
    "near": { "lat": 12.9716, "lng": 77.5946 },
    "rider_capacity": 2
  }'
```

### Option B — Standard Register & Login (`/api/auth/*`)
Register any role (`customer`, `restaurant`, `rider`, `admin`):
```bash
curl -s -X POST http://localhost:3000/api/auth/register \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Alice Customer",
    "email": "alice@example.com",
    "password": "password123",
    "role": "customer",
    "lat": 12.975,
    "lng": 77.598
  }'
```
Login to retrieve a JWT token:
```bash
curl -s -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{ "email": "alice@example.com", "password": "password123" }'
```

### Payment Webhook Signing (`POST /api/payments/webhook`)
Compute `HMAC-SHA256(WEBHOOK_SECRET, "<unix_seconds>.<raw_json_body>")` and send:
```text
X-Signature: t=<unix_seconds>,v1=<hex_hmac_sha256>
```
Default test secret: `whsec_aiopen_r2_test`. Timestamp tolerance is 300 seconds; duplicate webhook `id`s are safely deduplicated. `payment.succeeded` sets `payment_status = "SUCCEEDED"` to unlock `PLACED → ACCEPTED` without auto-transitioning.

---

## API Overview

| Method & Path | Role / Auth | Description |
| :--- | :--- | :--- |
| `GET /` | Public | Service landing JSON with links to `/docs`, `/health`, `/api/dispatch/surge` |
| `GET /health` | Public | Health check for PostgreSQL and Redis |
| `GET /docs` | Public | Swagger UI OpenAPI 3.0 documentation |
| `POST /api/auth/register` | Public | Register `customer`, `restaurant`, `rider`, or `admin` |
| `POST /api/auth/login` | Public | Login and obtain JWT |
| `POST /api/orders` | `customer`, `admin` | Create order (supports `Idempotency-Key` header) |
| `GET /api/orders/:id` | Owner / Assigned / `admin` | Fetch order (`id`, `status`, numeric `total`, metadata) |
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

## Feature Status & Verification

| Area | Requirement | Status | Key Files |
| :--- | :--- | :--- | :--- |
| **M1** | JWT Auth, RBAC (`customer`/`restaurant`/`rider`/`admin`), Zod validation, consistent error JSON | Done | `src/modules/auth/`, `src/common/errors.js`, `src/common/validate.js` |
| **M2** | Order state machine (`PLACED`→`DELIVERED` + cancellation) & `Idempotency-Key` | Done | `src/modules/orders/orders.service.js`, `src/modules/orders/orders.routes.js` |
| **M3** | High-frequency 5s Redis GEO pings (zero DB) & 60s offline expiry | Done | `src/modules/locations/locations.service.js`, `src/modules/locations/rider-cache.js` |
| **M4** | Async BullMQ dispatch, 30s timeout re-dispatch, concurrency-safe accept & capacity locks | Done | `src/modules/dispatch/dispatch.service.js`, `src/modules/dispatch/dispatch.worker.js` |
| **M5** | Live SSE tracking (`GET /api/orders/:id/track`) with dynamic ETA | Done | `src/modules/realtime/realtime.routes.js`, `src/modules/realtime/realtime.hub.js`, `src/common/geo.js` |
| **M6** | Raw-body HMAC-SHA256 payment webhook, replay window, dedup, payment-first gate | Done | `src/modules/payments/payments.service.js`, `src/modules/payments/payments.routes.js` |
| **M7** | Grounded tool-calling AI support (`POST /api/support/ask`) + ops delay classification | Done | `src/modules/support/support.service.js`, `src/modules/support/support.tools.js` |
| **G1** | Integration & concurrency race test suite | Done | `tests/integration/tomato.test.js`, `tests/integration/bonus.test.js` |
| **G2** | 100-rider / 300-order load simulator with Postgres invariant checks | Done | `scripts/simulate.js` |
| **Bonus 1** | Per-actor Redis Lua sliding-window rate limiting with route-group buckets | Done | `src/common/rate-limit.js` |
| **Bonus 2** | Route-aware 2-order batching (pickup proximity + cosine/detour scoring) | Done | `src/common/geo.js`, `src/modules/dispatch/dispatch.service.js` |
| **Bonus 3** | Surge-aware geo-cell dispatch tuning & `GET /api/dispatch/surge` | Done | `src/modules/dispatch/surge.service.js`, `src/modules/dispatch/dispatch.routes.js` |

### Verified Test & Simulator Numbers
- **Integration & Concurrency Suite (`npm test`):** **2/2 files, 12/12 tests passed** (covering RBAC, idempotency replay/conflict, illegal transitions, forged/expired/duplicate webhooks, Redis GEO offline TTL, 20-way concurrent offer accept race, 5-way parallel accept against `capacity: 2`, 30s-style timeout + late-accept `409 OFFER_EXPIRED`, SSE live tracking + ETA, grounded AI support, rate limiting `429`, route batching, and `HIGH` surge detection).
- **Evaluator-Scale Load Simulator (`npm run simulate -- --riders 100 --orders 300 --duration 120`):**
  - **Orders created / assigned / delivered:** `300 / 300 / 300` in `81.4s`
  - **Location pings sent:** `1,600` (100 moving riders, 100% Redis-only)
  - **Max concurrent orders per rider:** `2` (capacity `2`)
  - **Double assignments:** `0`
  - **Capacity overflows:** `0`
  - **Unexpected `429`s:** `0`
  - **Dispatch latency:** `p50 = 215ms`, `p95 = 1057ms`

---

## Testing & Load Simulation Commands

```bash
# Integration & concurrency race tests (requires Postgres & Redis)
npm test

# Quick simulator pass (100 riders, 200 orders, 20s)
npm run simulate -- --riders 100 --orders 200 --duration 20

# Full evaluator-scale stress run (100 riders, 300 orders, 120s)
npm run simulate -- --riders 100 --orders 300 --duration 120
```

---

## AI Usage Log

- **Tools Used:** Antigravity with Gemini models for architecture planning, modular scaffolding (Express, `pg`, `ioredis`, BullMQ, Zod, OpenAPI), integration/concurrency tests, load simulator, and documentation.
- **Human-Driven Decisions & Fixes Caught via Testing:**
  - Enforced that `payment.succeeded` strictly unlocks `PLACED → ACCEPTED` without auto-transitioning order status.
  - Designed the `rider:active_orders:<riderId>` Redis hash cache so 5-second GPS pings stay 100% Redis-only with zero PostgreSQL queries.
  - Caught and fixed three real issues during live testing and 300-order simulation: (1) precomputing bounding-box parameters in the surge demand SQL query for PostgreSQL type inference, (2) penalizing in-flight pending offers during dispatch scoring so burst orders fan out evenly across free riders, and (3) splitting rate limits into per-route-group buckets (`orders:create`, `orders:status`, `offers:accept`, `riders:ping`, `support:ask`) and raising `RATE_LIMIT_WRITE_MAX` to `1000`/min to eliminate 9 false `429`s seen in the initial 120s run.
  - Explicitly bound the HTTP server to `0.0.0.0` and added optional `DB_SSL` for cloud deployment health checks.
- **Verification:** Validated end-to-end with `npm test` (12/12 passing), `docker compose up --build` (live container `/health`, `/docs`, and evaluator contract checks), and the 100-rider / 300-order load simulator.

---

## What I'd Do Next

- **Road-network routing & ML ETA:** Replace Haversine + tortuosity factor with cached OSRM/Valhalla road distances and historical prep-time estimates per restaurant.
- **Standalone worker scaling & observability:** Extract `dispatch.worker.js` into an independently scalable worker process with OpenTelemetry traces, Prometheus metrics (dispatch latency, offer timeout rate, SSE active connections), and dead-letter queue alerting.
- **Multi-city sharding & GPS archival:** Partition `riders:geo` and surge cells by city/region key and asynchronously batch-flush rider telemetry from Redis Streams to cold object storage for analytics and dispute resolution.
