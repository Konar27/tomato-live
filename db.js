import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { config } from './config.js';

if (config.dbPath !== ':memory:') mkdirSync(dirname(config.dbPath), { recursive: true });
export const db = new DatabaseSync(config.dbPath);

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, role TEXT NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  email TEXT UNIQUE, password TEXT, lat REAL, lng REAL,
  capacity INTEGER NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10));
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, restaurant_id TEXT NOT NULL, rider_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  items TEXT NOT NULL, total REAL NOT NULL,
  pickup_lat REAL NOT NULL, pickup_lng REAL NOT NULL, drop_lat REAL NOT NULL, drop_lng REAL NOT NULL,
  payment_status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS orders_rider ON orders(rider_id, status);
CREATE INDEX IF NOT EXISTS orders_status ON orders(status, rider_id);
CREATE INDEX IF NOT EXISTS orders_customer ON orders(customer_id, created_at);
CREATE TABLE IF NOT EXISTS order_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT NOT NULL, type TEXT NOT NULL, detail TEXT, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS events_order ON order_events(order_id);
CREATE TABLE IF NOT EXISTS offers (
  id TEXT PRIMARY KEY, order_id TEXT NOT NULL, rider_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','accepted','expired','cancelled')),
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
-- database-level guard: an order can never have two live or accepted offers
CREATE UNIQUE INDEX IF NOT EXISTS one_live_offer ON offers(order_id) WHERE status IN ('pending','accepted');
CREATE INDEX IF NOT EXISTS offers_rider ON offers(rider_id, status);
CREATE INDEX IF NOT EXISTS offers_order ON offers(order_id, created_at);
CREATE INDEX IF NOT EXISTS offers_expiry ON offers(status, expires_at);
CREATE TABLE IF NOT EXISTS jobs (order_id TEXT PRIMARY KEY, run_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS jobs_due ON jobs(run_at);
CREATE TABLE IF NOT EXISTS idempotency_keys (
  customer_id TEXT NOT NULL, key TEXT NOT NULL, hash TEXT NOT NULL, order_id TEXT NOT NULL, PRIMARY KEY (customer_id, key));
CREATE TABLE IF NOT EXISTS webhook_events (id TEXT PRIMARY KEY, order_id TEXT, received_at INTEGER NOT NULL);
`);

const cache = new Map();
const prep = (sql) => cache.get(sql) ?? cache.set(sql, db.prepare(sql)).get(sql);
export const get = (sql, ...args) => prep(sql).get(...args);
export const all = (sql, ...args) => prep(sql).all(...args);
export const run = (sql, ...args) => prep(sql).run(...args);

// The callback must be synchronous: no await can interleave with an open transaction.
export function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
