import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type Db = DatabaseSync;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT,
  role TEXT NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  actor_id TEXT NOT NULL,
  name TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS customers (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  default_lat REAL NOT NULL,
  default_lng REAL NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  address TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS riders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  capacity INTEGER NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10),
  status TEXT NOT NULL DEFAULT 'offline' CHECK (status IN ('online', 'offline')),
  last_seen_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_riders_online ON riders (status, last_seen_at);

-- The hot location store: exactly one row per rider, updated in place.
-- No ping history is kept, so write cost stays constant as pings accumulate.
CREATE TABLE IF NOT EXISTS rider_locations (
  rider_id TEXT PRIMARY KEY REFERENCES riders(id) ON DELETE CASCADE,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  geohash TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rider_locations_lat_lng ON rider_locations (lat, lng);
CREATE INDEX IF NOT EXISTS idx_rider_locations_geohash ON rider_locations (geohash);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES customers(id),
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  status TEXT NOT NULL CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status TEXT NOT NULL DEFAULT 'pending' CHECK (payment_status IN ('pending', 'paid', 'refund_pending', 'refunded')),
  total_cents INTEGER NOT NULL CHECK (total_cents >= 0),
  currency TEXT NOT NULL DEFAULT 'USD',
  items_json TEXT NOT NULL,
  pickup_lat REAL NOT NULL,
  pickup_lng REAL NOT NULL,
  dropoff_lat REAL NOT NULL,
  dropoff_lng REAL NOT NULL,
  dropoff_address TEXT,
  notes TEXT,
  idempotency_key TEXT,
  request_hash TEXT,
  rider_id TEXT REFERENCES riders(id),
  accepted_offer_id TEXT,
  batchable INTEGER NOT NULL DEFAULT 0,
  batch_group_id TEXT,
  cancel_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  accepted_at INTEGER,
  ready_at INTEGER,
  assigned_at INTEGER,
  picked_up_at INTEGER,
  delivered_at INTEGER,
  cancelled_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_idempotency
  ON orders (customer_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_orders_rider_status ON orders (rider_id, status);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders (status);
CREATE INDEX IF NOT EXISTS idx_orders_restaurant_status ON orders (restaurant_id, status);
CREATE INDEX IF NOT EXISTS idx_orders_batch_group ON orders (batch_group_id);

CREATE TABLE IF NOT EXISTS offers (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id TEXT NOT NULL REFERENCES riders(id),
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'REVOKED', 'DECLINED')),
  batch_group_id TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  responded_at INTEGER,
  UNIQUE (order_id, rider_id)
);
-- A database-level guard: an order can have at most one live offer.
CREATE UNIQUE INDEX IF NOT EXISTS idx_offers_one_pending_per_order
  ON offers (order_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS idx_offers_rider_status ON offers (rider_id, status);
CREATE INDEX IF NOT EXISTS idx_offers_due ON offers (status, expires_at);
CREATE INDEX IF NOT EXISTS idx_offers_batch_group ON offers (batch_group_id);

CREATE TABLE IF NOT EXISTS dispatch_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'OFFER',
  status TEXT NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED', 'DONE')),
  run_after INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dispatch_jobs_due ON dispatch_jobs (status, run_after);
CREATE INDEX IF NOT EXISTS idx_dispatch_jobs_order ON dispatch_jobs (order_id, status);

CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  amount_cents INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD',
  status TEXT NOT NULL,
  provider_event_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_payments_order ON payments (order_id);

CREATE TABLE IF NOT EXISTS webhook_events (
  event_id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  order_id TEXT,
  received_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  data_json TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events (order_id, id);
`;

const activeTransactions = new WeakSet<Db>();

/**
 * Run a function inside a SQLite IMMEDIATE transaction. Nested calls join the
 * outer transaction, so service code can compose safely. IMMEDIATE takes the
 * write lock up front, which also makes state changes safe if more than one
 * worker process shares the same database file.
 */
export function tx<T>(db: Db, fn: () => T): T {
  if (activeTransactions.has(db)) return fn();
  activeTransactions.add(db);
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The transaction may already be closed by SQLite after an I/O error.
    }
    throw error;
  } finally {
    activeTransactions.delete(db);
  }
}

export function openDatabase(path: string): Db {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  if (path !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
  }
  db.exec(SCHEMA);
  return db;
}

export function closeDatabase(db: Db): void {
  try {
    db.close();
  } catch {
    // Already closed.
  }
}

export function logOrderEvent(db: Db, orderId: string, type: string, data: unknown, now: number): void {
  db.prepare('INSERT INTO order_events (order_id, type, data_json, created_at) VALUES (?, ?, ?, ?)').run(
    orderId,
    type,
    data === undefined ? null : JSON.stringify(data),
    now,
  );
}

export function getOrderEventTimes(db: Db, orderId: string): Record<string, number> {
  const rows = db.prepare('SELECT type, created_at FROM order_events WHERE order_id = ? ORDER BY id ASC').all(orderId) as Array<{
    type: string;
    created_at: number;
  }>;
  const times: Record<string, number> = {};
  for (const row of rows) {
    if (times[row.type] === undefined) times[row.type] = Number(row.created_at);
  }
  return times;
}
