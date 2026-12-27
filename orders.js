import { createHash } from 'node:crypto';
import { all, get, run, tx } from './db.js';
import { fail, invalid, num, point, str, uid } from './util.js';
import { eta, publish, riderView } from './realtime.js';

// from -> to -> roles allowed to make the move
export const TRANSITIONS = {
  PLACED: { ACCEPTED: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  ACCEPTED: { READY: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  READY: { PICKED_UP: ['rider', 'admin'], CANCELLED: ['admin'] },
  PICKED_UP: { DELIVERED: ['rider', 'admin'] },
  DELIVERED: {},
  CANCELLED: {},
};

export const logEvent = (orderId, type, detail = null) =>
  run('INSERT INTO order_events (order_id, type, detail, at) VALUES (?,?,?,?)', orderId, type, detail, Date.now());

export const findOrder = (id) => get('SELECT * FROM orders WHERE id = ?', id) ?? fail(404, 'NOT_FOUND', 'Order not found');

export function toJson(o) {
  return {
    id: o.id, status: o.status, total: o.total, payment_status: o.payment_status,
    customer_id: o.customer_id, restaurant_id: o.restaurant_id, rider_id: o.rider_id,
    items: JSON.parse(o.items),
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng }, dropoff: { lat: o.drop_lat, lng: o.drop_lng },
    rider_location: riderView(o), eta_seconds: eta(o), created_at: new Date(o.created_at).toISOString(),
  };
}

export function assertAccess(user, o) {
  const ok = user.role === 'admin' || o.customer_id === user.id || o.restaurant_id === user.id || o.rider_id === user.id ||
    get("SELECT 1 FROM offers WHERE order_id = ? AND rider_id = ? AND status = 'pending'", o.id, user.id);
  if (!ok) fail(403, 'FORBIDDEN', 'This order belongs to someone else');
}

function parseOrder(body, customer) {
  const restaurantId = str(body.restaurant_id ?? body.restaurantId, 'restaurant_id');
  const raw = body.items ?? [];
  if (!Array.isArray(raw) || raw.length > 50) invalid('items must be an array of at most 50');
  const items = raw.map((i, n) => ({
    name: str(i?.name ?? i?.item_id ?? `item ${n + 1}`, 'item name'),
    qty: num(i?.qty ?? i?.quantity ?? 1, 'item qty', 1, 100),
    price: num(i?.price ?? 100, 'item price', 0, 100000),
  }));
  if (!items.length && body.total === undefined) invalid('items must not be empty');
  const sum = items.reduce((s, i) => s + i.qty * i.price, 0);
  const total = Math.round((items.length ? sum : num(body.total, 'total', 1, 1e7)) * 100) / 100;
  const given = body.dropoff ?? body.delivery_location ?? body.location;
  const drop = given ? point(given, 'dropoff') : customer.lat != null ? { lat: customer.lat, lng: customer.lng } : null;
  return { restaurantId, items, total, drop };
}

export function createOrder(user, key, body) {
  if (!key || key.length > 200) fail(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header');
  const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  return tx(() => {
    const prior = get('SELECT * FROM idempotency_keys WHERE customer_id = ? AND key = ?', user.id, key);
    if (prior) {
      if (prior.hash !== hash) fail(409, 'IDEMPOTENCY_KEY_REUSED', 'This key was used with a different request body');
      return { order: findOrder(prior.order_id), replayed: true };
    }
    const customer = get('SELECT * FROM users WHERE id = ?', user.id) ?? fail(401, 'UNAUTHORIZED', 'Account no longer exists');
    const { restaurantId, items, total, drop } = parseOrder(body, customer);
    const restaurant = get("SELECT * FROM users WHERE id = ? AND role = 'restaurant'", restaurantId) ??
      fail(404, 'NOT_FOUND', 'Restaurant not found');
    if (restaurant.lat == null) invalid('Restaurant has no location');
    if (!drop) invalid('dropoff {lat, lng} is required');
    const id = uid('ord');
    run(`INSERT INTO orders (id, customer_id, restaurant_id, status, items, total, pickup_lat, pickup_lng, drop_lat, drop_lng, created_at)
         VALUES (?,?,?,'PLACED',?,?,?,?,?,?,?)`,
    id, user.id, restaurantId, JSON.stringify(items), total, restaurant.lat, restaurant.lng, drop.lat, drop.lng, Date.now());
    run('INSERT INTO idempotency_keys VALUES (?,?,?,?)', user.id, key, hash, id);
    logEvent(id, 'PLACED');
    return { order: findOrder(id), replayed: false };
  });
}

export const enqueueDispatch = (orderId, delayMs = 0) => run(
  'INSERT INTO jobs (order_id, run_at) VALUES (?,?) ON CONFLICT(order_id) DO UPDATE SET run_at = excluded.run_at, attempts = attempts + 1',
  orderId, Date.now() + delayMs);

export function changeStatus(user, orderId, to) {
  const order = tx(() => {
    const o = findOrder(orderId);
    assertAccess(user, o);
    const roles = Object.hasOwn(TRANSITIONS[o.status], to) ? TRANSITIONS[o.status][to] : null;
    if (!roles) fail(409, 'ILLEGAL_TRANSITION', `Cannot move from ${o.status} to ${to}`);
    if (!roles.includes(user.role)) fail(403, 'FORBIDDEN', `A ${user.role} cannot move an order to ${to}`);
    if (user.role === 'rider' && o.rider_id !== user.id) fail(403, 'FORBIDDEN', 'You are not the assigned rider');
    if (to === 'ACCEPTED' && o.payment_status !== 'paid') fail(409, 'PAYMENT_REQUIRED', 'Payment has not succeeded yet');
    if (to === 'PICKED_UP' && !o.rider_id) fail(409, 'NO_RIDER', 'No rider is assigned yet');
    run('UPDATE orders SET status = ? WHERE id = ?', to, o.id);
    logEvent(o.id, to, `by ${user.role}`);
    if (to === 'READY') enqueueDispatch(o.id);
    if (to === 'CANCELLED') {
      run("UPDATE offers SET status = 'cancelled' WHERE order_id = ? AND status IN ('pending','accepted')", o.id);
      run('DELETE FROM jobs WHERE order_id = ?', o.id);
      if (o.payment_status === 'paid') run("UPDATE orders SET payment_status = 'refund_due' WHERE id = ?", o.id);
    }
    return findOrder(o.id);
  });
  publish(order.id);
  return order;
}

export const timeline = (orderId) => all('SELECT type, detail, at FROM order_events WHERE order_id = ? ORDER BY seq', orderId)
  .map((e) => ({ type: e.type, detail: e.detail, at: new Date(e.at).toISOString() }));
