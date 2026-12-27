import { createServer } from 'node:http';
import { config } from './config.js';
import { all, get, tx } from './db.js';
import { checkPassword, createUser, sign, verify } from './auth.js';
import { ping, position, onlineCount } from './geo.js';
import { publishRiderLocation, subscribe } from './realtime.js';
import { assertAccess, changeStatus, createOrder, findOrder, toJson } from './orders.js';
import { acceptOffer, offersFor, route as riderRoute, surge } from './dispatch.js';
import { handleWebhook } from './payments.js';
import { ask, delayReport } from './support.js';
import { docsHtml, openapi } from './openapi.js';
import { ApiError, fail, invalid, num, point, str } from './util.js';

const routes = [];
const add = (method, pattern, roles, handler) =>
  routes.push({ method, regex: new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}/?$`), roles, handler });

// Token bucket per key: protects against abuse without throttling normal load.
const buckets = new Map();
function limit(key, perSecond, burst) {
  const now = Date.now();
  const b = buckets.get(key) ?? { tokens: burst, at: now };
  b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 1000) * perSecond);
  b.at = now;
  buckets.set(key, b);
  if (b.tokens < 1) fail(429, 'RATE_LIMITED', 'Too many requests, slow down');
  b.tokens -= 1;
}

const ownRider = ({ user, params }) => {
  if (user.role !== 'admin' && user.id !== params.id) fail(403, 'FORBIDDEN', 'Not your rider account');
};

add('GET', '/', null, () => ({ name: 'Tomato Live', docs: '/docs', health: '/health' }));
add('GET', '/health', null, () => ({ ok: true, riders_online: onlineCount() }));
add('GET', '/openapi.json', null, () => openapi);

add('POST', '/api/auth/register', null, ({ body, ip }) => {
  limit(`auth:${ip}`, 1, 20);
  if (!['customer', 'restaurant', 'rider'].includes(body.role)) invalid('role must be customer, restaurant or rider');
  const email = str(body.email, 'email').toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) invalid('email is not valid');
  const password = str(body.password, 'password');
  if (password.length < 8) invalid('password must be at least 8 characters');
  const location = body.location ? point(body.location) : {};
  if (body.role === 'restaurant' && !body.location) invalid('restaurants need a location');
  if (get('SELECT 1 FROM users WHERE email = ?', email)) fail(409, 'EMAIL_TAKEN', 'Email already registered');
  const user = createUser({ role: body.role, email, password, ...location });
  return [201, { id: user.id, role: user.role, token: sign(user) }];
});

add('POST', '/api/auth/login', null, ({ body, ip }) => {
  limit(`auth:${ip}`, 1, 20);
  const user = get('SELECT * FROM users WHERE email = ?', str(body.email, 'email').toLowerCase());
  if (!user || !checkPassword(str(body.password, 'password'), user.password)) fail(401, 'UNAUTHORIZED', 'Wrong email or password');
  return { id: user.id, role: user.role, token: sign(user) };
});

add('GET', '/api/restaurants', 'any', () => ({
  restaurants: all("SELECT id, lat, lng FROM users WHERE role = 'restaurant' AND email IS NOT NULL LIMIT 50"),
}));

add('POST', '/api/orders', ['customer'], ({ user, body, req }) => {
  const { order, replayed } = createOrder(user, req.headers['idempotency-key'], body);
  return [replayed ? 200 : 201, toJson(order)];
});
add('GET', '/api/orders/:id', 'any', ({ user, params }) => {
  const order = findOrder(params.id);
  assertAccess(user, order);
  return toJson(order);
});
add('POST', '/api/orders/:id/status', 'any', ({ user, params, body }) =>
  toJson(changeStatus(user, params.id, str(body.status, 'status').toUpperCase())));
add('GET', '/api/orders/:id/track', 'any', ({ user, params, res }) => {
  const order = findOrder(params.id);
  assertAccess(user, order);
  subscribe(order, res);
});

add('POST', '/api/riders/:id/location', ['rider'], (ctx) => {
  ownRider(ctx);
  ping(ctx.params.id, point(ctx.body));
  publishRiderLocation(ctx.params.id);
  return { ok: true };
});
add('GET', '/api/riders/:id/offers', ['rider', 'admin'], (ctx) => { ownRider(ctx); return { offers: offersFor(ctx.params.id) }; });
add('POST', '/api/riders/:id/offers/:offerId/accept', ['rider'], (ctx) => {
  ownRider(ctx);
  return toJson(acceptOffer(ctx.params.id, ctx.params.offerId));
});
add('GET', '/api/riders/:id/route', ['rider', 'admin'], (ctx) => {
  ownRider(ctx);
  return { stops: riderRoute(ctx.params.id, position(ctx.params.id)) };
});

add('POST', '/api/payments/webhook', null, ({ req, raw }) => handleWebhook(req.headers['x-signature'], raw));

add('POST', '/api/support/ask', ['customer', 'admin'], ({ user, body }) => {
  limit(`support:${user.id}`, 0.5, 10);
  return ask(user, body);
});
add('GET', '/api/admin/delays', ['admin'], () => ({ delays: delayReport() }));
add('GET', '/api/admin/stats', ['admin'], () => ({
  orders: all('SELECT status, COUNT(*) AS count FROM orders GROUP BY status'),
  riders_online: onlineCount(),
  surge: Math.round(surge() * 100) / 100,
}));

add('POST', '/api/eval/actors', null, ({ body }) => {
  if (!config.enableEval) fail(404, 'NOT_FOUND', 'Eval hooks are disabled');
  const count = (k) => Math.floor(num(body[k] ?? 0, k, 0, 1000));
  const near = point(body.near ?? { lat: 22.5726, lng: 88.3639 }, 'near');
  const capacity = Math.floor(num(body.rider_capacity ?? 2, 'rider_capacity', 1, 10));
  const jitter = () => ({ lat: near.lat + (Math.random() - 0.5) * 0.01, lng: near.lng + (Math.random() - 0.5) * 0.01 });
  const make = (role, total) => Array.from({ length: total }, () => {
    const u = createUser({ role, capacity, ...jitter() });
    return { id: u.id, token: sign(u), ...(role === 'rider' && { capacity }) };
  });
  const [r, s, c] = [count('riders'), count('restaurants'), count('customers')];
  return [201, tx(() => ({ riders: make('rider', r), restaurants: make('restaurant', s), customers: make('customer', c) }))];
});

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 65536) fail(413, 'PAYLOAD_TOO_LARGE', 'Body is larger than 64 KB');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function send(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
  res.end(JSON.stringify(data));
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST',
      'access-control-allow-headers': 'authorization,content-type,idempotency-key,x-signature',
    });
    return res.end();
  }
  if (url.pathname.replace(/\/$/, '') === '/docs') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(docsHtml);
  }
  let params, found;
  for (const r of routes) {
    const m = r.method === req.method && r.regex.exec(url.pathname);
    if (m) { found = r; params = { ...m.groups }; break; }
  }
  if (!found) fail(404, 'NOT_FOUND', 'No such endpoint');

  let user = null;
  if (found.roles) {
    const token = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1] ??
      (url.pathname.endsWith('/track') ? url.searchParams.get('token') : null);
    if (!token) fail(401, 'UNAUTHORIZED', 'Missing bearer token');
    user = verify(token);
    if (found.roles !== 'any' && !found.roles.includes(user.role)) fail(403, 'FORBIDDEN', `Requires role: ${found.roles.join(' or ')}`);
    limit(`user:${user.id}`, 50, 300);
  }

  let raw = Buffer.alloc(0), body = {};
  if (req.method === 'POST') {
    raw = await readBody(req);
    // the webhook verifies the signature over the raw bytes before parsing
    if (url.pathname.replace(/\/$/, '') !== '/api/payments/webhook' && raw.length) {
      try { body = JSON.parse(raw); } catch { invalid('Body must be valid JSON'); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) invalid('Body must be a JSON object');
    }
  }
  const ip = String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress).split(',').at(-1).trim();
  const out = await found.handler({ req, res, user, params, body, raw, ip });
  if (out === undefined) return; // streaming response
  return Array.isArray(out) ? send(res, out[0], out[1]) : send(res, 200, out);
}

export const createApp = () => createServer((req, res) => {
  handle(req, res).catch((err) => {
    const known = err instanceof ApiError;
    if (!known) console.error(err);
    if (res.headersSent) return res.end();
    send(res, known ? err.status : 500, { error: { code: known ? err.code : 'INTERNAL', message: known ? err.message : 'Something went wrong' } });
  });
});
