# Architecture

One deployable Node process with separate modules.

```mermaid
flowchart LR
  C[Customer / Restaurant / Rider] -->|REST| API[app.js: auth, validation, rate limit]
  P[Payment provider] -->|signed webhook| PAY[payments.js]
  API --> ORD[orders.js: state machine]
  API --> GEO[(geo.js: in-memory grid)]
  API --> SUP[support.js: tools + optional LLM]
  ORD --> DB[(SQLite)]
  PAY --> DB
  SUP --> DB
  ORD -->|enqueue| Q[(jobs table)]
  W[dispatch.js worker, every 200 ms] --> Q
  W --> GEO
  W --> DB
  RT[realtime.js: SSE + ETA] -->|status, location| C
  ORD --> RT
  GEO --> RT
```

## Data model

| Table | Key columns |
|---|---|
| users | id, role, email, scrypt password, location, capacity |
| orders | id, customer, restaurant, rider, status, total, pickup, dropoff, payment_status |
| offers | id, order, rider, status, expires_at |
| order_events | order, type, at (audit trail, used by support) |
| jobs | order (unique), run_at |
| idempotency_keys | (customer, key) primary key, body hash, order |
| webhook_events | provider event id (primary key) |

## How double assignment is prevented

1. A partial unique index allows at most one `pending` or `accepted` offer per order.
2. Dispatch and accept each run in one synchronous transaction in a single process, so they cannot interleave.
3. Accept updates the order only `WHERE rider_id IS NULL AND status = 'READY'`.
4. Pending offers count towards capacity, so a rider is never offered more than they can carry. Accept checks capacity again.

## Accept after the timeout

Accept compares `expires_at` with the current time itself, so it returns `409 OFFER_EXPIRED` even if the worker
has not swept the offer yet. The worker marks it expired and re-queues the order. That rider is skipped for this
order for 2 minutes.

## How location writes scale

A ping updates one map entry and one grid cell: O(1), no disk write. 1,000 riders at one ping per 5 s is about
200 writes/s. The grid search reads only the cells inside the radius. Positions are lost on restart and return
within 5 s. To run several instances, replace `geo.js` with Redis GEO (`GEOADD`, `GEOSEARCH`, a TTL key for
liveness) and fan SSE events out over Redis pub/sub.

## Trade-offs

- SQLite plus one process: simple and strongly consistent, but no horizontal scaling. Next step: PostgreSQL with
  `SELECT ... FOR UPDATE SKIP LOCKED` for the queue and a row lock on the rider for capacity.
- The queue is a table polled every 200 ms: durable, with no extra service.
- Offers are sequential (one rider at a time): no wasted offers, but slower when riders do not respond.
- A replayed webhook returns 409. A real provider that retries on non-2xx would prefer 200.
- ETA is straight-line distance × 1.3 at the rider's observed speed, plus remaining preparation time.
- Surge = waiting ready orders per online rider. Above 1, the radius grows 1.5× and batching is favoured.
- Batching: same pickup area (500 m) and dropoffs within 2 km.
- LLM support answers must come after tool calls and are rejected if they claim a different status. This is a
  safety net, not a proof; the response always includes the real `status` field.
