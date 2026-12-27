// Grounded support: every fact comes from a tool that reads the database.
import { all, get } from './db.js';
import { config } from './config.js';
import { eta, riderView } from './realtime.js';
import { findOrder, timeline } from './orders.js';
import { fail, str } from './util.js';

export function classifyDelay(order, now = Date.now()) {
  const events = all('SELECT type, at FROM order_events WHERE order_id = ? ORDER BY seq', order.id);
  const at = (type) => events.find((e) => e.type === type)?.at;
  const mins = (from) => (from ? (now - from) / 60000 : 0);
  const result = (reason, delayed, explanation) => ({ reason, delayed, explanation });
  if (order.status === 'CANCELLED') return result('CANCELLED', false, 'the order was cancelled');
  if (order.status === 'DELIVERED') return result('NONE', false, 'the order has been delivered');
  if (order.status === 'PLACED') {
    return order.payment_status === 'pending'
      ? result('AWAITING_PAYMENT', mins(order.created_at) > 2, 'we have not received payment confirmation')
      : result('RESTAURANT_NOT_ACCEPTED', mins(at('PAYMENT_SUCCEEDED')) > 3, 'the restaurant has not accepted the order yet');
  }
  if (order.status === 'ACCEPTED') {
    const late = mins(at('ACCEPTED')) > config.prepMs / 60000;
    return result(late ? 'KITCHEN_SLOW' : 'PREPARING', late, late ? 'the kitchen is taking longer than usual' : 'the food is being prepared');
  }
  if (order.status === 'READY' && !order.rider_id) {
    const missed = events.filter((e) => e.type === 'OFFER_EXPIRED').length;
    return missed
      ? result('RIDERS_NOT_RESPONDING', true, `${missed} rider offer(s) timed out without a response`)
      : result('NO_RIDER_AVAILABLE', mins(at('READY')) > 2, 'we are still looking for a free rider nearby');
  }
  if (!riderView(order)) return result('RIDER_SIGNAL_LOST', true, 'we have not had a recent location update from your rider');
  if (order.status === 'READY') {
    const late = mins(at('READY')) > 10;
    return result(late ? 'PICKUP_SLOW' : 'RIDER_HEADING_TO_PICKUP', late, 'your rider has not picked up the food yet');
  }
  const late = mins(at('PICKED_UP')) > 30;
  return result(late ? 'TRANSIT_SLOW' : 'ON_THE_WAY', late, 'your order is on the way');
}

const tools = {
  get_order: (o) => ({ id: o.id, status: o.status, payment_status: o.payment_status, total: o.total, rider_assigned: !!o.rider_id }),
  get_order_timeline: (o) => ({ events: timeline(o.id).map(({ type, at }) => ({ type, at })) }),
  get_rider_location: (o) => ({ rider_location: riderView(o) }),
  get_eta: (o) => ({ eta_seconds: eta(o) }),
  classify_delay: (o) => classifyDelay(o),
};

const PHRASES = {
  PLACED: 'has been placed and is not yet accepted by the restaurant',
  ACCEPTED: 'has been accepted and is being prepared',
  READY: 'is ready at the restaurant',
  PICKED_UP: 'has been picked up and is on its way',
  DELIVERED: 'has been delivered',
  CANCELLED: 'was cancelled',
};

function rulesAnswer(order, call) {
  const { status } = call('get_order');
  const delay = call('classify_delay');
  const { eta_seconds } = call('get_eta');
  const why = ['DELIVERED', 'CANCELLED'].includes(status) ? '' : ` ${delay.delayed ? 'It is delayed because' : 'Right now,'} ${delay.explanation}.`;
  const when = eta_seconds ? ` Estimated arrival in about ${Math.ceil(eta_seconds / 60)} minutes.` : '';
  return `Your order ${order.id} ${PHRASES[status]}.${why}${when}`;
}

async function llmAnswer(question, call) {
  const defs = Object.keys(tools).map((name) => ({
    name,
    description: `${name.replaceAll('_', ' ')} for the customer's current order, read from the database`,
    input_schema: { type: 'object', properties: {} },
  }));
  const messages = [{ role: 'user', content: question }];
  for (let turn = 0; turn < 5; turn++) {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: AbortSignal.timeout(15000),
      headers: { 'content-type': 'application/json', 'x-api-key': config.anthropicKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: config.supportModel, max_tokens: 1000, tools: defs, messages,
        system: 'You are Tomato order support. Always call the tools before answering. State only facts returned by tools. ' +
          'Never guess or invent a status, time or reason. Reply in at most 3 short sentences. Refuse unrelated requests.',
      }),
    });
    if (!res.ok) throw new Error(`model API ${res.status}`);
    const data = await res.json();
    messages.push({ role: 'assistant', content: data.content });
    const uses = data.content.filter((b) => b.type === 'tool_use');
    if (!uses.length) return data.content.filter((b) => b.type === 'text').map((b) => b.text).join(' ').trim();
    messages.push({ role: 'user', content: uses.map((u) => ({ type: 'tool_result', tool_use_id: u.id, content: JSON.stringify(call(u.name)) })) });
  }
  throw new Error('too many tool turns');
}

// Rejects model text that claims a state the order is not in.
export function contradicts(text, status) {
  const claims = [
    ['DELIVERED', /\b(has been|was|is) delivered\b/i],
    ['PICKED_UP', /\b(picked up|on (its|the) way|out for delivery)\b/i],
    ['CANCELLED', /\b(has been|was|is) cancell?ed\b/i],
  ];
  return text.split(/(?<=[.!?])\s+/).some((sentence) => !/\b(not|yet)\b|n't/i.test(sentence) &&
    claims.some(([s, re]) => s !== status && re.test(sentence)));
}

export async function ask(user, body) {
  const question = str(body.question, 'question', 500);
  const id = body.order_id ?? get('SELECT id FROM orders WHERE customer_id = ? ORDER BY created_at DESC LIMIT 1', user.id)?.id;
  if (!id) return { answer: 'I could not find any order on your account.', order_id: null, status: null, tool_calls: [], source: 'rules' };
  const order = findOrder(str(id, 'order_id'));
  if (user.role !== 'admin' && order.customer_id !== user.id) fail(403, 'FORBIDDEN', 'This order belongs to someone else');

  const calls = [];
  const call = (name) => {
    calls.push(name);
    return Object.hasOwn(tools, name) ? tools[name](findOrder(order.id)) : { error: 'unknown tool' };
  };
  let answer, source = 'rules';
  if (config.anthropicKey) {
    try {
      const text = await llmAnswer(question, call);
      if (text && calls.length && !contradicts(text, findOrder(order.id).status)) { answer = text; source = 'llm'; }
    } catch (err) {
      console.error('support model failed:', err.message);
    }
  }
  answer ??= rulesAnswer(order, call);
  const current = findOrder(order.id);
  return { answer, order_id: order.id, status: current.status, delay: classifyDelay(current), tool_calls: calls, source };
}

export const delayReport = () =>
  all("SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at DESC LIMIT 500")
    .map((o) => ({ order_id: o.id, status: o.status, ...classifyDelay(o) }))
    .filter((d) => d.delayed);
