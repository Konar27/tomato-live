import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from './config.js';
import { get, run, tx } from './db.js';
import { logEvent } from './orders.js';
import { publish } from './realtime.js';
import { fail, invalid, str } from './util.js';

const TOLERANCE_S = 300;

export function verifySignature(header, raw, now = Date.now()) {
  const bad = () => fail(401, 'INVALID_SIGNATURE', 'Webhook signature verification failed');
  if (!config.webhookSecret) fail(503, 'WEBHOOK_NOT_CONFIGURED', 'PAYMENT_WEBHOOK_SECRET is not set');
  const match = /^t=(\d{1,12}),v1=([0-9a-fA-F]{64})$/.exec(header ?? '');
  if (!match) bad();
  const [, t, v1] = match;
  const expected = createHmac('sha256', config.webhookSecret).update(`${t}.`).update(raw).digest();
  if (!timingSafeEqual(expected, Buffer.from(v1, 'hex'))) bad();
  if (Math.abs(now / 1000 - Number(t)) > TOLERANCE_S) fail(401, 'STALE_SIGNATURE', 'Webhook timestamp is outside the allowed window');
}

export function handleWebhook(header, raw) {
  verifySignature(header, raw);
  let event;
  try { event = JSON.parse(raw.toString('utf8')); } catch { invalid('Body must be JSON'); }
  const id = str(event?.id, 'id');
  if (event.type !== 'payment.succeeded') return { received: true, ignored: true };
  const orderId = str(event.data?.order_id, 'data.order_id');
  tx(() => {
    if (get('SELECT 1 FROM webhook_events WHERE id = ?', id)) fail(409, 'WEBHOOK_REPLAYED', 'Event already processed');
    const order = get('SELECT * FROM orders WHERE id = ?', orderId) ?? fail(404, 'NOT_FOUND', 'Order not found');
    if (Number(event.data.amount) !== order.total) fail(422, 'AMOUNT_MISMATCH', 'Amount does not match the order total');
    run('INSERT INTO webhook_events VALUES (?,?,?)', id, orderId, Date.now());
    if (order.payment_status === 'pending') {
      run('UPDATE orders SET payment_status = ? WHERE id = ?', order.status === 'CANCELLED' ? 'refund_due' : 'paid', orderId);
      logEvent(orderId, 'PAYMENT_SUCCEEDED');
    }
  });
  publish(orderId);
  return { received: true };
}
