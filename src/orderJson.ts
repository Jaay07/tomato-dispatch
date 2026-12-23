import type { Config } from './config.js';
import type { Db } from './db.js';
import { boundingBox, computeEtaSeconds, geohashEncode, haversineMeters } from './geo.js';

export type OrderStatus = 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED';

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  status: OrderStatus;
  payment_status: 'pending' | 'paid' | 'refund_pending' | 'refunded';
  total_cents: number;
  currency: string;
  items_json: string;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  dropoff_address: string | null;
  notes: string | null;
  idempotency_key: string | null;
  request_hash: string | null;
  rider_id: string | null;
  accepted_offer_id: string | null;
  batchable: number;
  batch_group_id: string | null;
  cancel_reason: string | null;
  created_at: number;
  updated_at: number;
  accepted_at: number | null;
  ready_at: number | null;
  assigned_at: number | null;
  picked_up_at: number | null;
  delivered_at: number | null;
  cancelled_at: number | null;
}

export interface RestaurantRow {
  id: string;
  user_id: string;
  name: string;
  lat: number;
  lng: number;
  address: string | null;
  created_at: number;
}

export interface RiderRow {
  id: string;
  user_id: string;
  name: string;
  capacity: number;
  status: 'online' | 'offline';
  last_seen_at: number | null;
  created_at: number;
}

export interface RiderLocationRow {
  rider_id: string;
  lat: number;
  lng: number;
  geohash: string;
  updated_at: number;
}

export interface NormalizedItem {
  name: string;
  qty: number;
  price?: number;
}

export function iso(ms: number | null | undefined): string | null {
  return ms === null || ms === undefined ? null : new Date(Number(ms)).toISOString();
}

export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function getOrderRow(db: Db, orderId: string): OrderRow | undefined {
  return db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as OrderRow | undefined;
}

export function getRestaurantRow(db: Db, restaurantId: string): RestaurantRow | undefined {
  return db.prepare('SELECT * FROM restaurants WHERE id = ?').get(restaurantId) as RestaurantRow | undefined;
}

export function getRiderRow(db: Db, riderId: string): RiderRow | undefined {
  return db.prepare('SELECT * FROM riders WHERE id = ?').get(riderId) as RiderRow | undefined;
}

export function getRiderLocationRow(db: Db, riderId: string): RiderLocationRow | undefined {
  return db.prepare('SELECT * FROM rider_locations WHERE rider_id = ?').get(riderId) as RiderLocationRow | undefined;
}

export function parseItems(itemsJson: string): NormalizedItem[] {
  try {
    const parsed = JSON.parse(itemsJson);
    return Array.isArray(parsed) ? (parsed as NormalizedItem[]) : [];
  } catch {
    return [];
  }
}

/** Surge-aware pricing quote and dispatch signal for a point. */
export function computeSurgeMultiplier(db: Db, lat: number, lng: number, radiusM = 1200): number {
  const box = boundingBox(lat, lng, radiusM);
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count FROM orders
       WHERE status = 'READY' AND rider_id IS NULL
         AND pickup_lat BETWEEN ? AND ? AND pickup_lng BETWEEN ? AND ?`,
    )
    .get(box.minLat, box.maxLat, box.minLng, box.maxLng) as { count: number };
  const count = Number(row.count);
  return Math.round((1 + Math.min(0.5, 0.05 * count)) * 100) / 100;
}

export function serializeRider(db: Db, config: Config, rider: RiderRow, now: number) {
  const loc = getRiderLocationRow(db, rider.id);
  const online = rider.status === 'online' && rider.last_seen_at !== null && now - Number(rider.last_seen_at) < config.riderOfflineMs;
  const locationAgeS = loc ? Math.max(0, Math.round((now - Number(loc.updated_at)) / 1000)) : null;
  return {
    id: rider.id,
    name: rider.name,
    capacity: rider.capacity,
    status: online ? 'online' : 'offline',
    online,
    lat: loc ? Number(loc.lat) : null,
    lng: loc ? Number(loc.lng) : null,
    last_seen_at: iso(rider.last_seen_at),
    location_updated_at: loc ? iso(loc.updated_at) : null,
    location_age_seconds: locationAgeS,
    location_stale: loc ? now - Number(loc.updated_at) >= config.riderOfflineMs : true,
  };
}

export interface OrderJson {
  id: string;
  status: OrderStatus;
  payment_status: OrderRow['payment_status'];
  total: number;
  total_cents: number;
  currency: string;
  customer_id: string;
  restaurant_id: string;
  restaurant: { id: string; name: string; lat: number; lng: number; address: string | null } | null;
  items: NormalizedItem[];
  pickup: { lat: number; lng: number };
  dropoff: { lat: number; lng: number; address: string | null };
  notes: string | null;
  rider_id: string | null;
  rider: ReturnType<typeof serializeRider> | null;
  accepted_offer_id: string | null;
  batchable: boolean;
  batch_group_id: string | null;
  batch_order_ids: string[];
  surge_multiplier: number;
  eta_seconds: number | null;
  eta_at: string | null;
  cancel_reason: string | null;
  created_at: string | null;
  updated_at: string | null;
  accepted_at: string | null;
  ready_at: string | null;
  assigned_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
}

export function serializeOrder(db: Db, config: Config, row: OrderRow, now = Date.now()): OrderJson {
  const restaurant = getRestaurantRow(db, row.restaurant_id);
  const riderRow = row.rider_id ? getRiderRow(db, row.rider_id) : undefined;
  const rider = riderRow ? serializeRider(db, config, riderRow, now) : null;
  const pickupLat = Number(row.pickup_lat);
  const pickupLng = Number(row.pickup_lng);
  const dropoffLat = Number(row.dropoff_lat);
  const dropoffLng = Number(row.dropoff_lng);
  const etaSeconds = computeEtaSeconds({
    status: row.status,
    riderLat: rider?.lat,
    riderLng: rider?.lng,
    pickupLat,
    pickupLng,
    dropoffLat,
    dropoffLng,
    speedMps: config.etaSpeedMps,
    pickupBufferS: config.etaPickupBufferS,
  });
  let batchOrderIds: string[] = [];
  if (row.batch_group_id) {
    const siblings = db
      .prepare('SELECT id FROM orders WHERE batch_group_id = ? AND id <> ? ORDER BY created_at ASC, id ASC')
      .all(row.batch_group_id, row.id) as Array<{ id: string }>;
    batchOrderIds = siblings.map((sibling) => sibling.id);
  }
  return {
    id: row.id,
    status: row.status,
    payment_status: row.payment_status,
    total: Number(row.total_cents) / 100,
    total_cents: Number(row.total_cents),
    currency: row.currency,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    restaurant: restaurant
      ? { id: restaurant.id, name: restaurant.name, lat: Number(restaurant.lat), lng: Number(restaurant.lng), address: restaurant.address }
      : null,
    items: parseItems(row.items_json),
    pickup: { lat: pickupLat, lng: pickupLng },
    dropoff: { lat: dropoffLat, lng: dropoffLng, address: row.dropoff_address },
    notes: row.notes,
    rider_id: row.rider_id,
    rider,
    accepted_offer_id: row.accepted_offer_id,
    batchable: Boolean(row.batchable),
    batch_group_id: row.batch_group_id,
    batch_order_ids: batchOrderIds,
    surge_multiplier: computeSurgeMultiplier(db, pickupLat, pickupLng),
    eta_seconds: etaSeconds,
    eta_at: etaSeconds === null ? null : iso(now + etaSeconds * 1000),
    cancel_reason: row.cancel_reason,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
    accepted_at: iso(row.accepted_at),
    ready_at: iso(row.ready_at),
    assigned_at: iso(row.assigned_at),
    picked_up_at: iso(row.picked_up_at),
    delivered_at: iso(row.delivered_at),
    cancelled_at: iso(row.cancelled_at),
  };
}

/** Haversine helper exported here for quick route-level distance checks. */
export function distanceBetweenPickupAndDropoff(row: Pick<OrderRow, 'pickup_lat' | 'pickup_lng' | 'dropoff_lat' | 'dropoff_lng'>): number {
  return haversineMeters(Number(row.pickup_lat), Number(row.pickup_lng), Number(row.dropoff_lat), Number(row.dropoff_lng));
}

export { geohashEncode };
