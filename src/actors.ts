import { randomUUID } from 'node:crypto';
import type { Role } from './auth.js';
import { hashPassword, publicUser, signToken, userRowByEmail, verifyPassword } from './auth.js';
import type { Config } from './config.js';
import type { Db } from './db.js';
import { tx } from './db.js';
import { ApiError, badRequest, conflict, notFound, unauthorized } from './errors.js';
import { geohashEncode, offsetAround, type LatLng } from './geo.js';
import type { EvalActorsInput, LoginInput, RegisterInput } from './validation.js';

const DEFAULT_CENTER: LatLng = { lat: 37.7749, lng: -122.4194 };

function shortId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

function insertUser(
  db: Db,
  data: { id: string; email: string; passwordHash: string | null; role: Role; actorId: string; name: string; now: number },
): void {
  db.prepare('INSERT INTO users (id, email, password_hash, role, actor_id, name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    data.id,
    data.email,
    data.passwordHash,
    data.role,
    data.actorId,
    data.name,
    data.now,
  );
}

export function seedAdmin(db: Db, config: Config, now = Date.now()): void {
  if (!config.adminEmail || !config.adminPassword) return;
  const email = config.adminEmail.trim().toLowerCase();
  const existing = userRowByEmail(db, email);
  if (existing) return;
  if (config.adminPassword.length < 8) {
    throw new Error('ADMIN_PASSWORD must be at least 8 characters.');
  }
  const id = shortId('usr');
  insertUser(db, {
    id,
    email,
    passwordHash: hashPassword(config.adminPassword),
    role: 'admin',
    actorId: id,
    name: 'Tomato Admin',
    now,
  });
}

export interface EvalActorsResponse {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

/**
 * Test hook. Creates ready-to-use actors near one point. Riders start online
 * with a location so dispatch works immediately; every later ping replaces it.
 */
export function createEvalActors(db: Db, config: Config, input: EvalActorsInput, now = Date.now()): EvalActorsResponse {
  const center = input.near;
  const riders: EvalActorsResponse['riders'] = [];
  const restaurants: EvalActorsResponse['restaurants'] = [];
  const customers: EvalActorsResponse['customers'] = [];

  tx(db, () => {
    for (let i = 0; i < input.riders; i += 1) {
      const actorId = shortId('rider');
      const userId = shortId('usr');
      const name = `Eval Rider ${i + 1}`;
      insertUser(db, {
        id: userId,
        email: `eval.${actorId}@eval.tomato.local`,
        passwordHash: null,
        role: 'rider',
        actorId,
        name,
        now,
      });
      db.prepare('INSERT INTO riders (id, user_id, name, capacity, status, last_seen_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        actorId,
        userId,
        name,
        input.rider_capacity,
        'online',
        now,
        now,
      );
      const point = offsetAround(center, i, 300);
      db.prepare('INSERT INTO rider_locations (rider_id, lat, lng, geohash, updated_at) VALUES (?, ?, ?, ?, ?)').run(
        actorId,
        point.lat,
        point.lng,
        geohashEncode(point.lat, point.lng),
        now,
      );
      const token = signToken({ id: userId, email: `eval.${actorId}@eval.tomato.local`, role: 'rider', actor_id: actorId }, config.jwtSecret, config.jwtTtlSeconds, now);
      riders.push({ id: actorId, token, capacity: input.rider_capacity });
    }

    for (let i = 0; i < input.restaurants; i += 1) {
      const actorId = shortId('rest');
      const userId = shortId('usr');
      const name = `Eval Restaurant ${i + 1}`;
      // Restaurants sit at the center point so callers can reason about "near"
      // directly when they place riders around it.
      const point = center;
      const email = `eval.${actorId}@eval.tomato.local`;
      insertUser(db, { id: userId, email, passwordHash: null, role: 'restaurant', actorId, name, now });
      db.prepare('INSERT INTO restaurants (id, user_id, name, lat, lng, address, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        actorId,
        userId,
        name,
        point.lat,
        point.lng,
        `${100 + i} Eval Street`,
        now,
      );
      const token = signToken({ id: userId, email, role: 'restaurant', actor_id: actorId }, config.jwtSecret, config.jwtTtlSeconds, now);
      restaurants.push({ id: actorId, token });
    }

    for (let i = 0; i < input.customers; i += 1) {
      const actorId = shortId('cust');
      const userId = shortId('usr');
      const name = `Eval Customer ${i + 1}`;
      const point = offsetAround(center, i + 23, 420);
      const email = `eval.${actorId}@eval.tomato.local`;
      insertUser(db, { id: userId, email, passwordHash: null, role: 'customer', actorId, name, now });
      db.prepare('INSERT INTO customers (id, user_id, name, default_lat, default_lng, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
        actorId,
        userId,
        name,
        point.lat,
        point.lng,
        now,
      );
      const token = signToken({ id: userId, email, role: 'customer', actor_id: actorId }, config.jwtSecret, config.jwtTtlSeconds, now);
      customers.push({ id: actorId, token });
    }
  });

  return { riders, restaurants, customers };
}

export function registerAccount(db: Db, config: Config, input: RegisterInput, now = Date.now()) {
  if ((input.lat === undefined) !== (input.lng === undefined)) {
    throw badRequest('VALIDATION_ERROR', 'lat and lng must be provided together.');
  }
  if (userRowByEmail(db, input.email)) {
    throw conflict('EMAIL_TAKEN', 'An account with this email already exists.');
  }

  const point = { lat: input.lat ?? DEFAULT_CENTER.lat, lng: input.lng ?? DEFAULT_CENTER.lng };
  const userId = shortId('usr');
  const actorId = shortId(input.role === 'customer' ? 'cust' : input.role === 'restaurant' ? 'rest' : 'rider');
  const passwordHash = hashPassword(input.password);
  const user = { id: userId, email: input.email, role: input.role, actor_id: actorId, name: input.name ?? input.email.split('@')[0] ?? 'User' };

  const actor = tx(db, () => {
    insertUser(db, { id: userId, email: input.email, passwordHash, role: input.role, actorId, name: user.name, now });
    if (input.role === 'customer') {
      const name = input.name ?? 'Customer';
      db.prepare('INSERT INTO customers (id, user_id, name, default_lat, default_lng, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
        actorId,
        userId,
        name,
        point.lat,
        point.lng,
        now,
      );
      db.prepare("UPDATE users SET name = ? WHERE id = ?").run(name, userId);
      user.name = name;
      return { id: actorId, type: 'customer', name, default_lat: point.lat, default_lng: point.lng };
    }
    if (input.role === 'restaurant') {
      const name = input.restaurant_name ?? input.name ?? 'Restaurant';
      db.prepare('INSERT INTO restaurants (id, user_id, name, lat, lng, address, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        actorId,
        userId,
        name,
        point.lat,
        point.lng,
        input.address ?? null,
        now,
      );
      return { id: actorId, type: 'restaurant', name, lat: point.lat, lng: point.lng, address: input.address ?? null };
    }
    const name = input.name ?? 'Rider';
    const hasLocation = input.lat !== undefined && input.lng !== undefined;
    db.prepare('INSERT INTO riders (id, user_id, name, capacity, status, last_seen_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      actorId,
      userId,
      name,
      input.capacity,
      hasLocation ? 'online' : 'offline',
      hasLocation ? now : null,
      now,
    );
    if (hasLocation) {
      db.prepare('INSERT INTO rider_locations (rider_id, lat, lng, geohash, updated_at) VALUES (?, ?, ?, ?, ?)').run(
        actorId,
        point.lat,
        point.lng,
        geohashEncode(point.lat, point.lng),
        now,
      );
    }
    return { id: actorId, type: 'rider', name, capacity: input.capacity, status: hasLocation ? 'online' : 'offline' };
  });

  const token = signToken(user, config.jwtSecret, config.jwtTtlSeconds, now);
  return { token, token_type: 'Bearer', expires_in: config.jwtTtlSeconds, user: { ...user }, actor };
}

export function loginAccount(db: Db, config: Config, input: LoginInput, now = Date.now()) {
  const row = userRowByEmail(db, input.email);
  if (!row || !verifyPassword(input.password, row.password_hash)) {
    throw unauthorized('INVALID_CREDENTIALS', 'Email or password is incorrect.');
  }
  const token = signToken(row, config.jwtSecret, config.jwtTtlSeconds, now);
  return {
    token,
    token_type: 'Bearer',
    expires_in: config.jwtTtlSeconds,
    user: { id: row.id, role: row.role, actor_id: row.actor_id, email: row.email, name: row.name },
  };
}

export function getActorProfile(db: Db, role: Role, actorId: string) {
  if (role === 'customer') {
    const row = db.prepare('SELECT id, name, default_lat, default_lng, created_at FROM customers WHERE id = ?').get(actorId) as
      | Record<string, unknown>
      | undefined;
    if (!row) throw notFound('ACTOR_NOT_FOUND', 'Customer profile was not found.');
    return { type: 'customer', ...row };
  }
  if (role === 'restaurant') {
    const row = db.prepare('SELECT id, name, lat, lng, address, created_at FROM restaurants WHERE id = ?').get(actorId) as
      | Record<string, unknown>
      | undefined;
    if (!row) throw notFound('ACTOR_NOT_FOUND', 'Restaurant profile was not found.');
    return { type: 'restaurant', ...row };
  }
  if (role === 'rider') {
    const row = db
      .prepare(
        `SELECT r.id, r.name, r.capacity, r.status, r.last_seen_at, r.created_at, l.lat, l.lng, l.updated_at AS location_updated_at
         FROM riders r LEFT JOIN rider_locations l ON l.rider_id = r.id WHERE r.id = ?`,
      )
      .get(actorId) as Record<string, unknown> | undefined;
    if (!row) throw notFound('ACTOR_NOT_FOUND', 'Rider profile was not found.');
    return { type: 'rider', ...row };
  }
  return { type: 'admin', id: actorId };
}

export type { ApiError };
export { publicUser };
