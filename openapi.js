const s = { type: 'string' }, n = { type: 'number' };
const obj = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, ...(required.length && { required }) });
const loc = obj({ lat: n, lng: n });

function op(summary, { body, role, params = [], ok = '200' } = {}) {
  return {
    summary: role ? `${summary} [${role}]` : summary,
    ...(role && { security: [{ bearer: [] }] }),
    parameters: params,
    ...(body && { requestBody: { required: true, content: { 'application/json': { schema: body } } } }),
    responses: { [ok]: { description: 'OK' }, default: { description: 'Error: {"error":{"code","message"}}' } },
  };
}
const path = (name) => ({ name, in: 'path', required: true, schema: s });
const header = (name) => ({ name, in: 'header', required: true, schema: s });

export const openapi = {
  openapi: '3.0.3',
  info: { title: 'Tomato Live API', version: '1.0.0', description: 'Errors always use {"error":{"code","message"}}.' },
  components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
  paths: {
    '/api/auth/register': { post: op('Register a customer, restaurant or rider', { ok: '201', body: obj({ role: s, email: s, password: s, location: loc }, ['role', 'email', 'password']) }) },
    '/api/auth/login': { post: op('Log in', { body: obj({ email: s, password: s }) }) },
    '/api/restaurants': { get: op('List demo restaurants', { role: 'any' }) },
    '/api/orders': { post: op('Create an order', { ok: '201', role: 'customer', params: [header('Idempotency-Key')], body: obj({ restaurant_id: s, items: { type: 'array', items: obj({ name: s, qty: n, price: n }) }, dropoff: loc }, ['restaurant_id', 'items']) }) },
    '/api/orders/{id}': { get: op('Get an order', { role: 'participant', params: [path('id')] }) },
    '/api/orders/{id}/status': { post: op('Change status', { role: 'restaurant, rider, customer, admin', params: [path('id')], body: obj({ status: { type: 'string', enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] } }) }) },
    '/api/orders/{id}/track': { get: op('SSE stream: snapshot, status, location events. ?token= also accepted', { role: 'participant', params: [path('id')] }) },
    '/api/riders/{id}/location': { post: op('Location ping', { role: 'rider', params: [path('id')], body: loc }) },
    '/api/riders/{id}/offers': { get: op('Pending offers', { role: 'rider', params: [path('id')] }) },
    '/api/riders/{id}/offers/{offerId}/accept': { post: op('Accept an offer', { role: 'rider', params: [path('id'), path('offerId')] }) },
    '/api/riders/{id}/route': { get: op('Ordered stops for batched orders', { role: 'rider', params: [path('id')] }) },
    '/api/payments/webhook': { post: op('Signed payment webhook', { params: [header('X-Signature')], body: obj({ id: s, type: s, data: obj({ order_id: s, amount: n }) }) }) },
    '/api/support/ask': { post: op('Ask support about an order', { role: 'customer, admin', body: obj({ question: s, order_id: s }, ['question']) }) },
    '/api/admin/delays': { get: op('Classified delays', { role: 'admin' }) },
    '/api/admin/stats': { get: op('Orders by status, online riders, surge', { role: 'admin' }) },
    '/api/eval/actors': { post: op('Test hook (ENABLE_EVAL=true)', { ok: '201', body: obj({ riders: n, restaurants: n, customers: n, near: loc, rider_capacity: n }, []) }) },
  },
};

export const docsHtml = `<!doctype html><html><head><meta charset="utf-8"><title>Tomato Live API</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.17.14/swagger-ui.css"></head>
<body><div id="ui"></div>
<script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.17.14/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({url:'/openapi.json',dom_id:'#ui'})</script></body></html>`;
