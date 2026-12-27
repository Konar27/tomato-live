import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

Object.assign(process.env, { DB_PATH: ':memory:', ENABLE_EVAL: 'true', PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test', OFFER_TTL_MS: '600', WORKER_INTERVAL_MS: '50', ANTHROPIC_API_KEY: '' });
const { createApp } = await import('../src/app.js');
const { startWorker } = await import('../src/dispatch.js');
const { get, all } = await import('../src/db.js');

let base, server, stop;
before(async () => {
  stop = startWorker();
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://localhost:${server.address().port}`;
});
after(() => { stop(); server.closeAllConnections(); server.close(); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, { token, body, headers = {}, method = body === undefined ? 'GET' : 'POST' } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(token && { authorization: `Bearer ${token}` }), ...headers },
    body: typeof body === 'string' ? body : body && JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}
function webhook(order, id = `evt_${order.id}`, secret = 'whsec_aiopen_r2_test', t = Math.floor(Date.now() / 1000)) {
  const body = JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  const v1 = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  return api('/api/payments/webhook', { body, headers: { 'x-signature': `t=${t},v1=${v1}` } });
}
// each test uses its own area so riders from one test are invisible to another
const actors = async (lat, riders, extra = {}) =>
  (await api('/api/eval/actors', { body: { riders, restaurants: 1, customers: 1, near: { lat, lng: 88 }, ...extra } })).data;
const ping = (r, lat) => api(`/api/riders/${r.id}/location`, { token: r.token, body: { lat, lng: 88 } });
const create = (a, key, body) => api('/api/orders', {
  token: a.customers[0].token, headers: { 'idempotency-key': key },
  body: body ?? { restaurant_id: a.restaurants[0].id, items: [{ name: 'biryani', qty: 1, price: 250 }] },
});
const setStatus = (id, token, status) => api(`/api/orders/${id}/status`, { token, body: { status } });
async function readyOrder(a, key) {
  const { data: order } = await create(a, key);
  assert.equal((await webhook(order)).status, 200);
  assert.equal((await setStatus(order.id, a.restaurants[0].token, 'ACCEPTED')).status, 200);
  assert.equal((await setStatus(order.id, a.restaurants[0].token, 'READY')).status, 200);
  return order;
}
const offers = async (r) => (await api(`/api/riders/${r.id}/offers`, { token: r.token })).data.offers;
const accept = (r, offerId) => api(`/api/riders/${r.id}/offers/${offerId}/accept`, { token: r.token, method: 'POST' });

test('idempotent creation and legal transitions only', async () => {
  const a = await actors(10, 0);
  const [x, y] = await Promise.all([create(a, 'k1'), create(a, 'k1')]);
  assert.equal(x.data.id, y.data.id);
  assert.equal((await create(a, 'k1', { restaurant_id: a.restaurants[0].id, total: 9 })).status, 409);
  assert.equal((await setStatus(x.data.id, a.restaurants[0].token, 'ACCEPTED')).data.error.code, 'PAYMENT_REQUIRED');
  assert.equal((await setStatus(x.data.id, a.restaurants[0].token, 'DELIVERED')).data.error.code, 'ILLEGAL_TRANSITION');
});

test('webhook rejects forged, stale and replayed events', async () => {
  const a = await actors(11, 0);
  const { data: order } = await create(a, 'k2');
  assert.equal((await webhook(order, 'e1', 'wrong')).status, 401);
  assert.equal((await webhook(order, 'e1', undefined, 1000)).status, 401);
  assert.equal((await webhook(order, 'e1')).status, 200);
  assert.equal((await webhook(order, 'e1')).status, 409);
});

test('timeout moves to the next rider and a late accept is refused', async () => {
  const a = await actors(12, 2);
  const [near, far] = a.riders;
  await ping(near, 12.001); await ping(far, 12.01);
  await readyOrder(a, 'k3');
  await sleep(200);
  const [first] = await offers(near);
  assert.ok(first);
  await sleep(600);
  assert.equal((await accept(near, first.offer_id)).data.error.code, 'OFFER_EXPIRED');
  const [second] = await offers(far);
  assert.ok(second);
  assert.equal((await accept(far, second.offer_id)).status, 200);
});

test('parallel accepts: one assignment per order, never above capacity', async () => {
  const a = await actors(13, 5, { rider_capacity: 2 });
  await Promise.all(a.riders.map((r) => ping(r, 13.001)));
  await Promise.all(Array.from({ length: 14 }, (_, i) => readyOrder(a, `race${i}`)));
  await sleep(150);
  const results = await Promise.all(a.riders.map(async (r) => {
    const list = await offers(r);
    return Promise.all(list.flatMap((o) => [accept(r, o.offer_id), accept(r, o.offer_id)]));
  }));
  assert.ok(results.flat().every((x) => x.status === 200));
  const loads = all('SELECT rider_id, COUNT(*) AS n FROM orders WHERE rider_id IS NOT NULL AND pickup_lat BETWEEN 12.9 AND 13.1 GROUP BY rider_id');
  assert.equal(loads.reduce((s, l) => s + l.n, 0), 10);
  assert.ok(loads.every((l) => l.n <= 2));
  assert.equal(get("SELECT COUNT(*) AS n FROM (SELECT order_id FROM offers WHERE status='accepted' GROUP BY order_id HAVING COUNT(*)>1)").n, 0);
});

test('tracking stream, delivery and grounded support', async () => {
  const a = await actors(14, 1);
  const [r] = a.riders;
  await ping(r, 14.001);
  const order = await readyOrder(a, 'k5');
  await sleep(200);
  assert.equal((await accept(r, (await offers(r))[0].offer_id)).status, 200);
  const stream = await fetch(`${base}/api/orders/${order.id}/track?token=${a.customers[0].token}`);
  const reader = stream.body.getReader();
  const read = async () => new TextDecoder().decode((await reader.read()).value);
  assert.match(await read(), /event: snapshot/);
  await ping(r, 14.002);
  assert.match(await read(), /event: location[\s\S]*eta_seconds/);
  await reader.cancel();
  const help = await api('/api/support/ask', { token: a.customers[0].token, body: { question: 'where is my order?' } });
  assert.equal(help.data.status, 'READY');
  assert.ok(help.data.tool_calls.includes('get_order'));
  assert.equal((await setStatus(order.id, r.token, 'PICKED_UP')).status, 200);
  assert.equal((await setStatus(order.id, r.token, 'DELIVERED')).status, 200);
});
