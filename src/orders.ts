import { createHash, randomUUID } from 'node:crypto';
import type { AuthContext } from './auth.js';
import type { Config } from './config.js';
import { logOrderEvent, tx, type Db } from './db.js';
import type { DispatchEngine } from './dispatch.js';
import { ApiError, badRequest, conflict, forbidden, notFound } from './errors.js';
import {
  getOrderRow,
  getRestaurantRow,
  serializeOrder,
  type NormalizedItem,
  type OrderJson,
  type OrderRow,
  type OrderStatus,
} from './orderJson.js';
import type { TrackingHub } from './tracking.js';
import type { CreateOrderInput, OrderStatusInput } from './validation.js';

const ALLOWED_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

function newOrderId(): string {
  return `ord_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Deterministic JSON: sorted object keys, stable for idempotency hashing. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => stableStringify(entry)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
}

function normalizeItems(rawItems: CreateOrderInput['items']): NormalizedItem[] {
  if (!rawItems || rawItems.length === 0) return [{ name: 'Order', qty: 1 }];
  return rawItems.map((rawItem, index) => {
    if (typeof rawItem === 'string') return { name: rawItem, qty: 1 };
    const record = rawItem as Record<string, unknown>;
    const name = record.name ?? record.title;
    if (typeof name !== 'string' || name.trim() === '') {
      throw badRequest('VALIDATION_ERROR', `items.${index}.name is required.`, [{ path: `items.${index}.name`, message: 'Item name is required.' }]);
    }
    const qtyRaw = record.qty ?? record.quantity ?? 1;
    const qty = typeof qtyRaw === 'string' ? Number(qtyRaw) : Number(qtyRaw);
    if (!Number.isFinite(qty) || qty <= 0 || qty > 1000) {
      throw badRequest('VALIDATION_ERROR', `items.${index}.qty must be between 0 and 1000.`, [
        { path: `items.${index}.qty`, message: 'Quantity must be a positive number up to 1000.' },
      ]);
    }
    const priceRaw = record.price ?? record.unit_price;
    const item: NormalizedItem = { name: name.trim(), qty };
    if (priceRaw !== undefined) {
      const price = Number(priceRaw);
      if (!Number.isFinite(price) || price < 0) {
        throw badRequest('VALIDATION_ERROR', `items.${index}.price must be a non-negative number.`);
      }
      item.price = price;
    }
    return item;
  });
}

function resolveTotalCents(input: CreateOrderInput, items: NormalizedItem[]): number {
  if (input.total_cents !== undefined) return Math.round(Number(input.total_cents));
  const explicit = input.total ?? input.total_amount ?? input.amount;
  if (explicit !== undefined) return Math.round(Number(explicit) * 100);
  const priced = items.filter((item) => item.price !== undefined);
  if (priced.length > 0) {
    const sum = items.reduce((total, item) => total + (item.price ?? 0) * item.qty, 0);
    return Math.round(sum * 100);
  }
  // A minimal body with no total and no prices still creates a payable order.
  // Clients that care about the amount should always send total.
  return 2000;
}

export class OrderService {
  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly engine: DispatchEngine,
    private readonly tracker: TrackingHub,
  ) {}

  create(auth: AuthContext, input: CreateOrderInput, rawIdempotencyKey: string | undefined): { order: OrderJson; replayed: boolean } {
    if (auth.role !== 'customer') {
      throw forbidden('FORBIDDEN', 'Only customers can create orders.');
    }
    const idempotencyKey = (rawIdempotencyKey ?? '').trim();
    if (!idempotencyKey) {
      throw badRequest('IDEMPOTENCY_KEY_REQUIRED', 'The Idempotency-Key header is required.');
    }
    if (idempotencyKey.length > 255) {
      throw badRequest('VALIDATION_ERROR', 'The Idempotency-Key header must be at most 255 characters.');
    }

    const restaurantId = input.restaurant_id ?? input.restaurantId;
    if (!restaurantId) {
      throw badRequest('VALIDATION_ERROR', 'restaurant_id is required.', [{ path: 'restaurant_id', message: 'restaurant_id is required.' }]);
    }

    const now = Date.now();
    const result = tx(this.db, () => {
      const customer = this.db.prepare('SELECT * FROM customers WHERE id = ?').get(auth.actorId) as
        | { id: string; default_lat: number; default_lng: number }
        | undefined;
      if (!customer) throw notFound('CUSTOMER_NOT_FOUND', 'The customer profile was not found.');

      const items = normalizeItems(input.items);
      const totalCents = resolveTotalCents(input, items);
      const currency = input.currency ?? 'USD';

      let dropoffLat = Number(customer.default_lat);
      let dropoffLng = Number(customer.default_lng);
      let dropoffAddress = input.dropoff_address ?? null;
      if (input.dropoff) {
        dropoffLat = Number(input.dropoff.lat);
        dropoffLng = Number(input.dropoff.lng);
        dropoffAddress = input.dropoff.address ?? dropoffAddress;
      } else if (input.dropoff_lat !== undefined || input.dropoff_lng !== undefined) {
        if (input.dropoff_lat === undefined || input.dropoff_lng === undefined) {
          throw badRequest('VALIDATION_ERROR', 'dropoff_lat and dropoff_lng must be provided together.');
        }
        dropoffLat = Number(input.dropoff_lat);
        dropoffLng = Number(input.dropoff_lng);
      }

      const requestHash = sha256(
        stableStringify({
          restaurant_id: restaurantId,
          items,
          total_cents: totalCents,
          currency,
          dropoff: { lat: dropoffLat, lng: dropoffLng, address: dropoffAddress },
          notes: input.notes ?? null,
          batchable: Boolean(input.batchable),
        }),
      );

      const existing = this.db
        .prepare('SELECT * FROM orders WHERE customer_id = ? AND idempotency_key = ?')
        .get(auth.actorId, idempotencyKey) as OrderRow | undefined;
      if (existing) {
        if (existing.request_hash !== requestHash) {
          throw conflict('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key was already used with a different request body.', {
            existing_order_id: existing.id,
          });
        }
        return { row: existing, replayed: true };
      }

      const restaurant = getRestaurantRow(this.db, restaurantId);
      if (!restaurant) throw notFound('RESTAURANT_NOT_FOUND', 'The restaurant was not found.');

      const orderId = newOrderId();
      this.db
        .prepare(
          `INSERT INTO orders (
             id, customer_id, restaurant_id, status, payment_status, total_cents, currency, items_json,
             pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, dropoff_address, notes,
             idempotency_key, request_hash, batchable, created_at, updated_at
           ) VALUES (?, ?, ?, 'PLACED', 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          orderId,
          auth.actorId,
          restaurantId,
          totalCents,
          currency,
          JSON.stringify(items),
          Number(restaurant.lat),
          Number(restaurant.lng),
          dropoffLat,
          dropoffLng,
          dropoffAddress,
          input.notes ?? null,
          idempotencyKey,
          requestHash,
          input.batchable ? 1 : 0,
          now,
          now,
        );
      logOrderEvent(this.db, orderId, 'ORDER_PLACED', { total_cents: totalCents, currency, restaurant_id: restaurantId }, now);
      return { row: getOrderRow(this.db, orderId)!, replayed: false };
    });

    return { order: serializeOrder(this.db, this.config, result.row, now), replayed: result.replayed };
  }

  get(auth: AuthContext, orderId: string): OrderJson {
    const row = getOrderRow(this.db, orderId);
    if (!row) throw notFound('ORDER_NOT_FOUND', 'The order was not found.');
    this.assertCanView(auth, row);
    return serializeOrder(this.db, this.config, row);
  }

  assertCanView(auth: AuthContext, row: OrderRow): void {
    if (auth.role === 'admin') return;
    if (auth.role === 'customer' && row.customer_id === auth.actorId) return;
    if (auth.role === 'restaurant' && row.restaurant_id === auth.actorId) return;
    if (auth.role === 'rider') {
      if (row.rider_id === auth.actorId) return;
      const offered = this.db.prepare('SELECT 1 AS x FROM offers WHERE order_id = ? AND rider_id = ? LIMIT 1').get(row.id, auth.actorId);
      if (offered) return;
    }
    throw forbidden('FORBIDDEN', 'You do not have access to this order.');
  }

  /**
   * Apply a state transition. Role authorization, transition legality, payment
   * gating and side effects (queueing dispatch, cancelling offers) are all
   * checked inside one transaction.
   */
  transition(auth: AuthContext, orderId: string, input: OrderStatusInput): OrderJson {
    const now = Date.now();
    const target = input.resolvedStatus;

    tx(this.db, () => {
      const row = getOrderRow(this.db, orderId);
      if (!row) throw notFound('ORDER_NOT_FOUND', 'The order was not found.');

      // 1. Role and ownership checks.
      if (auth.role === 'admin') {
        // Admins may drive any legal transition.
      } else if (target === 'ACCEPTED' || target === 'READY') {
        if (auth.role !== 'restaurant') throw forbidden('FORBIDDEN', 'Only the restaurant can accept or mark an order ready.');
        if (row.restaurant_id !== auth.actorId) throw forbidden('FORBIDDEN', 'This order belongs to another restaurant.');
      } else if (target === 'PICKED_UP' || target === 'DELIVERED') {
        if (auth.role !== 'rider') throw forbidden('FORBIDDEN', 'Only the assigned rider can pick up or deliver an order.');
        if (!row.rider_id) throw conflict('NO_RIDER_ASSIGNED', 'No rider is assigned to this order yet.');
        if (row.rider_id !== auth.actorId) throw forbidden('NOT_ASSIGNED_RIDER', 'This order is assigned to another rider.');
      } else if (target === 'CANCELLED') {
        if (auth.role !== 'customer') throw forbidden('FORBIDDEN', 'Only the customer or an admin can cancel an order.');
        if (row.customer_id !== auth.actorId) throw forbidden('FORBIDDEN', 'This order belongs to another customer.');
      } else {
        throw forbidden('FORBIDDEN', 'This role cannot perform that transition.');
      }

      // 2. Cancellation rules and legal state transitions.
      if (target === 'CANCELLED') {
        if (auth.role === 'admin') {
          if (!['PLACED', 'ACCEPTED', 'READY'].includes(row.status)) {
            throw conflict('CANCELLATION_NOT_ALLOWED', `An order in ${row.status} cannot be cancelled.`);
          }
        } else if (!['PLACED', 'ACCEPTED'].includes(row.status)) {
          throw conflict('CANCELLATION_NOT_ALLOWED', 'A customer can cancel only before the restaurant marks the order ready.', {
            status: row.status,
          });
        }
      } else {
        const allowed = ALLOWED_TRANSITIONS[row.status] ?? [];
        if (!allowed.includes(target)) {
          throw conflict('ILLEGAL_TRANSITION', `Cannot move an order from ${row.status} to ${target}.`, {
            from: row.status,
            to: target,
            allowed,
          });
        }
      }

      // 3. Payment and rider preconditions.
      if (target === 'ACCEPTED' && row.payment_status !== 'paid') {
        throw new ApiError(402, 'PAYMENT_REQUIRED', 'Payment must succeed before the restaurant can accept this order.');
      }
      if (target === 'PICKED_UP' && !row.rider_id) {
        throw conflict('NO_RIDER_ASSIGNED', 'A rider must accept the order before it can be picked up.');
      }

      // 4. Update with a compare-and-set on the old status.
      let changes = 0;
      if (target === 'ACCEPTED') {
        changes = Number(
          this.db
            .prepare("UPDATE orders SET status = 'ACCEPTED', accepted_at = ?, updated_at = ? WHERE id = ? AND status = ?")
            .run(now, now, orderId, row.status).changes,
        );
      } else if (target === 'READY') {
        changes = Number(
          this.db
            .prepare("UPDATE orders SET status = 'READY', ready_at = ?, updated_at = ? WHERE id = ? AND status = ?")
            .run(now, now, orderId, row.status).changes,
        );
      } else if (target === 'PICKED_UP') {
        changes = Number(
          this.db
            .prepare("UPDATE orders SET status = 'PICKED_UP', picked_up_at = ?, updated_at = ? WHERE id = ? AND status = ?")
            .run(now, now, orderId, row.status).changes,
        );
      } else if (target === 'DELIVERED') {
        changes = Number(
          this.db
            .prepare("UPDATE orders SET status = 'DELIVERED', delivered_at = ?, updated_at = ? WHERE id = ? AND status = ?")
            .run(now, now, orderId, row.status).changes,
        );
      } else if (target === 'CANCELLED') {
        const reason = input.reason ?? input.cancel_reason ?? 'Cancelled by user';
        const nextPaymentStatus = row.payment_status === 'paid' ? 'refund_pending' : row.payment_status;
        changes = Number(
          this.db
            .prepare(
              "UPDATE orders SET status = 'CANCELLED', cancelled_at = ?, cancel_reason = ?, payment_status = ?, batch_group_id = NULL, updated_at = ? WHERE id = ? AND status = ?",
            )
            .run(now, reason, nextPaymentStatus, now, orderId, row.status).changes,
        );
      }
      if (changes !== 1) {
        throw conflict('ILLEGAL_TRANSITION', 'The order changed state before this transition could be applied.', {
          from: row.status,
          to: target,
        });
      }

      logOrderEvent(
        this.db,
        orderId,
        `ORDER_${target}`,
        { from: row.status, to: target, by_user_id: auth.userId, by_role: auth.role },
        now,
      );

      // 5. Side effects.
      if (target === 'READY') {
        // Queue only. The HTTP response does not run dispatch.
        this.engine.enqueue(orderId, now);
      }
      if (target === 'CANCELLED') {
        this.engine.revokeOrderWorkTx(orderId, now);
        if (row.payment_status === 'paid') {
          logOrderEvent(this.db, orderId, 'REFUND_PENDING', { reason: input.reason ?? input.cancel_reason ?? 'Cancelled by user' }, now);
        }
      }
    });

    const updated = getOrderRow(this.db, orderId)!;
    const serialized = serializeOrder(this.db, this.config, updated, now);
    this.tracker.publishOrder(orderId, 'order_update', now);
    return serialized;
  }
}
