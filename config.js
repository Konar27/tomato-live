import { randomBytes } from 'node:crypto';
const n = (name, fallback) => Number(process.env[name] ?? fallback);

export const config = {
  port: n('PORT', 3000),
  dbPath: process.env.DB_PATH ?? 'data/tomato.db',
  jwtSecret: process.env.JWT_SECRET || randomBytes(32).toString('hex'),
  webhookSecret: process.env.PAYMENT_WEBHOOK_SECRET || '',
  enableEval: process.env.ENABLE_EVAL === 'true',
  seedPassword: process.env.SEED_PASSWORD || 'tomato-demo-123',
  adminPassword: process.env.ADMIN_PASSWORD || process.env.SEED_PASSWORD || 'tomato-demo-123',
  offerTtlMs: n('OFFER_TTL_MS', 30000),
  offlineAfterMs: n('OFFLINE_AFTER_MS', 60000),
  radiusKm: n('DISPATCH_RADIUS_KM', 5),
  prepMs: n('PREP_MINUTES', 15) * 60000,
  workerMs: n('WORKER_INTERVAL_MS', 200),
  anthropicKey: process.env.ANTHROPIC_API_KEY || '',
  supportModel: process.env.SUPPORT_MODEL || 'claude-haiku-5-5',
};
