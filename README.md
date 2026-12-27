# Tomato Live

Order dispatch and live tracking backend. Node 22, SQLite (built in), Server-Sent Events. No npm dependencies.

## Setup

```bash
cp .env.example .env
npm start          # http://localhost:3000, API docs at /docs
npm test           # integration tests, including dispatch races
npm run simulate   # 200 orders, 100 moving riders (server must be running)
```

Against a deployment: `BASE_URL=https://your-app.onrender.com npm run simulate`

## Test logins

Password for all: `tomato-demo-123` (unless `SEED_PASSWORD` / `ADMIN_PASSWORD` are set).

| Role | Email |
|---|---|
| Customer | customer@tomato.test |
| Restaurant | restaurant@tomato.test |
| Rider | rider@tomato.test |
| Admin | admin@tomato.test |

## Order flow

1. Log in: `POST /api/auth/login`, then send `Authorization: Bearer <token>`.
2. Customer: `GET /api/restaurants`, then `POST /api/orders` with `Idempotency-Key` and
   `{"restaurant_id", "items":[{"name","qty","price"}], "dropoff":{"lat","lng"}}` (dropoff defaults to the customer's location).
3. Payment provider: `POST /api/payments/webhook` with `X-Signature`.
4. Restaurant: `POST /api/orders/:id/status` with `ACCEPTED`, later `READY`. Dispatch starts on `READY`.
5. Rider: ping `/location`, poll `/offers`, `accept` within 30 s, then set `PICKED_UP` and `DELIVERED`.

Prices come from the client because there is no menu service (a known limit).

## Live tracking channel (SSE)

`GET /api/orders/:id/track` with a bearer header, or `?token=<jwt>` for browser `EventSource`.
Events: `snapshot` (on connect), `status`, `location`. Each carries
`{order_id, status, rider_id, rider_location, eta_seconds}`. A keep-alive comment is sent every 15 s.

```bash
curl -N "$URL/api/orders/$ORDER_ID/track?token=$TOKEN"
```

## Cancellation rules

| From | Who may cancel |
|---|---|
| PLACED, ACCEPTED | customer, restaurant, admin |
| READY | admin |
| PICKED_UP, DELIVERED | nobody |

A paid order that is cancelled is marked `refund_due`.

## Feature status

| Item | Status |
|---|---|
| M1 auth, roles, validation, one error format | Done |
| M2 state machine, idempotent creation | Done |
| M3 location store, offline after 60 s | Done (in-memory grid, single instance) |
| M4 queued dispatch, 30 s timeout, capacity | Done |
| M5 live tracking and ETA | Done (straight-line estimate, not road routing) |
| M6 signed, idempotent webhook | Done |
| M7 support and delay classification | Done. Rule-based by default; LLM tool calling when `ANTHROPIC_API_KEY` is set (that path is not covered by tests) |
| G1 race tests, G2 simulator | Done |
| Bonus: batching, surge-aware assignment, rate limiting | Done |

Support tools: `get_order`, `get_order_timeline`, `get_rider_location`, `get_eta`, `classify_delay`.
Ops view: `GET /api/admin/delays`. Batched stop order: `GET /api/riders/:id/route`.

## Deployment (Render)

New → Blueprint → select this repository (`render.yaml`).
Free instances sleep after 15 minutes without traffic and lose local files, so point an uptime monitor
at `/health` every 5 minutes. A redeploy or restart still resets the data; demo logins are re-created.

## AI usage log

| Date | Tool | What it did |
|---|---|---|
| 27 Dec 2026 | Claude (Anthropic) | Generated the design, source code, tests, simulator and docs from the problem statement. Ran the tests and a 300-order local simulation. |

Add your own review and changes here.
