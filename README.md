# Tomato Dispatch

Backend for Tomato's on-demand food delivery marketplace: customer/restaurant/rider/admin auth, an order state machine, idempotent payment webhooks, queue-driven dispatch, high-frequency rider locations, live SSE tracking with ETA, and grounded AI support with ops delay classification.

- **GitHub repository:** https://github.com/Jaay07/tomato-dispatch
- **Live API:** https://tomato-api-production-905dc385.up.railway.app
- **OpenAPI docs:** https://tomato-api-production-905dc385.up.railway.app/docs
- **Health:** https://tomato-api-production-905dc385.up.railway.app/health
- **OpenAPI JSON:** https://tomato-api-production-905dc385.up.railway.app/openapi.json

The live API runs on Railway Free with a fixed HTTPS URL and a persistent volume at `/app/data`. It is enabled with `EVAL_ENABLED=true` and `WEBHOOK_SECRET=whsec_aiopen_r2_test`. The demo admin login is `admin@tomato.dev` / `tomato-admin-2026` (change it outside a demo). Railway Free can sleep after a period without traffic; the first request after sleep may be slow.

## Quick start

Requires Node.js 22.5+ (Node 24 is used here). It uses the built-in `node:sqlite` module, so there is no native database dependency.

```bash
npm ci
npm run build

EVAL_ENABLED=true \
WEBHOOK_SECRET=whsec_aiopen_r2_test \
JWT_SECRET="$(openssl rand -hex 32)" \
ADMIN_EMAIL=admin@tomato.dev \
ADMIN_PASSWORD=tomato-admin-2026 \
PORT=3000 npm start
```

```bash
npm test          # 9 integration tests (API, races, expiry, offline, batching, SSE, support, rate limit)
```

Simulator (400+ concurrent requests, 100 moving riders pinging every 5 s):

```bash
npm run build
node dist/scripts/simulate.js \
  --base-url http://127.0.0.1:3000 \
  --webhook-secret whsec_aiopen_r2_test \
  --orders 200 --riders 100
```

Seen in this workspace: 200 orders / 100 riders completed in 3.2 s locally, and 300 orders / 100 riders completed in 8.6 s through the live tunnel, with 0 duplicate assignments and 0 failed orders.

## Architecture

One deployable Node/TypeScript process with clear modules and a SQLite database in WAL mode.

```
Customer/Restaurant/Rider/Admin
        │  JWT HTTP
        ▼
  Express API (src/app.ts, orders.ts, payments.ts, support.ts)
        │                         │
        │ READY -> INSERT job      │ rider ping (5 s)
        ▼                         ▼
  dispatch_jobs (durable)     rider_locations (upsert, bounding-box index, geohash)
        │                         │
        ▼                         │
  Dispatch worker (src/dispatch.ts) ──► offers + reservations ──► rider polls /accept
        │                                                    │
        │ status / payment / accept / location               │
        ▼                                                    ▼
  TrackingHub (SSE) ────────────────────────────────────► GET /api/orders/:id/track
        ▲
        │ signed HMAC webhook
  Mock payment provider ──► POST /api/payments/webhook (idempotent by event id)
```

| Module | Responsibility |
| --- | --- |
| `src/app.ts` | HTTP routes, auth/role guards, rate limits, consistent errors, OpenAPI docs |
| `src/orders.ts` | Idempotent order creation, legal transitions, role/payment rules, cancellation |
| `src/dispatch.ts` | Durable `dispatch_jobs` queue, worker, offer expiry, capacity-safe accept, batching, surge tie-break |
| `src/locationStore.ts` | In-place rider location upserts, bounding-box nearest candidates, offline sweep |
| `src/tracking.ts` | SSE subscriptions, snapshots, order updates, rider-location updates, heartbeats |
| `src/payments.ts` | Raw-body HMAC verification, timestamp tolerance, idempotent payment processing |
| `src/support.ts` | Support tools (`get_order`, `get_rider_location`, `classify_delay`, `classify_all_delays`), answer composer, delay classifier |
| `src/db.ts` | Schema, partial unique indexes, `BEGIN IMMEDIATE` transaction helper |
| `src/openapi.ts` | OpenAPI 3.0.3 specification served at `/openapi.json` and `/docs` |
| `tests/` | Integration tests, including dispatch races |
| `scripts/simulate.ts` | 200-order / 100-moving-rider simulator, also runs 300-order loads |

## Auth and roles

- JWT HS256, 24 h TTL. Send `Authorization: Bearer <token>`.
- Roles: `customer`, `restaurant`, `rider`, `admin`.
- `POST /api/auth/register` creates a customer (default), restaurant or rider. Riders may register with `lat`/`lng` and `capacity`; otherwise they start offline until their first location ping.
- `POST /api/auth/login` returns `{token, token_type, expires_in, user}`.
- `GET /api/auth/me` returns the user and actor profile.
- `POST /api/eval/actors` returns tokens for test actors when `EVAL_ENABLED=true`.
- Passwords use scrypt with per-user salts.
- Every error uses one format:
  ```json
  { "error": { "code": "VALIDATION_ERROR", "message": "Request body is invalid.", "details": [], "request_id": "..." } }
  ```
  This covers 400/401/402/403/404/409/413/429/500 responses and unknown routes.

## Order lifecycle

```
PLACED ──► ACCEPTED ──► READY ──► PICKED_UP ──► DELIVERED
   │           │           │
   └───────────┴───────────┴──► CANCELLED (role rules below)
```

| Transition | Who | Preconditions |
| --- | --- | --- |
| `PLACED -> ACCEPTED` | owning restaurant, admin | `payment_status == "paid"`; otherwise `402 PAYMENT_REQUIRED` |
| `ACCEPTED -> READY` | owning restaurant, admin | Legal transition. Inserts a dispatch job in the same transaction; dispatch runs in the worker, never in the HTTP request |
| `READY -> PICKED_UP` | assigned rider, admin | A rider must have accepted an offer |
| `PICKED_UP -> DELIVERED` | assigned rider, admin | Legal transition; frees capacity |
| `PLACED/ACCEPTED -> CANCELLED` | owning customer, admin | Customer may cancel before READY; a paid order becomes `refund_pending` |
| `READY -> CANCELLED` | admin only | Pending offers are revoked and queued jobs removed |

Any other move returns `409 ILLEGAL_TRANSITION` with `{from, to, allowed}`. Unknown status strings return `400 VALIDATION_ERROR`. `POST /api/orders/:id/status` accepts `{"status":"..."}` and also `action`/`to` as aliases.

### Order creation and idempotency

`POST /api/orders` requires role `customer` and an `Idempotency-Key` header.

- Initial state: `status: "PLACED"`, `payment_status: "pending"`.
- `restaurant_id` is required. `total` is optional: if omitted it is derived from priced items, and falls back to `20.00` when neither total nor prices are sent. `total` is returned in major units and `total_cents` is also returned.
- `dropoff` can be `{lat, lng, address?}`, `dropoff_lat`/`dropoff_lng`, or omitted to use the customer's profile location.
- `items` accepts strings or `{name, qty|quantity, price|unit_price}`.
- `batchable: true` opts the order into two-order route batching.
- The request hash is canonical (sorted keys) over the normalized body. Repeating the key with the same body for the same customer returns the same order with `200` and `Idempotency-Replayed: true`. Reusing the key with a different body returns `409 IDEMPOTENCY_CONFLICT` with `existing_order_id`.
- Idempotency keys are scoped per customer. A partial unique index on `(customer_id, idempotency_key)` is the database backstop.

## Payment webhook

`POST /api/payments/webhook`, body:

```json
{"id":"evt_123","type":"payment.succeeded","data":{"order_id":"ord_...","amount":24.5}}
```

Header: `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`

- The route is mounted before `express.json()` and uses `express.raw()`, so HMAC runs over the exact raw bytes.
- Missing, malformed or forged signatures → `401 INVALID_SIGNATURE`.
- Timestamp more than `WEBHOOK_TOLERANCE_SECONDS` (default 300 s) from now → `401 WEBHOOK_TIMESTAMP_EXPIRED` (replay window).
- Event `id` is the idempotency key. Same id + same payload → `200` with `duplicate: true`; no second payment. Same id + a different payload → `409 WEBHOOK_EVENT_CONFLICT`.
- A second event id for an already-paid order → `200` with `duplicate: true, already_paid: true`; no second payment.
- `type` must be `payment.succeeded`; other types are recorded and ignored.
- `data.amount` must equal `order.total` (`400 PAYMENT_AMOUNT_MISMATCH` otherwise). A failed verification never marks the order paid.
- Payment marks `payment_status = "paid"` and leaves status `PLACED`. The restaurant still calls `/status` with `ACCEPTED`. That call returns `402 PAYMENT_REQUIRED` until payment succeeds.

Signing example in Node:

```js
const raw = JSON.stringify(payload);              // must be the exact bytes sent
const t = Math.floor(Date.now() / 1000);
const v1 = createHmac('sha256', 'whsec_aiopen_r2_test').update(`${t}.${raw}`).digest('hex');
await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Signature': `t=${t},v1=${v1}` }, body: raw });
```

## Dispatch and concurrency

1. `READY` inserts a row in `dispatch_jobs` in the same SQLite transaction. The HTTP handler then returns.
2. The worker polls the queue (25 ms, batches up to 25 jobs). Each tick runs in one `BEGIN IMMEDIATE` transaction:
   - expire overdue offers and enqueue their orders for the next rider;
   - mark riders silent for 60 s offline, revoke their pending offers and enqueue those orders;
   - claim due jobs and offer each order to the nearest eligible rider within `DISPATCH_RADIUS_M` (default 5 km).
3. Eligible means: online (last ping within 60 s), has a location, was never offered this order before, and has `capacity - active_orders - pending_offers >= 1`. `active_orders` counts assigned orders in `READY` or `PICKED_UP`; `pending_offers` counts live `PENDING` offers. Both count against the rider's capacity.
4. An offer lives for 30 s (`OFFER_TIMEOUT_MS`). `GET /api/riders/:id/offers` returns live offers with exactly `offer_id` and `order_id`. `POST /api/riders/:id/offers/:offerId/accept` accepts; `/decline` moves it to the next rider.
5. If no rider is eligible, the job is retried with backoff (250 ms up to 1 s) and by an immediate worker wake on the next location ping.

### How double assignment is prevented

Five independent guards, not just application checks:

1. **One live offer per order** — partial unique index `idx_offers_one_pending_per_order ON offers(order_id) WHERE status = 'PENDING'`. Two concurrent dispatch attempts cannot both insert a pending offer for one order.
2. **Single transaction per tick** — SQLite `BEGIN IMMEDIATE` serializes writers, including a second process sharing the database file.
3. **Reservations at offer time** — new offers count pending offers plus active orders, so capacity cannot be oversold before acceptance.
4. **Conditional accept** — accepting does `UPDATE offers SET status='ACCEPTED' WHERE id=? AND status='PENDING'` and `UPDATE orders SET rider_id=? WHERE id=? AND status='READY' AND rider_id IS NULL`. If either changes 0 rows, the whole transaction rolls back. The `offers(order_id, rider_id)` uniqueness prevents re-offering the same order to the same rider after expiry.
5. **Final capacity check inside accept** — `active_orders + other_pending_offers + offers_in_this_accept <= capacity`, otherwise `409 RIDER_CAPACITY_EXCEEDED`.

The integration test fires 24 parallel accepts for one offer: exactly one returns 200, 23 return 409, and the database has one accepted offer and one rider for that order. The 300-order live run reported 0 duplicate assignments.

### What happens when a rider accepts after the timeout

- Accept checks `expires_at <= now` inside its transaction.
- If the worker has already expired the offer, the accept returns `409 OFFER_EXPIRED` (or `409 OFFER_ALREADY_ACCEPTED` if another rider won) and changes nothing.
- If accept lands in the gap after expiry but before the worker's next tick, accept itself marks the offer (and its batch group) `EXPIRED`, enqueues the order again and returns `409 OFFER_EXPIRED` after committing. The worker then offers the order to the next eligible rider. The late rider is never assigned.
- If the rider went offline before accepting, accept returns `409 RIDER_OFFLINE`, revokes their pending offers and re-enqueues the order.

### Capacity, batching and surge (bonus)

- **Capacity:** counted at offer time and accept time; a rider with capacity 1 can hold one pending offer or one active order, never both. Capacity frees on `DELIVERED` or cancellation.
- **Batching:** set `batchable: true` on two orders. When both are READY, are from the same restaurant (pickup within 200 m) and drop-offs are within 2 km, the worker groups them into one `batch_group_id` for the nearest rider with at least 2 free slots. The rider sees two offers with the same group; accepting either atomically accepts both orders (same transaction, capacity-checked), so one route carries two meals. If no rider has 2 slots, dispatch falls back to single orders.
- **Surge-aware assignment:** `GET /api/surge?lat=&lng=` returns a multiplier from 1.0 to 1.5 based on unassigned READY orders within 1.2 km; the same value is exposed on every order. Dispatch uses it only inside a 50 m distance band, so a hotter nearby zone wins a tie without sending a rider far away. Totals are never changed silently.
- **Rate limiting:** fixed-window limits with `RateLimit-Limit/Remaining/Reset` and `Retry-After` headers and the standard 429 error body. Buckets: 120 location pings/min/rider, 600 order creates/min/customer, 600 accepts/min/rider, 120 support questions/min, 60 logins/5 min/IP, 30 registrations/5 min/IP, plus a 240,000/min/IP global guard. Eval actors are exempt. Disable with `RATE_LIMIT_ENABLED=false`.

## Rider location store

`POST /api/riders/:id/location` (rider self or admin) with `{"lat": 37.77, "lng": -122.41}`:

- Coordinates are validated (`lat` -90..90, `lng` -180..180).
- A ping does one primary-key UPSERT into `rider_locations` (one row per rider, updated in place, no history growth) and one indexed `last_seen_at` update on `riders` in the same transaction. Write cost is constant per ping.
- `rider_locations` has a composite `(lat, lng)` index and an indexed `geohash(7)`. Nearest-rider search first filters a bounding box with the `(lat, lng)` index, then ranks the small candidate set with haversine distance in the worker.
- A ping marks the rider online immediately and pushes fresh ETA updates to any active order they carry.
- Riders silent for 60 s (`RIDER_OFFLINE_MS`) are marked offline by the worker. Their pending offers are revoked and those orders are re-queued. `GET /api/riders/:id` computes effective offline state from `last_seen_at` as well, so it is correct even before the sweep runs.

### How location writes scale

At the target of 100 riders pinging every 5 s, the write rate is 20 pings/s; each ping is two indexed writes in WAL mode. The live 300-order run with 100 moving riders completed in 8.6 s through the earlier local tunnel with 200 pings and 0 ping failures. For much larger cities, the same `SqliteLocationStore` interface can be replaced by Redis GEO (`GEOADD`/`GEOSEARCH`) or PostGIS: the worker and API only use `ping`, `getLocation`, `findOnlineRidersWithin` and `sweepOffline`. The indexed geohash is already stored for prefix-bucket sharding. If Redis is added, keep SQLite as the source of truth for orders/offers and use Redis only as the hot ephemeral location index; if multiple API instances are used, add pub/sub for the SSE hub and a shared rate-limit store (the current SSE hub and rate limiter are per-process, which matches the one-deployable design).

## Live tracking (SSE)

`GET /api/orders/:id/track` returns `text/event-stream`. Authorized for the owning customer, owning restaurant, assigned/offered rider, and admin. Send the JWT as `Authorization: Bearer ...`, or `?token=<JWT>` for `EventSource`.

Each message is a default SSE event (no `event:` line), so `EventSource.onmessage` receives all updates. The JSON is the full Order object at the top level plus:

```json
{
  "type": "snapshot | order_update | rider_location | payment_update",
  "event": "same as type",
  "order_id": "ord_...",
  "order": { "...full Order object..." },
  "status": "READY",
  "rider": { "id": "...", "lat": 37.7755, "lng": -122.419, "status": "online", "location_age_seconds": 1 },
  "eta_seconds": 390,
  "eta_at": "2026-12-23T10:22:01.000Z"
}
```

- First message: `type: "snapshot"`.
- On accept, status change and payment: `type: "order_update"` / `"payment_update"`.
- On every rider ping while the rider is assigned to a `READY` or `PICKED_UP` order: `type: "rider_location"` with the new `rider.lat/lng`, `eta_seconds` and `eta_at`.
- Heartbeat comment every 15 s keeps proxies from closing the stream.

ETA is deterministic and grounded in locations:

- `READY`: `(distance(rider, restaurant) + distance(restaurant, customer)) / ETA_SPEED_MPS + ETA_PICKUP_BUFFER_S` (5 m/s and 120 s by default, minimum 60 s).
- `PICKED_UP`: `distance(rider, customer) / ETA_SPEED_MPS` (minimum 30 s).
- `DELIVERED`: 0.
- Before a rider with a location is assigned: `null` (`eta_at: null`).

If a rider is offline, the last known location is still used, and `rider.status = "offline"`, `rider.location_stale = true`, `rider.location_age_seconds` tells the customer how old it is. The SSE test moves a rider toward the restaurant and then toward the customer and checks that ETA decreases, then becomes 0 on delivery.

## AI support and delay classification

`POST /api/support/ask` requires a JWT. Body: `{"question":"Where is my order?","order_id":"ord_..."}` (`message` and `query` are aliases for `question`; `orderId` is accepted). Customers may omit `order_id` to use their latest active order, then latest order. Access is enforced (customer owns order, restaurant owns order, rider is assigned or offered, admin any).

The service is a deterministic tool-calling orchestrator, so it needs no model API key and cannot hallucinate an order status:

- Tools: `get_order`, `get_rider_location`, `classify_delay`, `classify_all_delays`.
- The composer only formats values returned by those tools. It reports the real uppercase status, payment state, real rider name, real distance from the last location, its age, and the real ETA.
- Response: `{answer, intent, order_id, status, grounded: true, tool_calls: [{name, arguments, result}], data: {order, rider, delay?, report?}}`.
- Intents: `WHERE_IS_MY_ORDER`, `WHY_LATE`, `OPS_DELAYS` (admin aggregate question without `order_id`, e.g. "Classify delay reasons for ops").
- Example grounded answer: `Order ord_... is READY. The order is READY at Eval Restaurant 1. Rider Eval Rider 1 has accepted it and was 82 m from the restaurant at the latest location. The estimated arrival is in about 4 min (ETA ...).`
- If it is not late, it says so instead of inventing a delay. `why is it late?` early returns e.g. `Order ... is PLACED and is not late yet. It has been 12 seconds since it was placed; the expected total time is about 24 min...`

Delay classification uses order timestamps, rider liveness, travel distance and thresholds:

| Code | Signal |
| --- | --- |
| `PAYMENT_PENDING` | unpaid more than 5 min |
| `RESTAURANT_NOT_ACCEPTING` | paid, still PLACED after 5 min |
| `RESTAURANT_PREP_SLOW` | ACCEPTED→READY over 20 min, or in ACCEPTED over 20 min |
| `RIDER_ASSIGNMENT_DELAY` | READY→assigned over 3 min |
| `NO_RIDER_AVAILABLE` | READY, no accepted rider, over 3 min |
| `RIDER_OFFLINE` | assigned rider offline while READY/PICKED_UP |
| `RIDER_SLOW_TO_PICKUP` | assigned→picked up over 10 min, or not picked up after 10 min |
| `DELIVERY_TOOK_TOO_LONG` | pickup→delivery leg over 1.5× expected travel + 5 min |
| `BEHIND_EXPECTED_TIME` | total elapsed over expected (15 min prep + 3 min assign + travel + 5 min buffer) when no stage signal fired |

Ops endpoints (admin JWT):
- `POST /api/support/classify-delays` with `{order_ids?: [...], include_delivered?: false}`
- `GET /api/ops/delays?include_delivered=false&order_ids=a,b`

Both return `{analysed_orders, active_orders, delayed_orders, on_time_orders, by_reason, primary_reason_counts, orders:[{order_id,status,is_late,primary_reason,reasons,elapsed_seconds,expected_seconds,...}]}`.

## Test hooks

### Eval actors

`POST /api/eval/actors` — enabled with `EVAL_ENABLED=true` (aliases: `ENABLE_EVAL_ACTORS`, `EVAL_ACTORS_ENABLED`). Outside `NODE_ENV=production` it defaults on; the live deployment explicitly sets it true. Disabled returns `404 EVAL_DISABLED`.

Request:

```json
{"riders": 100, "restaurants": 4, "customers": 300, "near": {"lat": 37.7749, "lng": -122.4194}, "rider_capacity": 2}
```

Response has exactly the documented keys:

```json
{
  "riders": [{"id": "rider_...", "token": "eyJ...", "capacity": 2}],
  "restaurants": [{"id": "rest_...", "token": "eyJ..."}],
  "customers": [{"id": "cust_...", "token": "eyJ..."}]
}
```

Riders start online with a small deterministic offset around `near` and `rider_capacity`. Restaurants sit at `near`; customers are offset around `near`. All tokens are normal JWTs signed with the deployment secret. Keep pinging riders every 5 s; without pings they go offline after 60 s.

### Rider offers

`GET /api/riders/:id/offers` returns exactly:

```json
{"offers": [{"offer_id": "off_...", "order_id": "ord_..."}]}
```

Only unexpired `PENDING` offers are listed.

### Webhook secret

The live deployment runs with `WEBHOOK_SECRET=whsec_aiopen_r2_test`, so events signed with that secret verify.

## Deployment

### Railway (free host with persistent volume)

The live deployment is a Railway project (`tomato-dispatch`) with one service (`tomato-api`) built from the root `Dockerfile` on branch `main`, one replica, and a volume mounted at `/app/data`. The service uses `/health` as its health check, the public domain `tomato-api-production-905dc385.up.railway.app`, and the environment variables listed below.

Railway configuration is not stored in the repository; it lives in the Railway dashboard/service settings. Set `PORT=3000` and `HOST=::` explicitly: Railway injects its own `PORT` and routes edge traffic over IPv6, so the public domain target port is 3000 and the app must bind both IPv4 and IPv6. The Docker entrypoint fixes ownership of the mounted volume and runs the API as non-root `node`. Keep one replica because SQLite is a local file.

Free plan notes: no card is needed, the plan includes a small monthly usage credit, one volume, and sleep when idle. The first request after sleep may be slow or return 502 while the service wakes.

### Render (paid alternative with persistent disk)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/Jaay07/tomato-dispatch)

`render.yaml` defines one always-on Docker web service (`tomato-dispatch`) with a fixed HTTPS `*.onrender.com` URL and a 1 GB persistent disk mounted at `/app/data`. A persistent disk requires a paid instance type: the Starter plan costs $7/month, plus $0.25/month for 1 GB at current Render pricing. Render Free cannot attach a disk.

The Blueprint sets `NODE_ENV=production`, `PORT=10000`, `HOST=0.0.0.0`, `DB_PATH=/app/data/tomato.db`, `EVAL_ENABLED=true`, `WEBHOOK_SECRET=whsec_aiopen_r2_test`, the demo admin login, and a generated random `JWT_SECRET`. Render forwards HTTPS traffic to `0.0.0.0:$PORT`. The container starts as root only long enough for `docker-entrypoint.sh` to fix ownership of `/app/data`, then drops to the non-root `node` user with `gosu`.

1. Sign in to Render with GitHub. Public repositories do not need the Render GitHub App installed.
2. Open the Deploy to Render link above and confirm the Starter plan and the 1 GB disk.
3. Click **Apply** and wait for `/health` to pass. The fixed HTTPS service URL appears in the Render dashboard.
4. Keep one instance. A disk pins the service to a single instance and disables zero-downtime deploys.

### Docker

```bash
docker build -t tomato-dispatch .
docker run -d --name tomato -p 3000:3000 \
  -v tomato-data:/app/data \
  -e JWT_SECRET="$(openssl rand -hex 32)" \
  -e EVAL_ENABLED=true \
  -e WEBHOOK_SECRET=whsec_aiopen_r2_test \
  -e ADMIN_EMAIL=admin@tomato.dev \
  -e ADMIN_PASSWORD='change-this-password' \
  tomato-dispatch
```

The image stores SQLite in `/app/data` (volume). `docker-entrypoint.sh` fixes ownership of the mounted data directory and runs the API as non-root `node`. The healthcheck uses `$PORT` (default 3000), so the same image works on Railway and Render with their injected `PORT`. Keep one replica: SQLite is the durable store; add Redis/pub-sub before scaling the location store, SSE hub and rate limiter horizontally.

### Environment variables

| Variable | Default | Notes |
| --- | --- | --- |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | HTTP listener |
| `DB_PATH` | `./data/tomato.db` | SQLite file; `:memory:` for tests |
| `JWT_SECRET` | dev fallback | Set a long random value in production |
| `JWT_TTL_SECONDS` | `86400` | Token lifetime |
| `EVAL_ENABLED` | on outside production | Enables `POST /api/eval/actors` |
| `WEBHOOK_SECRET` | empty | Rejects webhooks when empty; live value is `whsec_aiopen_r2_test` |
| `WEBHOOK_TOLERANCE_SECONDS` | `300` | Replay timestamp window |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | unset | Seeds an admin on startup when both are set |
| `DISPATCH_RADIUS_M` | `5000` | Offer radius around the restaurant |
| `OFFER_TIMEOUT_MS` | `30000` | Accept deadline |
| `RIDER_OFFLINE_MS` | `60000` | Silence before a rider is offline |
| `WORKER_POLL_MS` / `WORKER_BATCH_SIZE` | `25` / `25` | Dispatch worker queue poll and batch |
| `ETA_SPEED_MPS` / `ETA_PICKUP_BUFFER_S` | `5` / `120` | ETA model |
| `RATE_LIMIT_ENABLED` | `true` | Toggle rate limits |

## Contract summary

| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| `POST` | `/api/orders` | customer | `Idempotency-Key` required; returns Order at top level |
| `POST` | `/api/orders/:id/status` | restaurant / rider / customer / admin | Legal transition rules; returns updated Order |
| `POST` | `/api/riders/:id/location` | rider self / admin | Ping; online + SSE ETA push |
| `GET` | `/api/riders/:id/offers` | rider self / admin | `{offers:[{offer_id,order_id}]}` |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | rider self | Atomic; returns `{offer_id, order, orders, order_ids, batch}` |
| `POST` | `/api/riders/:id/offers/:offerId/decline` | rider self | Moves the order to the next rider |
| `GET` | `/api/orders/:id` | owner / assigned rider / admin | Full Order JSON with `id`, `status`, `total`, `rider`, ETA |
| `GET` | `/api/orders/:id/track` | owner / restaurant / rider / admin | SSE stream |
| `POST` | `/api/payments/webhook` | `X-Signature` | Signed, idempotent payment.succeeded |
| `POST` | `/api/support/ask` | any authenticated role | Grounded answer + tool calls |
| `POST` | `/api/support/classify-delays` | admin | Ops delay report |
| `POST` | `/api/eval/actors` | none, flag-gated | Test actors |
| `POST` | `/api/auth/register`, `/api/auth/login` | none | Accounts + JWT |
| `GET` | `/api/auth/me`, `/api/riders/:id` | authenticated | Profile / rider state |
| `GET` | `/api/surge?lat=&lng=` | none | Bonus surge quote |
| `GET` | `/api/ops/delays` | admin | Ops delay report |
| `GET` | `/health`, `/docs`, `/openapi.json` | none | Health and docs |

Order JSON always includes `id`, `status`, `total` (plus `total_cents`, `payment_status`, restaurant/pickup/dropoff, items, rider with live location, ETA fields, timestamps, batch fields, `surge_multiplier`, `cancel_reason`).

## Tests

`.github/workflows/ci.yml` runs on pushes to `main`, pull requests, and manual dispatch:

- **Clean-clone tests:** checkout on Ubuntu, Node 24, `npm ci`, and `npm test`.
- **Docker build and smoke test:** build the image, start it with a named volume at `/app/data`, check `/health`, `/docs` and `/openapi.json`, run the end-to-end simulator inside the container, restart the container, and verify through `/api/ops/delays?include_delivered=true` that the orders survived the restart on the disk.

`npm test` builds TypeScript and runs Node's built-in test runner: 9 tests, all passing:

1. Auth/roles, validation, docs at `/docs`, `/openapi.json`, consistent error shape, eval flag off.
2. Idempotent order creation, conflict, payment gating, forged/wrong-amount/expired webhook rejection, replay idempotency, event conflict, access control, legal and illegal transitions, cancellation.
3. Nearest-rider dispatch, capacity reservation for a second order, 24-way parallel accept race (1 winner / 23 conflicts), database invariants.
4. 250 ms offer expiry → next rider, late accept rejected, one accepted offer.
5. 600 ms silence → offline sweep, pending offer revoked, order re-dispatched, offline accept rejected.
6. Two-order batching on one capacity-2 rider, one accept, shared batch group.
7. Rate limiting (121st ping → 429 with standard error and headers).
8. Grounded support answers (PLACED/READY/DELIVERED), early "why late" not invented, synthetic 6-minute READY delay classified as `NO_RIDER_AVAILABLE`, admin ops report.
9. SSE snapshot, assignment, live location events with decreasing ETA, pickup/delivery events, offline-safe query token auth.

## Known limits

- SSE hub, rate limiter, worker wakeups and in-process queue polling are single-process by design; SQLite transactions and indexes keep state safe, but multi-replica deployments need Redis/pub-sub.
- The payment provider is a mock; refunds set `refund_pending` and are not sent to a provider.
- No LLM API key is used. Support is a deterministic tool-calling composer; an LLM can be layered on top later using the same tools.
- Railway Free sleeps when idle; the database persists on the volume, but the first request after sleep may be slow. SQLite allows one replica only.
