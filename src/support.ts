import type { AuthContext } from './auth.js';
import type { Config } from './config.js';
import type { Db } from './db.js';
import { badRequest, forbidden, notFound } from './errors.js';
import { haversineMeters } from './geo.js';
import {
  getOrderRow,
  getRiderRow,
  iso,
  serializeOrder,
  serializeRider,
  type OrderJson,
  type OrderRow,
} from './orderJson.js';
import type { SupportAskInput } from './validation.js';

export const REASON_LABELS: Record<string, string> = {
  PAYMENT_PENDING: 'Payment has not completed',
  RESTAURANT_NOT_ACCEPTING: 'Restaurant has not accepted the order',
  RESTAURANT_PREP_SLOW: 'Restaurant preparation is taking longer than expected',
  NO_RIDER_AVAILABLE: 'No rider has accepted the order yet',
  RIDER_OFFLINE: 'The assigned rider has gone offline',
  RIDER_ASSIGNMENT_DELAY: 'Finding a rider took longer than expected',
  RIDER_SLOW_TO_PICKUP: 'The rider is taking longer than expected to reach the restaurant',
  DELIVERY_TOOK_TOO_LONG: 'The delivery is taking longer than expected',
  BEHIND_EXPECTED_TIME: 'The order is past its expected total time',
};

const PAYMENT_GRACE_MS = 5 * 60_000;
const ACCEPT_GRACE_MS = 5 * 60_000;
const PREP_THRESHOLD_MS = 20 * 60_000;
const RIDER_ASSIGN_THRESHOLD_MS = 3 * 60_000;
const RIDER_PICKUP_THRESHOLD_MS = 10 * 60_000;
const DELIVERY_SLACK_MS = 5 * 60_000;

export interface DelayReason {
  code: string;
  label: string;
  detail: string;
}

export interface DelayClassification {
  order_id: string;
  status: string;
  is_late: boolean;
  primary_reason: string | null;
  primary_reason_label: string | null;
  reasons: DelayReason[];
  elapsed_seconds: number;
  expected_seconds: number;
  evaluated_at: string;
}

export interface OpsDelayReport {
  generated_at: string;
  analysed_orders: number;
  active_orders: number;
  delayed_orders: number;
  on_time_orders: number;
  by_reason: Record<string, number>;
  primary_reason_counts: Record<string, number>;
  orders: Array<
    DelayClassification & {
      restaurant_id: string;
      rider_id: string | null;
      created_at: string | null;
    }
  >;
}

function minutes(ms: number): number {
  return Math.round((ms / 60_000) * 10) / 10;
}

function seconds(ms: number): number {
  return Math.round(ms / 1000);
}

export function formatDuration(totalSeconds: number): string {
  const rounded = Math.max(0, Math.round(totalSeconds));
  if (rounded < 60) return `${rounded} seconds`;
  const mins = Math.floor(rounded / 60);
  const secs = rounded % 60;
  if (mins < 60) return secs === 0 ? `${mins} min` : `${mins} min ${secs} s`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  return `${hours} h ${rem} min`;
}

/**
 * Grounded delay classifier. Every reason is derived from order timestamps,
 * rider status/location and configurable thresholds. No model output is used.
 */
export function classifyDelayRow(db: Db, config: Config, row: OrderRow, now = Date.now()): DelayClassification {
  const reasons: DelayReason[] = [];
  const created = Number(row.created_at);
  const accepted = row.accepted_at === null ? null : Number(row.accepted_at);
  const ready = row.ready_at === null ? null : Number(row.ready_at);
  const assigned = row.assigned_at === null ? null : Number(row.assigned_at);
  const pickedUp = row.picked_up_at === null ? null : Number(row.picked_up_at);
  const delivered = row.delivered_at === null ? null : Number(row.delivered_at);
  const cancelled = row.cancelled_at === null ? null : Number(row.cancelled_at);

  const travelSeconds =
    haversineMeters(row.pickup_lat, row.pickup_lng, row.dropoff_lat, row.dropoff_lng) / Math.max(0.5, config.etaSpeedMps);
  const expectedTotalMs = (15 * 60 + 3 * 60 + 5 * 60) * 1000 + travelSeconds * 1000;
  const expectedSeconds = Math.round(expectedTotalMs / 1000);

  if (row.status === 'CANCELLED') {
    const end = cancelled ?? now;
    return {
      order_id: row.id,
      status: row.status,
      is_late: false,
      primary_reason: null,
      primary_reason_label: null,
      reasons: [],
      elapsed_seconds: Math.max(0, seconds(end - created)),
      expected_seconds: expectedSeconds,
      evaluated_at: iso(now)!,
    };
  }

  // 1. Payment still pending after the grace period.
  if (row.payment_status === 'pending' && now - created > PAYMENT_GRACE_MS) {
    reasons.push({
      code: 'PAYMENT_PENDING',
      label: REASON_LABELS.PAYMENT_PENDING!,
      detail: `unpaid for ${minutes(now - created)} min (grace is 5 min)`,
    });
  }

  // 2. Paid but the restaurant has not accepted.
  if (row.status === 'PLACED' && row.payment_status === 'paid' && now - created > ACCEPT_GRACE_MS) {
    reasons.push({
      code: 'RESTAURANT_NOT_ACCEPTING',
      label: REASON_LABELS.RESTAURANT_NOT_ACCEPTING!,
      detail: `paid for ${minutes(now - created)} min with no restaurant acceptance (target is 5 min)`,
    });
  }

  // 3. Restaurant preparation.
  if (accepted !== null) {
    if (ready !== null) {
      if (ready - accepted > PREP_THRESHOLD_MS) {
        reasons.push({
          code: 'RESTAURANT_PREP_SLOW',
          label: REASON_LABELS.RESTAURANT_PREP_SLOW!,
          detail: `preparation took ${minutes(ready - accepted)} min (target is 20 min)`,
        });
      }
    } else if (row.status === 'ACCEPTED' && now - accepted > PREP_THRESHOLD_MS) {
      reasons.push({
        code: 'RESTAURANT_PREP_SLOW',
        label: REASON_LABELS.RESTAURANT_PREP_SLOW!,
        detail: `in preparation for ${minutes(now - accepted)} min (target is 20 min)`,
      });
    }
  }

  // 4. Finding / assigning a rider after READY.
  if (ready !== null && assigned !== null && assigned - ready > RIDER_ASSIGN_THRESHOLD_MS) {
    reasons.push({
      code: 'RIDER_ASSIGNMENT_DELAY',
      label: REASON_LABELS.RIDER_ASSIGNMENT_DELAY!,
      detail: `rider assignment took ${minutes(assigned - ready)} min after READY (target is 3 min)`,
    });
  }
  if (row.status === 'READY' && row.rider_id === null && ready !== null && now - ready > RIDER_ASSIGN_THRESHOLD_MS) {
    reasons.push({
      code: 'NO_RIDER_AVAILABLE',
      label: REASON_LABELS.NO_RIDER_AVAILABLE!,
      detail: `READY for ${minutes(now - ready)} min with no accepted rider (target is 3 min)`,
    });
  }

  // 5. Rider offline while carrying or fetching an active order.
  if (row.rider_id && ['READY', 'PICKED_UP'].includes(row.status)) {
    const rider = getRiderRow(db, row.rider_id);
    const silentMs = rider?.last_seen_at === null || rider?.last_seen_at === undefined ? null : now - Number(rider.last_seen_at);
    const offline = !rider || rider.status !== 'online' || silentMs === null || silentMs >= config.riderOfflineMs;
    if (offline) {
      reasons.push({
        code: 'RIDER_OFFLINE',
        label: REASON_LABELS.RIDER_OFFLINE!,
        detail:
          silentMs === null
            ? 'the assigned rider has no location ping'
            : `the assigned rider was last seen ${seconds(silentMs)} s ago (offline after ${Math.round(config.riderOfflineMs / 1000)} s)`,
      });
    }
  }

  // 6. Rider slow to collect the food after accepting.
  if (assigned !== null) {
    if (pickedUp !== null) {
      if (pickedUp - assigned > RIDER_PICKUP_THRESHOLD_MS) {
        reasons.push({
          code: 'RIDER_SLOW_TO_PICKUP',
          label: REASON_LABELS.RIDER_SLOW_TO_PICKUP!,
          detail: `pickup took ${minutes(pickedUp - assigned)} min after assignment (target is 10 min)`,
        });
      }
    } else if (['READY', 'PICKED_UP'].includes(row.status) && now - assigned > RIDER_PICKUP_THRESHOLD_MS) {
      reasons.push({
        code: 'RIDER_SLOW_TO_PICKUP',
        label: REASON_LABELS.RIDER_SLOW_TO_PICKUP!,
        detail: `assigned ${minutes(now - assigned)} min ago and not picked up yet (target is 10 min)`,
      });
    }
  }

  // 7. Delivery leg.
  if (pickedUp !== null) {
    const end = delivered ?? (row.status === 'PICKED_UP' ? now : null);
    if (end !== null) {
      const allowedMs = travelSeconds * 1000 * 1.5 + DELIVERY_SLACK_MS;
      if (end - pickedUp > allowedMs) {
        reasons.push({
          code: 'DELIVERY_TOOK_TOO_LONG',
          label: REASON_LABELS.DELIVERY_TOOK_TOO_LONG!,
          detail: `delivery leg ${delivered ? 'took' : 'has taken'} ${minutes(end - pickedUp)} min (expected about ${minutes(allowedMs)} min)`,
        });
      }
    }
  }

  // 8. Total elapsed time versus the expected end-to-end time.
  const endTime = delivered ?? now;
  const elapsedMs = Math.max(0, endTime - created);
  if (elapsedMs > expectedTotalMs && reasons.length === 0) {
    reasons.push({
      code: 'BEHIND_EXPECTED_TIME',
      label: REASON_LABELS.BEHIND_EXPECTED_TIME!,
      detail: `elapsed ${minutes(elapsedMs)} min exceeds the expected ${minutes(expectedTotalMs)} min`,
    });
  }
  const isLate = reasons.length > 0 || elapsedMs > expectedTotalMs;
  const primary = reasons[0] ?? null;
  return {
    order_id: row.id,
    status: row.status,
    is_late: isLate,
    primary_reason: primary?.code ?? null,
    primary_reason_label: primary?.label ?? null,
    reasons,
    elapsed_seconds: Math.round(elapsedMs / 1000),
    expected_seconds: expectedSeconds,
    evaluated_at: iso(now)!,
  };
}

export interface ToolCallTrace {
  name: string;
  arguments: Record<string, unknown>;
  result: unknown;
}

/**
 * Support tools. The answer composer below can only use values returned by
 * these functions, so it cannot invent an order status or a rider position.
 */
export class SupportTools {
  constructor(
    private readonly db: Db,
    private readonly config: Config,
  ) {}

  get_order(orderId: string, now = Date.now()): OrderJson | null {
    const row = getOrderRow(this.db, orderId);
    if (!row) return null;
    return serializeOrder(this.db, this.config, row, now);
  }

  get_rider_location(orderId: string, now = Date.now()) {
    const row = getOrderRow(this.db, orderId);
    if (!row || !row.rider_id) return null;
    const rider = getRiderRow(this.db, row.rider_id);
    if (!rider) return null;
    const serialized = serializeRider(this.db, this.config, rider, now);
    return {
      rider_id: serialized.id,
      name: serialized.name,
      status: serialized.status,
      online: serialized.online,
      lat: serialized.lat,
      lng: serialized.lng,
      last_seen_at: serialized.last_seen_at,
      location_updated_at: serialized.location_updated_at,
      location_age_seconds: serialized.location_age_seconds,
      location_stale: serialized.location_stale,
    };
  }

  classify_delay(orderId: string, now = Date.now()): DelayClassification | null {
    const row = getOrderRow(this.db, orderId);
    if (!row) return null;
    return classifyDelayRow(this.db, this.config, row, now);
  }

  classify_all_delays(options: { orderIds?: string[]; includeDelivered?: boolean } = {}, now = Date.now()): OpsDelayReport {
    let rows: OrderRow[];
    if (options.orderIds && options.orderIds.length > 0) {
      const unique = [...new Set(options.orderIds)];
      const placeholders = unique.map(() => '?').join(',');
      rows = this.db.prepare(`SELECT * FROM orders WHERE id IN (${placeholders}) ORDER BY created_at ASC`).all(...unique) as unknown as OrderRow[];
      const found = new Set(rows.map((row) => row.id));
      const missing = unique.filter((id) => !found.has(id));
      if (missing.length > 0) {
        throw notFound('ORDER_NOT_FOUND', `Order not found: ${missing[0]}`);
      }
    } else {
      rows = this.db
        .prepare(
          `SELECT * FROM orders
           WHERE status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP') OR (? = 1 AND status = 'DELIVERED')
           ORDER BY created_at ASC LIMIT 1000`,
        )
        .all(options.includeDelivered ? 1 : 0) as unknown as OrderRow[];
    }

    const classifications = rows.map((row) => {
      const classification = classifyDelayRow(this.db, this.config, row, now);
      return {
        ...classification,
        restaurant_id: row.restaurant_id,
        rider_id: row.rider_id,
        created_at: iso(row.created_at),
      };
    });
    const byReason: Record<string, number> = {};
    const primaryCounts: Record<string, number> = {};
    let delayed = 0;
    for (const item of classifications) {
      if (item.is_late) delayed += 1;
      if (item.primary_reason) primaryCounts[item.primary_reason] = (primaryCounts[item.primary_reason] ?? 0) + 1;
      for (const reason of item.reasons) byReason[reason.code] = (byReason[reason.code] ?? 0) + 1;
    }
    return {
      generated_at: iso(now)!,
      analysed_orders: classifications.length,
      active_orders: rows.filter((row) => ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP'].includes(row.status)).length,
      delayed_orders: delayed,
      on_time_orders: classifications.length - delayed,
      by_reason: byReason,
      primary_reason_counts: primaryCounts,
      orders: classifications,
    };
  }
}

export interface SupportAnswer {
  answer: string;
  intent: 'WHERE_IS_MY_ORDER' | 'WHY_LATE' | 'OPS_DELAYS';
  order_id: string | null;
  status: string | null;
  grounded: true;
  tool_calls: ToolCallTrace[];
  data: {
    order?: OrderJson;
    rider?: ReturnType<SupportTools['get_rider_location']>;
    delay?: DelayClassification;
    report?: OpsDelayReport;
  };
}

export class SupportService {
  readonly tools: SupportTools;

  constructor(
    private readonly db: Db,
    private readonly config: Config,
  ) {
    this.tools = new SupportTools(db, config);
  }

  ask(auth: AuthContext, input: SupportAskInput, now = Date.now()): SupportAnswer {
    const question = input.question.trim();
    const lowered = question.toLowerCase();
    const asksOps = /\b(classify|classification|ops|delay reasons|all delays|summary of delays)\b/.test(lowered);
    const asksWhyLate = /\b(why|late|delayed|delay|slow|taking so long|stuck)\b/.test(lowered);

    // Admin ops question with no specific order: aggregate grounded report.
    if (asksOps && auth.role === 'admin' && !input.order_id) {
      const report = this.tools.classify_all_delays({ includeDelivered: false }, now);
      const reasonSummary = Object.entries(report.by_reason)
        .sort((a, b) => b[1] - a[1])
        .map(([code, count]) => `${REASON_LABELS[code] ?? code}: ${count}`)
        .join('; ');
      const answer =
        `Delay classification for ${report.analysed_orders} order(s): ${report.delayed_orders} delayed and ${report.on_time_orders} on time. ` +
        `Active orders: ${report.active_orders}. ` +
        (report.delayed_orders > 0 ? `Reasons: ${reasonSummary}.` : 'No delay reasons were found.');
      return {
        answer,
        intent: 'OPS_DELAYS',
        order_id: null,
        status: null,
        grounded: true,
        tool_calls: [
          {
            name: 'classify_all_delays',
            arguments: { include_delivered: false },
            result: {
              analysed_orders: report.analysed_orders,
              delayed_orders: report.delayed_orders,
              by_reason: report.by_reason,
            },
          },
        ],
        data: { report },
      };
    }

    const intent: SupportAnswer['intent'] = asksWhyLate ? 'WHY_LATE' : 'WHERE_IS_MY_ORDER';
    const orderId = input.order_id ?? this.latestOrderIdForCustomer(auth);
    if (!orderId) {
      if (auth.role === 'customer') throw notFound('NO_ORDERS', 'You do not have any orders yet.');
      throw badRequest('ORDER_ID_REQUIRED', 'order_id is required for this question. Admins can ask for a delay classification without an order id.');
    }

    const toolCalls: ToolCallTrace[] = [];
    const order = this.tools.get_order(orderId, now);
    toolCalls.push({
      name: 'get_order',
      arguments: { order_id: orderId },
      result: order
        ? {
            order_id: order.id,
            status: order.status,
            payment_status: order.payment_status,
            rider_id: order.rider_id,
            eta_seconds: order.eta_seconds,
          }
        : null,
    });
    if (!order) throw notFound('ORDER_NOT_FOUND', 'The order was not found.');
    this.assertCanAccess(auth, orderId);

    const rider = this.tools.get_rider_location(orderId, now);
    toolCalls.push({
      name: 'get_rider_location',
      arguments: { order_id: orderId },
      result: rider ? { rider_id: rider.rider_id, online: rider.online, lat: rider.lat, lng: rider.lng, age_seconds: rider.location_age_seconds } : null,
    });

    const delay = this.tools.classify_delay(orderId, now);
    if (intent === 'WHY_LATE') {
      toolCalls.push({
        name: 'classify_delay',
        arguments: { order_id: orderId },
        result: delay
          ? { is_late: delay.is_late, primary_reason: delay.primary_reason, reasons: delay.reasons.map((reason) => reason.code) }
          : null,
      });
    }

    const locationText = this.describeLocation(order, rider);
    const answer =
      intent === 'WHY_LATE'
        ? this.composeWhyLate(order, delay!, locationText)
        : this.composeWhere(order, rider, locationText);

    return {
      answer,
      intent,
      order_id: order.id,
      status: order.status,
      grounded: true,
      tool_calls: toolCalls,
      data: { order, rider, ...(delay ? { delay } : {}) },
    };
  }

  private latestOrderIdForCustomer(auth: AuthContext): string | null {
    if (auth.role !== 'customer') return null;
    const row = this.db
      .prepare(
        `SELECT id FROM orders WHERE customer_id = ?
         ORDER BY CASE WHEN status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP') THEN 0 ELSE 1 END, created_at DESC, id DESC
         LIMIT 1`,
      )
      .get(auth.actorId) as { id: string } | undefined;
    return row?.id ?? null;
  }

  private assertCanAccess(auth: AuthContext, orderId: string): void {
    if (auth.role === 'admin') return;
    const row = this.db.prepare('SELECT customer_id, restaurant_id, rider_id FROM orders WHERE id = ?').get(orderId) as
      | { customer_id: string; restaurant_id: string; rider_id: string | null }
      | undefined;
    if (!row) throw notFound('ORDER_NOT_FOUND', 'The order was not found.');
    if (auth.role === 'customer' && row.customer_id === auth.actorId) return;
    if (auth.role === 'restaurant' && row.restaurant_id === auth.actorId) return;
    if (auth.role === 'rider') {
      if (row.rider_id === auth.actorId) return;
      const offered = this.db.prepare('SELECT 1 AS x FROM offers WHERE order_id = ? AND rider_id = ? LIMIT 1').get(orderId, auth.actorId);
      if (offered) return;
    }
    throw forbidden('FORBIDDEN', 'You do not have access to this order.');
  }

  private describeLocation(order: OrderJson, rider: ReturnType<SupportTools['get_rider_location']>): string {
    if (order.status === 'DELIVERED') {
      return `It was delivered at ${order.delivered_at ?? 'an unknown time'}.`;
    }
    if (order.status === 'CANCELLED') {
      return `It was cancelled at ${order.cancelled_at ?? 'an unknown time'}${order.cancel_reason ? ` (reason: ${order.cancel_reason})` : ''}.`;
    }
    const restaurantName = order.restaurant?.name ?? 'the restaurant';
    if (order.status === 'PLACED') {
      if (order.payment_status === 'pending') {
        return `Payment is still pending, so the restaurant has not accepted it yet.`;
      }
      return `Payment is ${order.payment_status}. ${restaurantName} has not accepted the order yet.`;
    }
    if (order.status === 'ACCEPTED') {
      return `${restaurantName} accepted the order and is preparing it. No rider is assigned yet.`;
    }
    if (order.status === 'READY') {
      if (!rider || rider.lat === null || rider.lng === null) {
        return `The order is READY at ${restaurantName}. No rider has accepted it yet.`;
      }
      const distanceToPickup = Math.round(haversineMeters(rider.lat, rider.lng, order.pickup.lat, order.pickup.lng));
      const eta = order.eta_seconds === null ? 'the ETA is not available yet' : `estimated arrival is in about ${formatDuration(order.eta_seconds)} (ETA ${order.eta_at})`;
      const stale = this.staleNote(rider);
      return `The order is READY at ${restaurantName}. Rider ${rider.name} has accepted it and was ${distanceToPickup} m from the restaurant at the latest location. The ${eta}.${stale}`;
    }
    if (order.status === 'PICKED_UP') {
      if (!rider || rider.lat === null || rider.lng === null) {
        return `The order is PICKED_UP, but the rider has no location yet.`;
      }
      const distanceToCustomer = Math.round(haversineMeters(rider.lat, rider.lng, order.dropoff.lat, order.dropoff.lng));
      const eta = order.eta_seconds === null ? 'the ETA is not available yet' : `estimated arrival is in about ${formatDuration(order.eta_seconds)} (ETA ${order.eta_at})`;
      const stale = this.staleNote(rider);
      return `The order is PICKED_UP. Rider ${rider.name} was ${distanceToCustomer} m from the delivery address at the latest location (${rider.location_age_seconds ?? '?'} s ago). The ${eta}.${stale}`;
    }
    return `The order status is ${order.status}.`;
  }

  private staleNote(rider: NonNullable<ReturnType<SupportTools['get_rider_location']>>): string {
    if (rider.online && !rider.location_stale) return '';
    return ` Rider ${rider.name} is offline, so these values use the last known location (${rider.location_age_seconds ?? '?'} s old).`;
  }

  private composeWhere(order: OrderJson, _rider: ReturnType<SupportTools['get_rider_location']>, locationText: string): string {
    return `Order ${order.id} is ${order.status}. ${locationText}`;
  }

  private composeWhyLate(order: OrderJson, delay: DelayClassification, locationText: string): string {
    if (order.status === 'CANCELLED') {
      return `Order ${order.id} is CANCELLED, so it is not an active late delivery. ${locationText}`;
    }
    if (!delay.is_late) {
      return (
        `Order ${order.id} is ${order.status} and is not late yet. ` +
        `It has been ${formatDuration(delay.elapsed_seconds)} since it was placed; the expected total time is about ${formatDuration(delay.expected_seconds)}. ` +
        `${locationText}`
      );
    }
    const primary = delay.reasons[0];
    const also = delay.reasons.slice(1, 3).map((reason) => `${reason.label.toLowerCase()} (${reason.detail})`);
    return (
      `Order ${order.id} is ${order.status} and is delayed. ` +
      (primary ? `Main reason: ${primary.label.toLowerCase()} (${primary.detail}). ` : '') +
      (also.length > 0 ? `Other signals: ${also.join('; ')}. ` : '') +
      `${locationText}`
    );
  }
}
