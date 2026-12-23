import { randomUUID } from 'node:crypto';
import type { Config } from './config.js';
import { logOrderEvent, tx, type Db } from './db.js';
import { ApiError, conflict, forbidden, notFound } from './errors.js';
import { boundingBox, haversineMeters } from './geo.js';
import type { SqliteLocationStore } from './locationStore.js';
import { computeSurgeMultiplier, getOrderRow, type OrderRow } from './orderJson.js';

const BATCH_MAX_DROPOFF_DISTANCE_M = 2000;
const BATCH_MAX_PICKUP_DISTANCE_M = 200;
const SURGE_TIE_BAND_M = 50;
const MAX_RETRY_BACKOFF_MS = 1000;

interface OfferRow {
  id: string;
  order_id: string;
  rider_id: string;
  status: 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'REVOKED' | 'DECLINED';
  batch_group_id: string | null;
  expires_at: number;
  created_at: number;
  responded_at: number | null;
}

interface JobRow {
  id: number;
  order_id: string;
  kind: string;
  status: string;
  run_after: number;
  attempts: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

interface ChosenRider {
  rider_id: string;
  name: string;
  capacity: number;
  lat: number;
  lng: number;
  distance_m: number;
  surge_multiplier: number;
}

export interface AcceptSuccess {
  ok: true;
  offer_id: string;
  offer_ids: string[];
  order_ids: string[];
  batch: boolean;
}

interface AcceptFailure {
  ok: false;
  status: number;
  code: string;
  message: string;
  wake: boolean;
}

type AcceptOutcome = AcceptSuccess | AcceptFailure;

function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
}

/**
 * Durable, queue-driven dispatch engine.
 *
 * HTTP handlers only insert dispatch_jobs rows. This worker polls the queue,
 * expires offers, marks silent riders offline, and creates offers. All state
 * changes for one tick run in one SQLite IMMEDIATE transaction. Combined with
 * the partial unique index (one PENDING offer per order) and capacity checks
 * that count active orders plus pending offers, an order can never be assigned
 * to two riders and a rider can never exceed capacity.
 */
export class DispatchEngine {
  private readonly db: Db;
  private readonly config: Config;
  private readonly store: SqliteLocationStore;
  private running = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private wakeScheduled = false;

  constructor(db: Db, config: Config, store: SqliteLocationStore) {
    this.db = db;
    this.config = config;
    this.store = store;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule(0);
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Ask the worker to run soon. Dispatch still happens outside the request. */
  wake(): void {
    if (!this.running || this.wakeScheduled) return;
    this.wakeScheduled = true;
    const handle = setImmediate(() => {
      this.wakeScheduled = false;
      if (!this.running) return;
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      this.runTick();
    });
    handle.unref?.();
  }

  private schedule(delayMs: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.runTick();
    }, delayMs);
    this.timer.unref?.();
  }

  private runTick(): void {
    if (!this.running) return;
    const started = Date.now();
    try {
      this.tick();
    } catch (error) {
      console.error(JSON.stringify({ level: 'error', component: 'dispatch_worker', message: 'tick_failed', error: String(error) }));
    } finally {
      if (this.running) {
        const elapsed = Date.now() - started;
        this.schedule(Math.max(0, this.config.workerPollMs - elapsed));
      }
    }
  }

  /** Process one queue tick synchronously. Exposed for integration tests. */
  tick(now = Date.now()): void {
    tx(this.db, () => {
      this.expireDueOffersTx(now);
      this.sweepOfflineRidersTx(now);
      const jobs = this.db
        .prepare("SELECT * FROM dispatch_jobs WHERE status = 'QUEUED' AND run_after <= ? ORDER BY run_after ASC, id ASC LIMIT ?")
        .all(now, this.config.workerBatchSize) as unknown as JobRow[];
      for (const job of jobs) this.processJobTx(job, now);
    });
  }

  // ----------------------------- queue ----------------------------------

  /** Enqueue an OFFER job for a READY, paid, unassigned order. */
  enqueue(orderId: string, now = Date.now()): boolean {
    const queued = tx(this.db, () => this.enqueueTx(orderId, now, now));
    this.wake();
    return queued;
  }

  private enqueueTx(orderId: string, now: number, runAfter: number): boolean {
    const order = this.db
      .prepare('SELECT id, status, payment_status, rider_id FROM orders WHERE id = ?')
      .get(orderId) as { id: string; status: string; payment_status: string; rider_id: string | null } | undefined;
    if (!order || order.status !== 'READY' || order.payment_status !== 'paid' || order.rider_id) return false;
    const pending = this.db.prepare("SELECT 1 AS x FROM offers WHERE order_id = ? AND status = 'PENDING' LIMIT 1").get(orderId);
    if (pending) return false;
    const existing = this.db
      .prepare("SELECT id FROM dispatch_jobs WHERE order_id = ? AND status = 'QUEUED' ORDER BY id ASC LIMIT 1")
      .get(orderId) as { id: number } | undefined;
    if (existing) {
      this.db
        .prepare('UPDATE dispatch_jobs SET run_after = MIN(run_after, ?), updated_at = ? WHERE id = ?')
        .run(runAfter, now, existing.id);
      return true;
    }
    this.db
      .prepare("INSERT INTO dispatch_jobs (order_id, kind, status, run_after, attempts, created_at, updated_at) VALUES (?, 'OFFER', 'QUEUED', ?, 0, ?, ?)")
      .run(orderId, runAfter, now, now);
    return true;
  }

  private markJobDoneTx(jobId: number, now: number, error: string | null = null): void {
    this.db.prepare("UPDATE dispatch_jobs SET status = 'DONE', last_error = ?, updated_at = ? WHERE id = ?").run(error, now, jobId);
  }

  private expireDueOffersTx(now: number): void {
    const due = this.db
      .prepare("SELECT * FROM offers WHERE status = 'PENDING' AND expires_at <= ? ORDER BY expires_at ASC")
      .all(now) as unknown as OfferRow[];
    for (const offer of due) {
      this.expireOffer(offer, now, { by: 'timeout' });
    }
  }

  /** Expire one pending offer (and the rest of its batch group). */
  private expireOffer(offer: OfferRow, now: number, extra: Record<string, unknown> = {}): void {
    const group = offer.batch_group_id
      ? (this.db
          .prepare("SELECT * FROM offers WHERE batch_group_id = ? AND rider_id = ? AND status = 'PENDING'")
          .all(offer.batch_group_id, offer.rider_id) as unknown as OfferRow[])
      : [offer];
    for (const member of group) {
      const result = this.db
        .prepare("UPDATE offers SET status = 'EXPIRED', responded_at = ? WHERE id = ? AND status = 'PENDING'")
        .run(now, member.id);
      if (Number(result.changes) === 0) continue;
      logOrderEvent(this.db, member.order_id, 'OFFER_EXPIRED', { offer_id: member.id, rider_id: member.rider_id, ...extra }, now);
    }
    for (const member of group) {
      if (offer.batch_group_id) {
        this.db
          .prepare("UPDATE orders SET batch_group_id = NULL, updated_at = ? WHERE id = ? AND batch_group_id = ? AND status = 'READY' AND rider_id IS NULL")
          .run(now, member.order_id, offer.batch_group_id);
      }
      this.enqueueTx(member.order_id, now, now);
    }
  }

  // --------------------------- offline sweep -----------------------------

  private sweepOfflineRidersTx(now: number): void {
    const offlineRiderIds = this.store.sweepOffline(now);
    for (const riderId of offlineRiderIds) {
      this.revokeAllPendingForRiderTx(riderId, now, 'RIDER_OFFLINE');
    }
  }

  private revokeAllPendingForRiderTx(riderId: string, now: number, reason: string): void {
    const pending = this.db
      .prepare("SELECT * FROM offers WHERE rider_id = ? AND status = 'PENDING' ORDER BY created_at ASC")
      .all(riderId) as unknown as OfferRow[];
    for (const offer of pending) {
      this.revokeOrDeclineOfferTx(offer, 'REVOKED', now, { reason });
    }
  }

  private revokeOrDeclineOfferTx(
    offer: OfferRow,
    newStatus: 'REVOKED' | 'DECLINED',
    now: number,
    extra: Record<string, unknown> = {},
  ): { offerIds: string[]; orderIds: string[] } {
    const group = offer.batch_group_id
      ? (this.db
          .prepare("SELECT * FROM offers WHERE batch_group_id = ? AND rider_id = ? AND status = 'PENDING'")
          .all(offer.batch_group_id, offer.rider_id) as unknown as OfferRow[])
      : [offer];
    const offerIds: string[] = [];
    const orderIds: string[] = [];
    for (const member of group) {
      const result = this.db
        .prepare('UPDATE offers SET status = ?, responded_at = ? WHERE id = ? AND status = ?')
        .run(newStatus, now, member.id, 'PENDING');
      if (Number(result.changes) === 0) continue;
      offerIds.push(member.id);
      orderIds.push(member.order_id);
      logOrderEvent(
        this.db,
        member.order_id,
        newStatus === 'DECLINED' ? 'OFFER_DECLINED' : 'OFFER_REVOKED',
        { offer_id: member.id, rider_id: member.rider_id, ...extra },
        now,
      );
    }
    for (const orderId of orderIds) {
      if (offer.batch_group_id) {
        this.db
          .prepare("UPDATE orders SET batch_group_id = NULL, updated_at = ? WHERE id = ? AND batch_group_id = ? AND status = 'READY' AND rider_id IS NULL")
          .run(now, orderId, offer.batch_group_id);
      }
      this.enqueueTx(orderId, now, now);
    }
    return { offerIds, orderIds };
  }

  // --------------------------- job processing ----------------------------

  private processJobTx(job: JobRow, now: number): void {
    const order = getOrderRow(this.db, job.order_id);
    if (!order || order.status !== 'READY' || order.payment_status !== 'paid' || order.rider_id) {
      this.markJobDoneTx(job.id, now, 'ORDER_NOT_READY');
      return;
    }
    const pending = this.db.prepare("SELECT 1 AS x FROM offers WHERE order_id = ? AND status = 'PENDING' LIMIT 1").get(order.id);
    if (pending) {
      this.markJobDoneTx(job.id, now, 'ALREADY_OFFERED');
      return;
    }

    let groupOrders: OrderRow[] = [order];
    if (order.batchable) {
      const sibling = this.findBatchSiblingTx(order, now);
      if (sibling) groupOrders.push(sibling);
    }

    let needed = groupOrders.length;
    let rider = this.findNearestEligibleRiderTx(order.pickup_lat, order.pickup_lng, groupOrders, needed, now);
    // Never let a batch wait forever while single-capacity riders are free.
    if (!rider && needed > 1) {
      rider = this.findNearestEligibleRiderTx(order.pickup_lat, order.pickup_lng, [order], 1, now);
      if (rider) {
        groupOrders = [order];
        needed = 1;
      }
    }

    if (!rider) {
      const attempts = Number(job.attempts) + 1;
      const backoff = Math.min(MAX_RETRY_BACKOFF_MS, 250 * attempts);
      this.db
        .prepare("UPDATE dispatch_jobs SET attempts = ?, run_after = ?, last_error = 'NO_RIDER_AVAILABLE', updated_at = ? WHERE id = ?")
        .run(attempts, now + backoff, now, job.id);
      return;
    }

    const groupId = groupOrders.length > 1 ? newId('batch') : null;
    const expiresAt = now + this.config.offerTimeoutMs;
    for (const groupOrder of groupOrders) {
      const offerId = newId('off');
      this.db
        .prepare(
          "INSERT INTO offers (id, order_id, rider_id, status, batch_group_id, expires_at, created_at) VALUES (?, ?, ?, 'PENDING', ?, ?, ?)",
        )
        .run(offerId, groupOrder.id, rider.rider_id, groupId, expiresAt, now);
      if (groupId) {
        this.db
          .prepare("UPDATE orders SET batch_group_id = ?, updated_at = ? WHERE id = ? AND status = 'READY' AND rider_id IS NULL")
          .run(groupId, now, groupOrder.id);
      }
      logOrderEvent(
        this.db,
        groupOrder.id,
        'OFFER_CREATED',
        {
          offer_id: offerId,
          rider_id: rider.rider_id,
          expires_at: expiresAt,
          batch_group_id: groupId,
          distance_m: Math.round(rider.distance_m),
        },
        now,
      );
      this.db
        .prepare("UPDATE dispatch_jobs SET status = 'DONE', last_error = NULL, updated_at = ? WHERE order_id = ? AND status = 'QUEUED'")
        .run(now, groupOrder.id);
    }
    this.markJobDoneTx(job.id, now, null);
  }

  private findBatchSiblingTx(order: OrderRow, now: number): OrderRow | null {
    const box = boundingBox(order.dropoff_lat, order.dropoff_lng, BATCH_MAX_DROPOFF_DISTANCE_M);
    const rows = this.db
      .prepare(
        `SELECT o.* FROM orders o
         WHERE o.id <> ?
           AND o.restaurant_id = ?
           AND o.status = 'READY'
           AND o.payment_status = 'paid'
           AND o.rider_id IS NULL
           AND o.batchable = 1
           AND o.batch_group_id IS NULL
           AND o.dropoff_lat BETWEEN ? AND ?
           AND o.dropoff_lng BETWEEN ? AND ?
           AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
         ORDER BY o.created_at ASC, o.id ASC
         LIMIT 8`,
      )
      .all(order.id, order.restaurant_id, box.minLat, box.maxLat, box.minLng, box.maxLng) as unknown as OrderRow[];
    let best: { row: OrderRow; dist: number } | null = null;
    for (const row of rows) {
      if (row.ready_at === null) continue;
      const pickupDistance = haversineMeters(order.pickup_lat, order.pickup_lng, row.pickup_lat, row.pickup_lng);
      if (pickupDistance > BATCH_MAX_PICKUP_DISTANCE_M) continue;
      const dropoffDistance = haversineMeters(order.dropoff_lat, order.dropoff_lng, row.dropoff_lat, row.dropoff_lng);
      if (dropoffDistance > BATCH_MAX_DROPOFF_DISTANCE_M) continue;
      if (!best || dropoffDistance < best.dist) best = { row, dist: dropoffDistance };
    }
    return best ? best.row : null;
  }

  private findNearestEligibleRiderTx(
    pickupLat: number,
    pickupLng: number,
    groupOrders: OrderRow[],
    needed: number,
    now: number,
  ): ChosenRider | null {
    const onlineSince = now - this.config.riderOfflineMs;
    const candidates = this.store.findOnlineRidersWithin(pickupLat, pickupLng, this.config.dispatchRadiusM, onlineSince);
    if (candidates.length === 0) return null;

    const groupOrderIds = groupOrders.map((order) => order.id);
    const placeholders = groupOrderIds.map(() => '?').join(',');
    const offered = new Set(
      (
        this.db
          .prepare(`SELECT DISTINCT rider_id FROM offers WHERE order_id IN (${placeholders})`)
          .all(...groupOrderIds) as Array<{ rider_id: string }>
      ).map((row) => row.rider_id),
    );

    const activeRows = this.db
      .prepare("SELECT rider_id, COUNT(*) AS count FROM orders WHERE rider_id IS NOT NULL AND status IN ('READY', 'PICKED_UP') GROUP BY rider_id")
      .all() as Array<{ rider_id: string; count: number }>;
    const pendingRows = this.db
      .prepare("SELECT rider_id, COUNT(*) AS count FROM offers WHERE status = 'PENDING' AND expires_at > ? GROUP BY rider_id")
      .all(now) as Array<{ rider_id: string; count: number }>;
    const used = new Map<string, number>();
    for (const row of activeRows) used.set(row.rider_id, (used.get(row.rider_id) ?? 0) + Number(row.count));
    for (const row of pendingRows) used.set(row.rider_id, (used.get(row.rider_id) ?? 0) + Number(row.count));

    const eligible: ChosenRider[] = [];
    for (const candidate of candidates) {
      if (offered.has(candidate.rider_id)) continue;
      const available = candidate.capacity - (used.get(candidate.rider_id) ?? 0);
      if (available < needed) continue;
      const distance = haversineMeters(candidate.lat, candidate.lng, pickupLat, pickupLng);
      if (distance > this.config.dispatchRadiusM) continue;
      eligible.push({
        rider_id: candidate.rider_id,
        name: candidate.name,
        capacity: candidate.capacity,
        lat: candidate.lat,
        lng: candidate.lng,
        distance_m: distance,
        surge_multiplier: 1,
      });
    }
    if (eligible.length === 0) return null;
    eligible.sort((a, b) => a.distance_m - b.distance_m || a.rider_id.localeCompare(b.rider_id));

    // Pure nearest wins unless another eligible rider is within a 50 m band and
    // sits in a hotter demand zone. This makes assignment surge-aware without
    // sending a rider far away.
    const nearestDistance = eligible[0]!.distance_m;
    const band = eligible.filter((candidate) => candidate.distance_m <= nearestDistance + SURGE_TIE_BAND_M);
    if (band.length === 1) return band[0]!;
    for (const candidate of band) {
      candidate.surge_multiplier = computeSurgeMultiplier(this.db, candidate.lat, candidate.lng, 800);
    }
    band.sort(
      (a, b) =>
        b.surge_multiplier - a.surge_multiplier ||
        a.distance_m - b.distance_m ||
        a.rider_id.localeCompare(b.rider_id),
    );
    return band[0]!;
  }

  // ------------------------- accept / decline ----------------------------

  acceptOffer(riderId: string, offerId: string, now = Date.now()): AcceptSuccess {
    const outcome = tx(this.db, (): AcceptOutcome => {
      const offer = this.db.prepare('SELECT * FROM offers WHERE id = ?').get(offerId) as OfferRow | undefined;
      if (!offer) throw notFound('OFFER_NOT_FOUND', 'The offer was not found.');
      if (offer.rider_id !== riderId) throw forbidden('OFFER_NOT_FOR_RIDER', 'This offer belongs to another rider.');
      if (offer.status === 'EXPIRED') throw conflict('OFFER_EXPIRED', 'This offer expired before it was accepted.');
      if (offer.status === 'ACCEPTED') throw conflict('OFFER_ALREADY_ACCEPTED', 'This offer was already accepted.');
      if (offer.status !== 'PENDING') throw conflict('OFFER_NOT_PENDING', `This offer is ${offer.status.toLowerCase()} and cannot be accepted.`);

      const rider = this.db.prepare('SELECT * FROM riders WHERE id = ?').get(riderId) as
        | { id: string; capacity: number; status: string; last_seen_at: number | null }
        | undefined;
      if (!rider) throw notFound('RIDER_NOT_FOUND', 'The rider was not found.');

      if (offer.expires_at <= now) {
        this.expireOffer(offer, now, { late_accept_attempt: true });
        return { ok: false, status: 409, code: 'OFFER_EXPIRED', message: 'This offer expired before it was accepted.', wake: true };
      }

      const riderOnline = rider.status === 'online' && rider.last_seen_at !== null && now - Number(rider.last_seen_at) < this.config.riderOfflineMs;
      if (!riderOnline) {
        this.db.prepare("UPDATE riders SET status = 'offline' WHERE id = ?").run(riderId);
        this.revokeAllPendingForRiderTx(riderId, now, 'RIDER_OFFLINE');
        return { ok: false, status: 409, code: 'RIDER_OFFLINE', message: 'The rider is offline and cannot accept offers.', wake: true };
      }

      const group = offer.batch_group_id
        ? (this.db
            .prepare("SELECT * FROM offers WHERE batch_group_id = ? AND rider_id = ? AND status = 'PENDING' ORDER BY created_at ASC, id ASC")
            .all(offer.batch_group_id, riderId) as unknown as OfferRow[])
        : [offer];
      if (!group.some((member) => member.id === offer.id)) {
        throw conflict('OFFER_NOT_PENDING', 'This offer is no longer pending.');
      }
      if (group.some((member) => member.expires_at <= now)) {
        this.expireOffer(offer, now, { late_accept_attempt: true });
        return { ok: false, status: 409, code: 'OFFER_EXPIRED', message: 'This offer expired before it was accepted.', wake: true };
      }

      const orders: OrderRow[] = [];
      for (const member of group) {
        const order = getOrderRow(this.db, member.order_id);
        if (!order || order.status !== 'READY' || order.payment_status !== 'paid' || order.rider_id !== null || order.accepted_offer_id !== null) {
          throw conflict('ORDER_NOT_AVAILABLE', 'The order is no longer available for this offer.', { order_id: member.order_id });
        }
        orders.push(order);
      }

      const groupOfferIds = group.map((member) => member.id);
      const groupPlaceholders = groupOfferIds.map(() => '?').join(',');
      const active = this.db
        .prepare("SELECT COUNT(*) AS count FROM orders WHERE rider_id = ? AND status IN ('READY', 'PICKED_UP')")
        .get(riderId) as { count: number };
      const pendingOther = this.db
        .prepare(`SELECT COUNT(*) AS count FROM offers WHERE rider_id = ? AND status = 'PENDING' AND id NOT IN (${groupPlaceholders})`)
        .get(riderId, ...groupOfferIds) as { count: number };
      const committedAfterAccept = Number(active.count) + Number(pendingOther.count) + group.length;
      if (committedAfterAccept > Number(rider.capacity)) {
        throw conflict('RIDER_CAPACITY_EXCEEDED', 'The rider does not have enough capacity for this offer.', {
          capacity: Number(rider.capacity),
          active_orders: Number(active.count),
          other_pending_offers: Number(pendingOther.count),
          requested: group.length,
        });
      }

      // Conditional updates are the final concurrency guard. If any row moved
      // out of PENDING/READY, the whole transaction rolls back.
      for (const member of group) {
        const updated = this.db
          .prepare("UPDATE offers SET status = 'ACCEPTED', responded_at = ? WHERE id = ? AND status = 'PENDING'")
          .run(now, member.id);
        if (Number(updated.changes) !== 1) throw conflict('OFFER_NOT_PENDING', 'This offer is no longer pending.');
      }
      for (let index = 0; index < group.length; index += 1) {
        const member = group[index]!;
        const order = orders[index]!;
        const updated = this.db
          .prepare(
            "UPDATE orders SET rider_id = ?, accepted_offer_id = ?, assigned_at = ?, updated_at = ? WHERE id = ? AND status = 'READY' AND rider_id IS NULL",
          )
          .run(riderId, member.id, now, now, order.id);
        if (Number(updated.changes) !== 1) {
          throw conflict('ORDER_NOT_AVAILABLE', 'The order is no longer available for this offer.', { order_id: order.id });
        }
        // Defensive: there is normally no other live offer for this order.
        this.db
          .prepare("UPDATE offers SET status = 'REVOKED', responded_at = ? WHERE order_id = ? AND status = 'PENDING' AND id <> ?")
          .run(now, order.id, member.id);
        logOrderEvent(
          this.db,
          order.id,
          'OFFER_ACCEPTED',
          { offer_id: member.id, rider_id: riderId, batch_group_id: member.batch_group_id },
          now,
        );
        logOrderEvent(
          this.db,
          order.id,
          'RIDER_ASSIGNED',
          { rider_id: riderId, offer_id: member.id, batch_group_id: member.batch_group_id },
          now,
        );
        this.db.prepare("UPDATE dispatch_jobs SET status = 'DONE', updated_at = ? WHERE order_id = ? AND status = 'QUEUED'").run(now, order.id);
      }

      return {
        ok: true,
        offer_id: offer.id,
        offer_ids: groupOfferIds,
        order_ids: orders.map((order) => order.id),
        batch: group.length > 1,
      };
    });

    if (!outcome.ok) {
      if (outcome.wake) this.wake();
      throw new ApiError(outcome.status, outcome.code, outcome.message);
    }
    return outcome;
  }

  declineOffer(riderId: string, offerId: string, now = Date.now()): { offer_ids: string[]; order_ids: string[] } {
    const outcome = tx(this.db, () => {
      const offer = this.db.prepare('SELECT * FROM offers WHERE id = ?').get(offerId) as OfferRow | undefined;
      if (!offer) throw notFound('OFFER_NOT_FOUND', 'The offer was not found.');
      if (offer.rider_id !== riderId) throw forbidden('OFFER_NOT_FOR_RIDER', 'This offer belongs to another rider.');
      if (offer.status !== 'PENDING') throw conflict('OFFER_NOT_PENDING', `This offer is ${offer.status.toLowerCase()} and cannot be declined.`);
      if (offer.expires_at <= now) {
        this.expireOffer(offer, now, { late_decline_attempt: true });
        return { ok: false as const, wake: true };
      }
      const revoked = this.revokeOrDeclineOfferTx(offer, 'DECLINED', now);
      return { ok: true as const, ...revoked };
    });
    if (!outcome.ok) {
      this.wake();
      throw conflict('OFFER_EXPIRED', 'This offer expired before it could be declined.');
    }
    this.wake();
    return { offer_ids: outcome.offerIds, order_ids: outcome.orderIds };
  }

  /**
   * Cancel any pending offer for an order (and its batch group) and remove
   * queued dispatch jobs. A READY sibling in a batch is re-queued.
   */
  revokeOrderWorkTx(orderId: string, now: number): void {
    const pending = this.db.prepare("SELECT * FROM offers WHERE order_id = ? AND status = 'PENDING'").all(orderId) as unknown as OfferRow[];
    for (const offer of pending) {
      this.revokeOrDeclineOfferTx(offer, 'REVOKED', now, { reason: 'ORDER_CANCELLED' });
    }
    this.db.prepare("UPDATE dispatch_jobs SET status = 'DONE', updated_at = ? WHERE order_id = ? AND status = 'QUEUED'").run(now, orderId);
  }

  listOffersForRider(riderId: string, now = Date.now()): Array<{ offer_id: string; order_id: string }> {
    const rows = this.db
      .prepare(
        "SELECT id, order_id FROM offers WHERE rider_id = ? AND status = 'PENDING' AND expires_at > ? ORDER BY created_at ASC, id ASC",
      )
      .all(riderId, now) as Array<{ id: string; order_id: string }>;
    return rows.map((row) => ({ offer_id: row.id, order_id: row.order_id }));
  }
}
