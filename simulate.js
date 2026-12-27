// Usage: BASE_URL=https://your-app node scripts/simulate.js   (server needs ENABLE_EVAL=true)
import { createHmac } from 'node:crypto';

const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const ORDERS = Number(process.env.ORDERS ?? 200), RIDERS = Number(process.env.RIDERS ?? 100);
const SPREAD_MS = Number(process.env.SPREAD_MS ?? 60000);
const near = { lat: 22.5726, lng: 88.3639 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let errors = 0;

async function api(path, { token, body, headers = {}, method } = {}) {
  try {
    const res = await fetch(BASE + path, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: { ...(token && { authorization: `Bearer ${token}` }), ...headers },
      body: typeof body === 'string' ? body : body && JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok && res.status !== 409) { errors++; console.error(res.status, path, data.error?.code); }
    return { ok: res.ok, data };
  } catch (err) {
    errors++;
    return { ok: false, data: {} };
  }
}

const { ok, data: actors } = await api('/api/eval/actors', { body: { riders: RIDERS, restaurants: 20, customers: 50, near, rider_capacity: 2 } });
if (!ok) throw new Error('Could not create actors. Is ENABLE_EVAL=true?');

const assignments = new Map(); // orderId -> riderId
const load = new Map();
let delivered = 0, doubles = 0, maxLoad = 0, done = false;

async function riderLoop(rider) {
  const pos = { lat: near.lat + (Math.random() - 0.5) * 0.02, lng: near.lng + (Math.random() - 0.5) * 0.02 };
  const carrying = [];
  let lastPing = 0;
  while (!done) {
    if (Date.now() - lastPing >= 5000) {
      pos.lat += (Math.random() - 0.5) * 0.0004; pos.lng += (Math.random() - 0.5) * 0.0004;
      await api(`/api/riders/${rider.id}/location`, { token: rider.token, body: pos });
      lastPing = Date.now();
    }
    const { data } = await api(`/api/riders/${rider.id}/offers`, { token: rider.token });
    for (const offer of data.offers ?? []) {
      const res = await api(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token, method: 'POST' });
      if (!res.ok) continue;
      if (assignments.has(offer.order_id)) doubles++;
      assignments.set(offer.order_id, rider.id);
      load.set(rider.id, (load.get(rider.id) ?? 0) + 1);
      maxLoad = Math.max(maxLoad, load.get(rider.id));
      carrying.push({ id: offer.order_id, due: Date.now() + 8000 + Math.random() * 8000 });
    }
    carrying.sort((a, b) => a.due - b.due);
    while (carrying.length && carrying[0].due <= Date.now()) {
      const { id } = carrying.shift();
      await api(`/api/orders/${id}/status`, { token: rider.token, body: { status: 'PICKED_UP' } });
      const res = await api(`/api/orders/${id}/status`, { token: rider.token, body: { status: 'DELIVERED' } });
      load.set(rider.id, load.get(rider.id) - 1);
      if (res.ok) delivered++;
    }
    await sleep(1000);
  }
}

async function placeOrder(i) {
  const restaurant = actors.restaurants[i % actors.restaurants.length];
  const { data: order } = await api('/api/orders', {
    token: actors.customers[i % actors.customers.length].token,
    headers: { 'idempotency-key': `sim-${Date.now()}-${i}` },
    body: { restaurant_id: restaurant.id, items: [{ name: 'meal', qty: 1, price: 200 }] },
  });
  const t = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({ id: `evt_${order.id}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  const v1 = createHmac('sha256', SECRET).update(`${t}.${body}`).digest('hex');
  await api('/api/payments/webhook', { body, headers: { 'x-signature': `t=${t},v1=${v1}` } });
  for (const status of ['ACCEPTED', 'READY']) await api(`/api/orders/${order.id}/status`, { token: restaurant.token, body: { status } });
}

const loops = actors.riders.map(riderLoop);
await sleep(1500);
const started = Date.now();
const placing = [];
for (let i = 0; i < ORDERS; i++) { placing.push(placeOrder(i)); await sleep(SPREAD_MS / ORDERS); }
await Promise.all(placing);
while (delivered < ORDERS && Date.now() - started < SPREAD_MS + 120000) await sleep(500);
done = true;
await Promise.all(loops);
console.log({ orders: ORDERS, assigned: assignments.size, delivered, double_assignments: doubles, max_rider_load: maxLoad, errors, seconds: Math.round((Date.now() - started) / 1000) });
process.exit(doubles || maxLoad > 2 || delivered < ORDERS ? 1 : 0);
