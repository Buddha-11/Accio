# Tomato Backend — Architecture & Design

This document describes the system architecture, data model, Redis key design, key engineering trade-offs, and concurrency walkthroughs for the **Tomato** food delivery backend.

---

## 1. System Architecture

```mermaid
flowchart TD
  Client["Clients & Evaluator (Customer / Restaurant / Rider / Admin)"]
  Webhook["Mock Payment Provider"]
  LLM["Gemini API (Optional)"]

  subgraph API["Tomato Single Deployable (Node.js / Express)"]
    Router["Express HTTP Router + Helmet + CORS + Pino"]
    RL["Redis Lua Sliding-Window Rate Limiter"]
    Auth["auth module (JWT + RBAC)"]
    Orders["orders module (State Machine + Idempotency)"]
    Payments["payments module (Raw-Body HMAC-SHA256)"]
    Locations["locations module (100% Redis-Only Pings)"]
    DispatchAPI["dispatch API (Offers + Atomic Accept + Surge)"]
    Realtime["realtime module (SSE Gateway + Ref-Counted Hub)"]
    Support["support module (Tool-Calling Grounded AI + Delay Classifier)"]
    Eval["eval module (ENABLE_EVAL_HOOKS Gate)"]
    Worker["BullMQ Async Dispatch Worker (dispatch-order + 30s offer-timeout)"]
    Pruner["Offline Rider Pruner (10s Sweep)"]
  end

  subgraph Data["State & Messaging Infrastructure"]
    PG[("PostgreSQL 16 (Orders, Offers, Riders, Events, Payments, Idempotency)")]
    Redis[("Redis 7 (GEO, 60s TTL, Active-Order Cache, Surge Cache, Pub/Sub, BullMQ, Rate Limits)")]
  end

  Client --> Router
  Webhook -->|"X-Signature raw body"| Payments
  Router --> RL
  RL --> Auth
  RL --> Orders
  RL --> Locations
  RL --> DispatchAPI
  Router --> Realtime
  RL --> Support
  Router --> Eval

  Auth --> PG
  Orders --> PG
  Orders -->|"Enqueue dispatch-order on READY"| Redis
  Orders -->|"Publish status events"| Redis
  Payments --> PG
  Locations -->|"GEOADD / EX 60 / Publish ETA (Zero DB)"| Redis
  DispatchAPI --> PG
  DispatchAPI -->|"Cache rider:active_orders + Publish assigned"| Redis
  Worker <-->|"BullMQ queue + 30s delayed timeout"| Redis
  Worker -->|"Capacity + Surge + Batch Scoring"| PG
  Pruner -->|"ZRANGEBYSCORE > 60s"| Redis
  Realtime <-->|"Pub/Sub order:track channel"| Redis
  Realtime -->|"Initial snapshot"| PG
  Support --> PG
  Support --> Redis
  Support -.->|"Read-only tools (fallback if unset)"| LLM
  Eval --> PG
  Eval -->|"Seed GEO + 60s TTL"| Redis
```

---

## 2. Order Lifecycle & Concurrency-Safe Dispatch

```mermaid
sequenceDiagram
  autonumber
  participant C as Customer
  participant API as Tomato API
  participant PG as PostgreSQL
  participant Pay as Payment Webhook
  participant R as Restaurant
  participant Q as BullMQ Worker
  participant RD1 as Rider 1 (Nearest)
  participant RD2 as Rider 2 (Next Nearest)

  C->>API: POST /api/orders (Idempotency-Key)
  API->>PG: Advisory lock + INSERT order (PLACED, payment=PENDING)
  API-->>C: 201 { id, status: "PLACED", total }

  R->>API: POST /api/orders/:id/status { status: "ACCEPTED" }
  API-->>R: 402 PAYMENT_REQUIRED (blocked before payment)

  Pay->>API: POST /api/payments/webhook (HMAC X-Signature)
  API->>PG: Dedup payment_events + SET payment_status='SUCCEEDED' (keeps PLACED)
  API-->>Pay: 200 { received: true }

  R->>API: POST /api/orders/:id/status { status: "ACCEPTED" }
  API->>PG: FOR UPDATE order -> ACCEPTED + order_events
  R->>API: POST /api/orders/:id/status { status: "READY" }
  API->>PG: FOR UPDATE order -> READY
  API->>Q: Enqueue dispatch-order job

  Q->>PG: Evaluate surge + capacity + batch route score
  Q->>PG: INSERT dispatch_offers (PENDING, expires_at = NOW + 30s)
  Q->>Q: Schedule delayed offer-timeout job (30s)

  alt Rider 1 accepts within 30s
    RD1->>API: POST /api/riders/:id/offers/:offerId/accept
    API->>PG: TX Lock orders -> riders -> dispatch_offers (FOR UPDATE)
    API->>PG: Assign rider + active_order_count++ + offer ACCEPTED
    API-->>RD1: 200 { accepted: true, order }
  else 30s timeout expires (or Rider 1 accepts late)
    Q->>PG: UPDATE dispatch_offers SET status='EXPIRED' WHERE status='PENDING'
    Q->>Q: Re-enqueue dispatch-order (excludes Rider 1)
    RD1->>API: Late accept at t=31s
    API->>PG: Check status='PENDING' AND expires_at > NOW() -> FALSE
    API-->>RD1: 409 OFFER_EXPIRED
    Q->>PG: INSERT dispatch_offers for Rider 2
    RD2->>API: Accept offer -> 200 { accepted: true }
  end

  RD2->>API: POST /api/riders/:id/location (every 5s, Redis-only -> SSE ETA)
  RD2->>API: POST /api/orders/:id/status { status: "PICKED_UP" }
  RD2->>API: POST /api/orders/:id/status { status: "DELIVERED" }
  API->>PG: DELIVERED + active_order_count-- + remove Redis active_orders
```

*Cancellation rules:* `PLACED` and `ACCEPTED` orders can be cancelled by the customer, restaurant, or admin; `READY` orders can be cancelled by the restaurant or admin. Cancelling an assigned order atomically cancels any `PENDING` offers, decrements `riders.active_order_count`, and removes the order from `rider:active_orders:<riderId>`. `DELIVERED` and `CANCELLED` are terminal states.

---

## 3. Data Model & Redis Key Layout

### PostgreSQL Schema (`src/db/migrations/001_init.sql`, `002_dispatch_metadata.sql`)

| Table | Purpose | Key Constraints & Indexes |
| :--- | :--- | :--- |
| `users` | All actors (`customer`, `restaurant`, `rider`, `admin`) | `email UNIQUE`, `CHECK (role IN (...))` |
| `restaurants` | Restaurant location & owner mapping | `owner_user_id FK users`, `idx_restaurants_owner` |
| `riders` | Rider capacity and active load (`id = users.id`) | `CHECK (capacity >= 1)`, `CHECK (active_order_count >= 0 AND active_order_count <= capacity)` |
| `orders` | Core order record & lifecycle timestamps | `CHECK (status IN (...))`, `CHECK (payment_status IN (...))`, `CHECK (total >= 0)` |
| `order_events` | Immutable audit trail of transitions & assignments | `idx_order_events_order (order_id, created_at)` |
| `idempotency_keys` | Cached responses for `POST /api/orders` retries | `PRIMARY KEY (user_id, key)`, stores `request_hash` |
| `payment_events` | Webhook event deduplication log | `event_id TEXT PRIMARY KEY` (`ON CONFLICT DO NOTHING`) |
| `dispatch_offers` | Offer lifecycle (`PENDING`/`ACCEPTED`/`EXPIRED`/...) + `metadata JSONB` | **Partial Unique 1:** `uq_dispatch_offers_one_pending_per_order` (`UNIQUE (order_id) WHERE status = 'PENDING'`)<br>**Partial Unique 2:** `uq_dispatch_offers_one_accepted_per_order` (`UNIQUE (order_id) WHERE status = 'ACCEPTED'`) |
| `support_delay_logs` | Ops log of AI support delay classifications | `order_id FK orders`, `delay_reason`, `order_status` |

### Redis Keys & Channels (`src/config/redis.js`, `src/common/rate-limit.js`, `src/modules/dispatch/surge.service.js`)

| Key / Channel | Type | TTL | Purpose |
| :--- | :--- | :--- | :--- |
| `riders:geo` | Sorted Set (GEO) | Persistent (pruned) | Live rider coordinates queried via `GEOSEARCH ... BYRADIUS ... ASC` |
| `rider:online:<riderId>` | String (JSON) | `60s` (`EX 60`) | Heartbeat `{ lat, lng, speedKmh, updatedAt }`; key expiry = offline |
| `riders:last_seen` | Sorted Set | Persistent (pruned) | Last ping Unix ms; 10s pruner removes stale members (`> 60s`) from `riders:geo` |
| `rider:active_orders:<riderId>` | Hash | Managed on transitions | Caches assigned order coords & status so location pings hit **zero** PostgreSQL queries |
| `order:track:<orderId>` | Pub/Sub Channel | Ephemeral | Streams `status`, `assigned`, and `location` + `eta_minutes` events to SSE subscribers |
| `surge:cell:<lat>:<lng>` | String (JSON) | `15s` (`EX 15`) | Cached demand/supply surge snapshot (`NORMAL`/`ELEVATED`/`HIGH`) per ~5.5 km cell |
| `rl:<bucket>:<actorId>` | Sorted Set | `60s` (`PEXPIRE`) | Atomic Lua sliding-window rate limiter (`orders:create`, `orders:status`, `offers:accept`, `riders:ping`, `support:ask`, `auth`) |
| `bull:tomato-dispatch:*` | BullMQ Keys | Managed by BullMQ | Async `dispatch-order` queue and 30s delayed `offer-timeout` jobs |

---

## 4. Key Engineering Trade-offs

| Decision | Alternative Considered | Why Chosen & Trade-off |
| :--- | :--- | :--- |
| **PostgreSQL `FOR UPDATE` + partial unique indexes + `CHECK` constraints** | Redis distributed locks (Redlock) | Keeps all assignment & capacity invariants strictly ACID in the source of truth with zero split-brain risk on Redis failover. Trade-off: brief row contention per order/rider, mitigated by short transactions and fixed lock ordering (`orders → riders → dispatch_offers`). |
| **100% Redis-only 5s location pings (`rider:active_orders:<id>`)** | Writing GPS pings to Postgres/PostGIS | Eliminates write amplification on PostgreSQL (hundreds to thousands of pings/sec stay O(log N) in-memory in Redis). Trade-off: historical GPS breadcrumb trails are not persisted unless an async archive stream is added later. |
| **Single deployable with in-process BullMQ worker** | Separate API and worker microservices | Simplifies deployment, local Docker Compose, and debugging while keeping dispatch 100% asynchronous outside HTTP request handlers. Trade-off: horizontal scaling is straightforward (BullMQ coordinates multiple instances via Redis), or the worker can be split into a standalone entrypoint later. |
| **SSE (`GET /api/orders/:id/track`) + ref-counted Redis Pub/Sub** | WebSockets | Order tracking is strictly server-to-client; SSE works natively over HTTP/1.1 & HTTP/2, traverses proxies cleanly, supports `?token=` for `EventSource`, and needs no extra WS protocol framing. Trade-off: unidirectional (sufficient for tracking). |
| **Per-actor Redis Lua sliding-window rate limits with route-group buckets** | Global per-IP rate limiting | Keying by authenticated `user.id` and separating route buckets (`orders:create`, `orders:status`, `offers:accept`, `riders:ping`, `support:ask`) prevents false throttling when a single load-test IP simulates 100 riders and 300 orders while still blocking per-actor abuse. |
| **Payment webhook unlocks `PLACED → ACCEPTED` (no auto-transition)** | Auto-transitioning to `ACCEPTED` on webhook | Preserves explicit restaurant acceptance responsibility while strictly enforcing the payment-first gate (`402 PAYMENT_REQUIRED` before `payment.succeeded`). |
| **Tool-calling AI support with deterministic DB-grounded fallback** | Unconstrained LLM prompt or LLM-only | Guarantees answers strictly reflect real PostgreSQL/Redis state via 4 read-only tools and never fail or hallucinate when `GEMINI_API_KEY` is unset in CI or local evaluation environments. |

---

## 5. Walkthrough Answers

### 1. How double assignment and capacity overflow are prevented
- **Dispatch stage (`src/modules/dispatch/dispatch.service.js`):** A PostgreSQL partial unique index `uq_dispatch_offers_one_pending_per_order` (`UNIQUE (order_id) WHERE status = 'PENDING'`) ensures at most one active offer exists per order at any moment, even if two BullMQ workers run concurrently (`23505` unique violation is caught cleanly). In-flight pending offers are also penalized during candidate scoring so concurrent orders fan out across free riders.
- **Accept stage (`acceptRiderOffer` in `src/modules/dispatch/dispatch.service.js`):** Executes inside a single PostgreSQL transaction locking rows in deterministic order — `orders` → `riders` → `dispatch_offers` (`FOR UPDATE`) — eliminating deadlocks. Inside the lock it asserts `offer.status === 'PENDING'`, `expires_at > NOW()`, `order.status === 'READY'`, `order.assigned_rider_id IS NULL`, and `rider.active_order_count < rider.capacity` before updating all three tables atomically.
- **Storage-level backstops (`src/db/migrations/001_init.sql`):** `uq_dispatch_offers_one_accepted_per_order` (`UNIQUE (order_id) WHERE status = 'ACCEPTED'`) and `CHECK (active_order_count >= 0 AND active_order_count <= capacity)` make double assignment or capacity overflow physically impossible.

### 2. What happens when a rider accepts after the 30-second timeout
- Every offer writes an authoritative `expires_at = NOW() + interval '30 seconds'` in PostgreSQL and schedules a BullMQ delayed `offer-timeout` job (`delay: 30000ms` in `src/modules/dispatch/dispatch.queue.js`).
- When the 30s timer fires, `processOfferTimeout` atomically runs `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = NOW() WHERE id = $1 AND status = 'PENDING' RETURNING order_id`. If a row is updated, it immediately enqueues `dispatch-order` to offer to the next nearest untried rider.
- If the original rider sends a late `POST /api/riders/:id/offers/:offerId/accept` at `t = 30.5s`—whether *before* or *after* the timeout job executes—`acceptRiderOffer` evaluates `(expires_at <= NOW()) AS is_expired` under `FOR UPDATE` using PostgreSQL's clock and rejects with `409 Conflict` (`OFFER_EXPIRED`), leaving the order and rider capacity untouched.

### 3. How location writes scale
- `POST /api/riders/:id/location` (`recordRiderLocation` in `src/modules/locations/locations.service.js`) performs **zero PostgreSQL reads or writes**.
- Each 5-second ping executes:
  1. One pipelined Redis read (`GET rider:online:<id>` + `HGETALL rider:active_orders:<id>`) to smooth rider speed and fetch active order destinations cached on assignment.
  2. One pipelined Redis write (`GEOADD riders:geo`, `SET rider:online:<id> EX 60`, `ZADD riders:last_seen`), keeping writes O(log N) in-memory.
  3. One pipelined Redis `PUBLISH` to `order:track:<orderId>` *only* if the rider currently has active assigned orders.
- Offline detection is O(1) via the 60s TTL on `rider:online:<id>` (double-checked via pipelined `MGET` during `findNearestOnlineRiders`), paired with a 10-second `ZRANGEBYSCORE` pruner (`pruneOfflineRiders`) that removes silent riders from `riders:geo`.
