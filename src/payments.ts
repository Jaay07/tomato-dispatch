import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Config } from './config.js';
import { logOrderEvent, tx, type Db } from './db.js';
import { ApiError, badRequest, conflict, notFound, unauthorized } from './errors.js';
import { getOrderRow, iso, serializeOrder, type OrderJson } from './orderJson.js';
import { webhookSchema, zodDetails } from './validation.js';

export interface VerifiedSignature {
  timestamp: number;
  signature: string;
}

/**
 * Verify `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.
 * The raw bytes matter: re-serializing JSON would change the signature.
 */
export function verifyWebhookSignature(
  rawBody: Buffer,
  header: string | undefined,
  secret: string,
  toleranceSeconds: number,
  nowMs = Date.now(),
): VerifiedSignature {
  if (!header || header.trim() === '') {
    throw unauthorized('MISSING_SIGNATURE', 'The X-Signature header is required.');
  }
  if (!secret) {
    throw new ApiError(503, 'WEBHOOK_NOT_CONFIGURED', 'The payment webhook secret is not configured.');
  }
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const equals = trimmed.indexOf('=');
    if (equals <= 0) continue;
    const key = trimmed.slice(0, equals).trim();
    const value = trimmed.slice(equals + 1).trim();
    if (key === 't') {
      if (!/^\d+$/.test(value)) throw unauthorized('INVALID_SIGNATURE', 'The webhook signature header is malformed.');
      timestamp = Number(value);
    } else if (key === 'v1') {
      signatures.push(value.toLowerCase());
    }
  }
  if (timestamp === null || signatures.length === 0) {
    throw unauthorized('INVALID_SIGNATURE', 'The webhook signature header is malformed.');
  }
  const expectedHex = createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex');
  const expected = Buffer.from(expectedHex, 'hex');
  let matched = false;
  for (const candidate of signatures) {
    if (!/^[0-9a-f]{64}$/.test(candidate)) continue;
    const provided = Buffer.from(candidate, 'hex');
    if (provided.length === expected.length && timingSafeEqual(provided, expected)) {
      matched = true;
      break;
    }
  }
  if (!matched) {
    throw unauthorized('INVALID_SIGNATURE', 'The webhook signature is invalid.');
  }
  const nowSeconds = Math.floor(nowMs / 1000);
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    throw unauthorized('WEBHOOK_TIMESTAMP_EXPIRED', 'The webhook timestamp is outside the allowed tolerance.');
  }
  return { timestamp, signature: expectedHex };
}

export interface WebhookResult {
  received: true;
  event_id: string;
  type: string;
  duplicate: boolean;
  already_paid?: boolean;
  ignored?: boolean;
  order_changed: boolean;
  order_id: string | null;
  order: OrderJson | null;
}

/**
 * Process a signed mock-provider webhook idempotently.
 * - Event id is the idempotency key (webhook_events primary key).
 * - A conflicting payload with the same event id is rejected.
 * - Only payment.succeeded with the exact order amount marks an order paid.
 */
export function processPaymentWebhook(
  db: Db,
  config: Config,
  rawBody: Buffer,
  signatureHeader: string | undefined,
  now = Date.now(),
): WebhookResult {
  verifyWebhookSignature(rawBody, signatureHeader, config.webhookSecret, config.webhookToleranceSeconds, now);

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw badRequest('INVALID_JSON', 'The webhook body is not valid JSON.');
  }
  const parsed = webhookSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'The webhook body is invalid.', zodDetails(parsed.error));
  }
  const event = parsed.data;
  const payloadHash = createHash('sha256').update(rawBody).digest('hex');

  const result = tx(db, (): WebhookResult => {
    const existingEvent = db.prepare('SELECT * FROM webhook_events WHERE event_id = ?').get(event.id) as
      | { event_id: string; payload_hash: string; order_id: string | null }
      | undefined;
    if (existingEvent) {
      if (existingEvent.payload_hash !== payloadHash) {
        throw conflict('WEBHOOK_EVENT_CONFLICT', 'This event id was already used with a different payload.');
      }
      const orderRow = existingEvent.order_id ? getOrderRow(db, existingEvent.order_id) : undefined;
      return {
        received: true,
        event_id: event.id,
        type: event.type,
        duplicate: true,
        order_changed: false,
        order_id: existingEvent.order_id,
        order: orderRow ? serializeOrder(db, config, orderRow, now) : null,
      };
    }

    const order = getOrderRow(db, event.data.order_id);
    if (!order) throw notFound('ORDER_NOT_FOUND', 'The order in the webhook was not found.');

    if (event.type !== 'payment.succeeded') {
      db.prepare('INSERT INTO webhook_events (event_id, type, payload_hash, order_id, received_at) VALUES (?, ?, ?, ?, ?)').run(
        event.id,
        event.type,
        payloadHash,
        order.id,
        now,
      );
      return {
        received: true,
        event_id: event.id,
        type: event.type,
        duplicate: false,
        ignored: true,
        order_changed: false,
        order_id: order.id,
        order: serializeOrder(db, config, order, now),
      };
    }

    const amountCents = Math.round(Number(event.data.amount) * 100);
    if (amountCents !== Number(order.total_cents)) {
      throw badRequest('PAYMENT_AMOUNT_MISMATCH', 'The paid amount does not match the order total.', {
        expected_amount: Number(order.total_cents) / 100,
        received_amount: amountCents / 100,
      });
    }
    if (event.data.currency && event.data.currency !== order.currency) {
      throw badRequest('PAYMENT_CURRENCY_MISMATCH', 'The paid currency does not match the order currency.');
    }

    // Record the event even when the order was already paid through another
    // event id, so provider retries stay idempotent and no second payment lands.
    db.prepare('INSERT INTO webhook_events (event_id, type, payload_hash, order_id, received_at) VALUES (?, ?, ?, ?, ?)').run(
      event.id,
      event.type,
      payloadHash,
      order.id,
      now,
    );

    if (order.payment_status !== 'pending') {
      return {
        received: true,
        event_id: event.id,
        type: event.type,
        duplicate: true,
        already_paid: true,
        order_changed: false,
        order_id: order.id,
        order: serializeOrder(db, config, order, now),
      };
    }

    const paymentId = `pay_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    db.prepare(
      "INSERT INTO payments (id, order_id, amount_cents, currency, status, provider_event_id, created_at, updated_at) VALUES (?, ?, ?, ?, 'succeeded', ?, ?, ?)",
    ).run(paymentId, order.id, amountCents, order.currency, event.id, now, now);
    db.prepare("UPDATE orders SET payment_status = 'paid', updated_at = ? WHERE id = ? AND payment_status = 'pending'").run(now, order.id);
    logOrderEvent(db, order.id, 'PAYMENT_SUCCEEDED', { event_id: event.id, payment_id: paymentId, amount_cents: amountCents }, now);
    const updated = getOrderRow(db, order.id)!;
    return {
      received: true,
      event_id: event.id,
      type: event.type,
      duplicate: false,
      order_changed: true,
      order_id: order.id,
      order: serializeOrder(db, config, updated, now),
    };
  });

  return result;
}

export function buildWebhookSignature(secret: string, timestampSeconds: number, rawBody: string | Buffer): string {
  const hex = createHmac('sha256', secret).update(`${timestampSeconds}.`).update(rawBody).digest('hex');
  return `t=${timestampSeconds},v1=${hex}`;
}

export { iso };
