// Queue-driven dispatch. Jobs live in SQLite, so they survive a restart.
import { all, get, run, tx } from './db.js';
import { config } from './config.js';
import { distanceM, nearby, sweepOffline, onlineCount } from './geo.js';
import { enqueueDispatch, findOrder, logEvent } from './orders.js';
import { publish } from './realtime.js';
import { fail, uid } from './util.js';

const RETRY_MS = 1000;
const REOFFER_AFTER_MS = 120000;

const assigned = (riderId) =>
  all("SELECT * FROM orders WHERE rider_id = ? AND status IN ('READY','PICKED_UP') ORDER BY created_at", riderId);
const pendingCount = (riderId) =>
  get("SELECT COUNT(*) AS n FROM offers WHERE rider_id = ? AND status = 'pending'", riderId).n;

// Surge = ready orders waiting per online rider. It widens the radius and favours batching.
export function surge() {
  const waiting = get("SELECT COUNT(*) AS n FROM orders WHERE status = 'READY' AND rider_id IS NULL").n;
  return waiting / Math.max(1, onlineCount());
}

export function pickRider(order, now = Date.now()) {
  const busy = surge() > 1;
  const pickup = { lat: order.pickup_lat, lng: order.pickup_lng };
  const drop = { lat: order.drop_lat, lng: order.drop_lng };
  const tried = new Set(all('SELECT rider_id FROM offers WHERE order_id = ? AND created_at > ?', order.id, now - REOFFER_AFTER_MS)
    .map((r) => r.rider_id));
  let best = null;
  for (const c of nearby(pickup, config.radiusKm * (busy ? 1.5 : 1), now)) {
    if (best && c.distance - 1500 >= best.score) break; // sorted by distance; 1500 m is the largest batch bonus
    if (tried.has(c.id)) continue;
    const rider = get("SELECT capacity FROM users WHERE id = ? AND role = 'rider'", c.id);
    if (!rider) continue;
    const carrying = assigned(c.id);
    if (carrying.length + pendingCount(c.id) >= rider.capacity) continue;
    const batch = carrying.length > 0 && carrying.every((o) => o.status === 'READY' &&
      distanceM({ lat: o.pickup_lat, lng: o.pickup_lng }, pickup) < 500 &&
      distanceM({ lat: o.drop_lat, lng: o.drop_lng }, drop) < 2000);
    // a rider already loaded with an unrelated route is penalised
    const score = c.distance + (batch ? (busy ? -1500 : -700) : carrying.length * 1000);
    if (!best || score < best.score) best = { id: c.id, score, batch };
  }
  return best;
}

export function dispatchOrder(orderId) {
  return tx(() => {
    const o = get('SELECT * FROM orders WHERE id = ?', orderId);
    if (!o || o.status !== 'READY' || o.rider_id ||
        get("SELECT 1 FROM offers WHERE order_id = ? AND status = 'pending'", orderId)) {
      run('DELETE FROM jobs WHERE order_id = ?', orderId);
      return null;
    }
    const rider = pickRider(o);
    if (!rider) { enqueueDispatch(orderId, RETRY_MS); return null; }
    const id = uid('off'), now = Date.now();
    run("INSERT INTO offers VALUES (?,?,?,'pending',?,?)", id, orderId, rider.id, now, now + config.offerTtlMs);
    run('DELETE FROM jobs WHERE order_id = ?', orderId);
    logEvent(orderId, 'OFFERED', rider.batch ? `${rider.id} (batched)` : rider.id);
    return { id, riderId: rider.id };
  });
}

export function expireOffers(now = Date.now()) {
  tx(() => {
    for (const o of all("SELECT * FROM offers WHERE status = 'pending' AND expires_at <= ?", now)) {
      run("UPDATE offers SET status = 'expired' WHERE id = ?", o.id);
      logEvent(o.order_id, 'OFFER_EXPIRED', o.rider_id);
      enqueueDispatch(o.order_id);
    }
  });
}

export function acceptOffer(riderId, offerId) {
  const result = tx(() => {
    const offer = get('SELECT * FROM offers WHERE id = ? AND rider_id = ?', offerId, riderId) ??
      fail(404, 'NOT_FOUND', 'Offer not found');
    if (offer.status === 'accepted') return { offer, fresh: false };
    // expires_at is checked here, so a late accept fails even if the worker has not swept it yet
    if (offer.status !== 'pending' || offer.expires_at <= Date.now()) {
      fail(409, 'OFFER_EXPIRED', 'This offer is no longer available');
    }
    const rider = get('SELECT capacity FROM users WHERE id = ?', riderId);
    if (assigned(riderId).length >= rider.capacity) fail(409, 'CAPACITY_EXCEEDED', 'You are at capacity');
    const updated = run("UPDATE orders SET rider_id = ? WHERE id = ? AND rider_id IS NULL AND status = 'READY'", riderId, offer.order_id);
    if (!updated.changes) fail(409, 'ORDER_UNAVAILABLE', 'Order is already assigned or cancelled');
    run("UPDATE offers SET status = 'accepted' WHERE id = ?", offerId);
    logEvent(offer.order_id, 'RIDER_ASSIGNED', riderId);
    return { offer, fresh: true };
  });
  if (result.fresh) publish(result.offer.order_id);
  return findOrder(result.offer.order_id);
}

export const offersFor = (riderId) =>
  all("SELECT id AS offer_id, order_id, expires_at FROM offers WHERE rider_id = ? AND status = 'pending' AND expires_at > ? ORDER BY created_at",
    riderId, Date.now()).map((o) => ({ ...o, expires_at: new Date(o.expires_at).toISOString() }));

// Stops in visiting order: nearest next stop first, a dropoff only after its pickup.
export function route(riderId, from) {
  const stops = assigned(riderId).flatMap((o) => [
    ...(o.status === 'READY' ? [{ type: 'pickup', order_id: o.id, lat: o.pickup_lat, lng: o.pickup_lng }] : []),
    { type: 'dropoff', order_id: o.id, lat: o.drop_lat, lng: o.drop_lng },
  ]);
  const out = [];
  let here = from ?? stops[0];
  while (stops.length) {
    const open = stops.filter((s) => s.type === 'pickup' || !stops.some((p) => p.type === 'pickup' && p.order_id === s.order_id));
    const next = open.reduce((a, b) => (distanceM(here, a) <= distanceM(here, b) ? a : b));
    out.push(next);
    stops.splice(stops.indexOf(next), 1);
    here = next;
  }
  return out;
}

export function tick() {
  const now = Date.now();
  sweepOffline(now);
  expireOffers(now);
  for (const job of all('SELECT order_id FROM jobs WHERE run_at <= ? ORDER BY run_at LIMIT 200', now)) {
    try { dispatchOrder(job.order_id); } catch (err) { console.error('dispatch failed', job.order_id, err); }
  }
}

export function startWorker() {
  const timer = setInterval(() => {
    try { tick(); } catch (err) { console.error('worker tick failed', err); }
  }, config.workerMs);
  return () => clearInterval(timer);
}
