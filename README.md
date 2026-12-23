# Tomato Live

Order dispatch and live tracking backend for a food delivery service: 50,000 orders a day in one city, the nearest free rider assigned within seconds, and customers watching the rider move.

- **Live:** [demo page](https://tomato-live-production-709515cb.up.railway.app), [API docs](https://tomato-live-production-709515cb.up.railway.app/docs), [dispatch stats](https://tomato-live-production-709515cb.up.railway.app/api/ops/stats), [health](https://tomato-live-production-709515cb.up.railway.app/health)
- **Stack:** Node 24 and TypeScript (run directly, no build step), Fastify, PostgreSQL, Redis, Claude for support answers (optional)

## Architecture

```mermaid
flowchart LR
  C[Customer] -->|orders, support| API
  R[Restaurant] -->|status| API
  D[Rider] -->|pings, accept| API
  P[Payment provider] -->|signed webhook| API
  API -->|"order change + job, one transaction"| PG[(Postgres<br/>orders, offers, jobs)]
  API -->|pings| RD[(Redis<br/>GEO, last seen, pub/sub)]
  PG -->|"NOTIFY, SKIP LOCKED"| W[Dispatch worker]
  RD -->|nearest online riders| W
  W -->|offers| PG
  RD -->|events| GW[SSE gateway]
  GW -->|status, location, ETA| C
```

One deployable, clear modules. `PROCESS_ROLE=api` or `worker` splits the same image into separate processes.

| Module | Job |
|---|---|
| `src/orders.ts` | State machine, idempotent creation |
| `src/dispatch.ts` | Queue worker, offers, accept, expiry, batching, surge |
| `src/locations.ts` | Redis GEO writes, nearest search, offline sweep |
| `src/tracking.ts`, `src/realtime.ts` | SSE gateway over Redis pub/sub |
| `src/payments.ts` | Webhook signature, replay guard |
| `src/support.ts`, `src/delays.ts` | Grounded support answers, delay reasons |

This is a backend project. The one page in `public/`, served at `/`, is an optional client: it uses only the public API, and nothing in `src/` depends on what it does. It opens on a live order it places itself, playing the restaurant, the riders and the payment; "Order something else" leads to the menus. Its restaurants and menus are sample data.

## Design questions

### How is double assignment prevented?

By the database, not by careful timing. Three independent guards:

1. **One live offer per order.** A partial unique index on `offers(order_id) WHERE status IN ('PENDING','ACCEPTED')`. A second live offer cannot be stored, so a second rider has nothing to accept.
2. **Capacity.** `riders.load` counts accepted orders *plus open offers*. The worker reserves a slot with `UPDATE ... SET load = load + 1 WHERE load < capacity` before it makes an offer, so accepting never overflows. A `CHECK (load BETWEEN 0 AND capacity)` backs it up.
3. **One change at a time per order.** Accept, expiry, cancel and dispatch all lock the order row first, so any two of them run one after the other. The lock order (order, offer, rider) is the same everywhere.

`GET /api/ops/stats` counts violations of the first two on live data. Both should always be 0.

### What if a rider accepts after the timeout?

They get `409 OFFER_EXPIRED` and nothing changes. The check uses the database clock while holding the order lock, so it is correct even if the expiry job is running late. If accept and expiry collide, whichever locks first wins and the other sees the result. The expiry job frees the rider's slot and queues the order for the next nearest rider. Someone who ignored or declined an order is asked again only when everyone in reach has been asked and a cool-down has passed. Repeating a *successful* accept returns 200, so a retry after a dropped connection is safe.

### How do location writes scale?

A ping is one Redis round trip (`GEOADD`, `ZADD`, `PUBLISH` and a flood counter) and never touches Postgres. Each rider holds one entry that is overwritten, so memory depends on the number of riders, not pings. 10,000 riders pinging every 5 s is 2,000 pings/s, well within a single Redis node. Beyond that, split the keys by city: dispatch only ever searches around one restaurant. A sweep removes riders silent for 60 s, and searches also check the last-seen time, so a stale rider is never offered an order between sweeps.

### Why is the queue in Postgres?

Because "the order is READY" and "dispatch this order" then commit together. With a separate broker, a crash between the two loses or invents a job. `FOR UPDATE SKIP LOCKED` lets several workers share the queue, `NOTIFY` wakes them at once, and a job whose worker dies goes back automatically. 50,000 orders a day is about 0.6 jobs a second on average, far from the limits of this approach.

## Rules

| From | To | Who |
|---|---|---|
| PLACED | ACCEPTED | restaurant, only after payment |
| ACCEPTED | READY | restaurant |
| READY | PICKED_UP | the assigned rider |
| PICKED_UP | DELIVERED | the assigned rider |
| PLACED, ACCEPTED | CANCELLED | customer, restaurant |
| READY | CANCELLED | restaurant |

An admin may take any legal step. Everything else is `409 ILLEGAL_TRANSITION`. Cancelling a paid order sets `payment_status` to `REFUND_DUE`.

- **Idempotency:** the same `Idempotency-Key` returns the first order (200, `Idempotent-Replayed: true`); with a different body it is a 409. A unique index enforces it, so parallel retries are safe too.
- **Webhook:** the HMAC is checked over the raw bytes in constant time, and the timestamp must be within 5 minutes. The event id is a primary key written in the same transaction as the payment, so a replay changes nothing. The amount must match the order total.
- **Errors:** always `{"error": {"code", "message", "details"?, "request_id"}}`.

## Live tracking

`GET /api/orders/:id/track` is a Server-Sent Events stream. Send the token as a bearer header, or as `?token=` from a browser `EventSource`.

```
event: location
data: {"type":"location","order_id":"…","status":"PICKED_UP","rider":{"id":"…","lat":12.98,"lng":77.6,"online":true},
       "location":{"lat":12.98,"lng":77.6},"distance_m":1188,"eta_seconds":257,"eta_minutes":5,"eta_at":"…"}
```

Events are `snapshot`, `payment`, `status`, `dispatch`, `assigned`, `location`, `rider_offline` and `end`. Each one carries the full state, so a client that reconnects has missed nothing. A fresh snapshot goes out every 15 s.

The ETA adds up what is left: kitchen time, rider to restaurant, handover, restaurant to customer. Travel uses straight-line distance × 1.3 at 22 km/h; a routing service would replace `travelS` in `src/geo.ts`.

## AI support

`POST /api/support/ask` with `{"question": "why is it late?"}` and optionally `order_id`.

- Two tools, `get_order_status` and `get_delay_reasons`, read live data under the caller's own permissions. The model takes no order id from the text it writes, so a prompt cannot reach someone else's order.
- The response's `status`, `eta_minutes` and `delay` fields come from the database, never from the model. `tool_calls` shows every lookup.
- Model text that claims a state or a number of minutes the tools did not return is thrown away, and a rules engine answers from the same tools.
- With no `ANTHROPIC_API_KEY`, the rules engine answers everything. The `engine` field says which one replied.

Delay reasons (`KITCHEN_DELAY`, `NO_RIDER_AVAILABLE`, `RIDERS_NOT_RESPONDING`, `SLOW_TRANSIT` and others) come from comparing each stage's duration with its allowance. `GET /api/ops/delays` totals them for admins.

## Bonus features

- **Batching:** an order goes to a rider already collecting within 300 m for a drop within 1.5 km, if they are at most 500 m farther than the nearest rider.
- **Surge:** when waiting orders outnumber free slots nearby, the search goes straight to the maximum radius, batching accepts a longer detour, and offers carry a `surge_multiplier` up to 2.
- **Rate limiting:** shared through Redis on login, ordering, pings and support. Blocked calls get a 429 with `Retry-After`.

## Run it

```sh
docker compose up --build        # everything, on http://localhost:3000
```

For development:

```sh
docker compose up -d postgres redis
npm install
cp .env.example .env
npm run dev
npm test                         # needs Postgres and Redis from the line above
npm run simulate -- --orders 200 --riders 100 --seconds 30
```

The tests run against real Postgres and Redis with two workers sharing the queue. They cover accept racing expiry and cancel, 60 orders over 20 riders with every accept sent three times, parallel idempotent creates, and forged, stale and replayed webhooks.

Simulator result on the live deployment at the brief's load (300 orders in 2 minutes, 100 riders, over the internet): 300 delivered, zero double assignments, zero riders over capacity, median 1.3 s from READY to accepted.

On one container limited to 0.5 CPU and 512 MB (300 orders in 60 s, 100 riders polling every second): all delivered, zero double assignments, median about 1 s from READY to accepted. Both times include the riders' one-second polling.

## Configuration

See `.env.example`. For evaluation, set `EVAL_HOOKS_ENABLED=true` and `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`. Both the eval hook and the mock provider (`POST /api/payments/pay`) are off by default, and must stay off in real production: the hook hands out tokens to anyone.

`railway.json` and `render.yaml` hold deployment settings. Render's free 0.1 CPU is too slow for the full simulator; use at least 0.5 CPU.

## Known limits

- Item prices come from the client, because a menu service is outside the brief. Refunds are flagged, not sent.
- A rider who accepts and then vanishes is reported as `RIDER_OFFLINE`; an admin has to step in. There is no automatic reassignment after acceptance.
- An order without a `drop` gets an assumed point about 1.5 km away, marked `drop_estimated: true`.
