import { all, get } from './db.js';
import { position, distanceM } from './geo.js';
import { config } from './config.js';

const subscribers = new Map(); // orderId -> Set<response>
const ACTIVE = new Set(['ACCEPTED', 'READY', 'PICKED_UP']);

export function eta(order, now = Date.now()) {
  if (['DELIVERED', 'CANCELLED'].includes(order.status)) return 0;
  const pickup = { lat: order.pickup_lat, lng: order.pickup_lng };
  const drop = { lat: order.drop_lat, lng: order.drop_lng };
  const rider = order.rider_id ? position(order.rider_id, now) : null;
  const travel = (a, b) => (distanceM(a, b) * 1.3) / (rider?.speed ?? 6); // 1.3 = road factor
  if (order.status === 'PICKED_UP') return Math.round(travel(rider ?? pickup, drop));
  let prep = 0;
  if (order.status !== 'READY') {
    const accepted = get("SELECT at FROM order_events WHERE order_id = ? AND type = 'ACCEPTED'", order.id)?.at ?? now;
    prep = Math.max(60, (accepted + config.prepMs - now) / 1000);
  }
  const toPickup = rider ? travel(rider, pickup) : 300;
  return Math.round(Math.max(prep, toPickup) + travel(pickup, drop));
}

export function riderView(order) {
  const r = order.rider_id && ACTIVE.has(order.status) ? position(order.rider_id) : null;
  return r ? { lat: r.lat, lng: r.lng, updated_at: new Date(r.ts).toISOString() } : null;
}

const frame = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const payload = (o) => ({ order_id: o.id, status: o.status, rider_id: o.rider_id, rider_location: riderView(o), eta_seconds: eta(o) });

export function subscribe(order, res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive', 'x-accel-buffering': 'no', 'access-control-allow-origin': '*',
  });
  res.write(frame('snapshot', payload(order)));
  if (!subscribers.has(order.id)) subscribers.set(order.id, new Set());
  subscribers.get(order.id).add(res);
  const beat = setInterval(() => res.write(': keep-alive\n\n'), 15000);
  res.on('close', () => {
    clearInterval(beat);
    subscribers.get(order.id)?.delete(res);
    if (!subscribers.get(order.id)?.size) subscribers.delete(order.id);
  });
}

export function publish(orderId, event = 'status') {
  const subs = subscribers.get(orderId);
  if (!subs) return;
  const message = frame(event, payload(get('SELECT * FROM orders WHERE id = ?', orderId)));
  for (const res of subs) res.write(message);
}

export function publishRiderLocation(riderId) {
  if (!subscribers.size) return;
  for (const o of all("SELECT id FROM orders WHERE rider_id = ? AND status IN ('ACCEPTED','READY','PICKED_UP')", riderId)) {
    publish(o.id, 'location');
  }
}

export function closeAll() {
  for (const set of subscribers.values()) for (const res of set) res.end();
}
