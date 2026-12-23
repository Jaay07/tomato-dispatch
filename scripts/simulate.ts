/**
 * Load simulator: creates N orders and M moving riders against a running API.
 * Defaults: 200 orders, 100 riders, riders ping every 5 seconds.
 *
 * Usage:
 *   node dist/scripts/simulate.js --base-url http://127.0.0.1:3000 \
 *     --webhook-secret whsec_aiopen_r2_test --orders 200 --riders 100
 */
import { randomUUID } from 'node:crypto';
import { offsetPoint } from '../src/geo.js';
import { buildWebhookSignature } from '../src/payments.js';

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  if (index !== -1 && process.argv[index + 1] !== undefined) return process.argv[index + 1]!;
  const prefix = `--${name}=`;
  const inline = process.argv.find((value) => value.startsWith(prefix));
  return inline ? inline.slice(prefix.length) : fallback;
}

function intArg(name: string, fallback: number, min: number, max: number): number {
  const value = Number(arg(name, String(fallback)));
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`--${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

const baseUrl = arg('base-url', process.env.BASE_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
const ordersTarget = intArg('orders', 200, 1, 2000);
const ridersTarget = intArg('riders', 100, 1, 500);
const concurrency = intArg('concurrency', 20, 1, 100);
const pollMs = intArg('poll-ms', 250, 50, 5000);
const timeoutSeconds = intArg('timeout-seconds', 180, 10, 900);
const paceMs = intArg('pace-ms', 0, 0, 10_000);
const webhookSecret = arg('webhook-secret', process.env.WEBHOOK_SECRET ?? '');
const latitude = Number(arg('lat', '37.7749'));
const longitude = Number(arg('lng', '-122.4194'));
const riderCapacity = intArg('rider-capacity', 2, 1, 10);

if (!webhookSecret) {
  console.error('Missing --webhook-secret (or WEBHOOK_SECRET). The simulator signs payment.succeeded events.');
  process.exit(2);
}
if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
  console.error('--lat and --lng must be numbers.');
  process.exit(2);
}

const runId = randomUUID().slice(0, 8);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface ApiResult {
  status: number;
  body: any;
  text: string;
  headers: { get(name: string): string | null };
}

async function api(
  method: string,
  path: string,
  options: { token?: string; body?: unknown; rawBody?: string; headers?: Record<string, string> } = {},
): Promise<ApiResult> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let body: string | undefined;
  if (options.rawBody !== undefined) {
    body = options.rawBody;
    if (!Object.keys(headers).some((key) => key.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json';
  } else if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers['Content-Type'] = 'application/json';
  }
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}${path}`, { method, headers, body });
      const text = await response.text();
      let parsed: any = null;
      try {
        parsed = text === '' ? null : JSON.parse(text);
      } catch {
        parsed = null;
      }
      if (response.status === 429) {
        const retryAfter = Math.min(10, Math.max(0.1, Number(response.headers.get('retry-after') ?? '1')));
        await sleep(retryAfter * 1000 + 50);
        continue;
      }
      if (response.status >= 500 && attempt < 3) {
        await sleep(150 * (attempt + 1));
        continue;
      }
      return { status: response.status, body: parsed, text, headers: response.headers };
    } catch (error) {
      lastError = error;
      if (attempt < 3) await sleep(150 * (attempt + 1));
    }
  }
  throw new Error(`${method} ${path} failed after retries: ${String(lastError ?? 'rate limited')}`);
}

async function pool<T>(items: T[], limit: number, worker: (item: T, index: number) => Promise<void>): Promise<void> {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      await worker(items[index]!, index);
    }
  });
  await Promise.all(runners);
}

interface Actor {
  id: string;
  token: string;
  capacity?: number;
}

interface Failure {
  step: string;
  detail: string;
}

const failures: Failure[] = [];
function recordFailure(step: string, result: ApiResult): void {
  if (failures.length < 30) failures.push({ step, detail: `${result.status} ${result.text.slice(0, 200)}` });
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  console.log(
    JSON.stringify({
      level: 'info',
      message: 'simulator_started',
      base_url: baseUrl,
      orders: ordersTarget,
      riders: ridersTarget,
      rider_capacity: riderCapacity,
      concurrency,
    }),
  );

  // 1. Actors.
  const health = await api('GET', '/health');
  if (health.status !== 200) throw new Error(`/health returned ${health.status}`);
  const actorResponse = await api('POST', '/api/eval/actors', {
    body: {
      riders: ridersTarget,
      restaurants: Math.min(8, Math.max(1, Math.ceil(ordersTarget / 50))),
      customers: ordersTarget,
      near: { lat: latitude, lng: longitude },
      rider_capacity: riderCapacity,
    },
  });
  if (actorResponse.status !== 200) {
    throw new Error(`POST /api/eval/actors returned ${actorResponse.status}: ${actorResponse.text}. Is EVAL_ENABLED=true on the server?`);
  }
  const riders = actorResponse.body.riders as Actor[];
  const restaurants = actorResponse.body.restaurants as Actor[];
  const customers = actorResponse.body.customers as Actor[];
  if (riders.length !== ridersTarget || customers.length !== ordersTarget || restaurants.length === 0) {
    throw new Error('Eval actor response has an unexpected shape.');
  }

  // 2. Moving riders: every rider pings every 5 seconds while the simulation runs.
  const positions = new Map<string, { north: number; east: number }>();
  for (let index = 0; index < riders.length; index += 1) {
    const angle = (index * 2.399963229728653) % (Math.PI * 2);
    const radius = 40 + ((index * 37) % 260);
    positions.set(riders[index]!.id, { north: Math.cos(angle) * radius, east: Math.sin(angle) * radius });
  }
  let ridersPinged = 0;
  let pingsFailed = 0;
  let moving = false;
  let stopped = false;

  const pingAllRiders = async (): Promise<void> => {
    await pool(riders, 20, async (rider) => {
      const position = positions.get(rider.id)!;
      position.north = Math.max(-450, Math.min(450, position.north + (Math.random() - 0.5) * 40));
      position.east = Math.max(-450, Math.min(450, position.east + (Math.random() - 0.5) * 40));
      const point = offsetPoint(latitude, longitude, position.north, position.east);
      try {
        const response = await api('POST', `/api/riders/${rider.id}/location`, {
          token: rider.token,
          body: { lat: point.lat, lng: point.lng },
        });
        if (response.status === 200) ridersPinged += 1;
        else pingsFailed += 1;
      } catch {
        pingsFailed += 1;
      }
    });
  };

  const moverTimer = setInterval(() => {
    if (moving || stopped) return;
    moving = true;
    void pingAllRiders().finally(() => {
      moving = false;
    });
  }, 5000);
  await pingAllRiders();

  // 3. Create orders, pay them, have the restaurant accept and mark them READY.
  const orders: Array<{ id: string; total: number; customerId: string }> = [];
  const orderIdsByIndex: Array<string | null> = Array.from({ length: ordersTarget }, () => null);
  let ordersCreated = 0;
  let ordersReady = 0;
  let paymentsSucceeded = 0;
  let orderSetupFailed = 0;

  const createOneOrder = async (index: number): Promise<void> => {
    const customer = customers[index]!;
    const restaurant = restaurants[index % restaurants.length]!;
    const total = Math.round((12 + (index % 25) + 0.5) * 100) / 100;
    const created = await api('POST', '/api/orders', {
      token: customer.token,
      headers: { 'Idempotency-Key': `sim-${runId}-order-${index}` },
      body: {
        restaurant_id: restaurant.id,
        total,
        items: [{ name: `Simulator meal ${index % 9}`, qty: 1, price: total }],
        notes: `sim ${runId} #${index}`,
      },
    });
    if (created.status !== 201 && created.status !== 200) {
      orderSetupFailed += 1;
      recordFailure(`create order ${index}`, created);
      return;
    }
    const order = created.body;
    orderIdsByIndex[index] = order.id;
    orders.push({ id: order.id, total: Number(order.total), customerId: customer.id });
    ordersCreated += 1;

    const eventId = `sim-${runId}-evt-${index}`;
    const raw = JSON.stringify({ id: eventId, type: 'payment.succeeded', data: { order_id: order.id, amount: Number(order.total) } });
    const timestamp = Math.floor(Date.now() / 1000);
    const paid = await api('POST', '/api/payments/webhook', {
      rawBody: raw,
      headers: { 'X-Signature': buildWebhookSignature(webhookSecret, timestamp, raw) },
    });
    if (paid.status !== 200) {
      orderSetupFailed += 1;
      recordFailure(`pay order ${index}`, paid);
      return;
    }
    paymentsSucceeded += 1;

    const accepted = await api('POST', `/api/orders/${order.id}/status`, {
      token: restaurant.token,
      body: { status: 'ACCEPTED' },
    });
    if (accepted.status !== 200) {
      orderSetupFailed += 1;
      recordFailure(`accept order ${index}`, accepted);
      return;
    }
    const ready = await api('POST', `/api/orders/${order.id}/status`, {
      token: restaurant.token,
      body: { status: 'READY' },
    });
    if (ready.status !== 200) {
      orderSetupFailed += 1;
      recordFailure(`ready order ${index}`, ready);
      return;
    }
    ordersReady += 1;
  };

  if (paceMs > 0) {
    for (let start = 0; start < ordersTarget; start += concurrency) {
      const end = Math.min(ordersTarget, start + concurrency);
      const indexes = Array.from({ length: end - start }, (_, offset) => start + offset);
      await pool(indexes, concurrency, (index) => createOneOrder(index));
      if (end < ordersTarget) await sleep(paceMs);
    }
  } else {
    await pool(
      Array.from({ length: ordersTarget }, (_, index) => index),
      concurrency,
      (index) => createOneOrder(index),
    );
  }

  // 4. Riders poll offers, accept, then pick up and deliver.
  const acceptedOrders = new Map<string, { riderId: string }>();
  const deliveredOrders = new Set<string>();
  const inFlightOffers = new Set<string>();
  const progressTimers: Array<ReturnType<typeof setTimeout>> = [];
  const progress = { pickupSucceeded: 0, delivered: 0, failed: 0 };
  let duplicateAssignments = 0;
  let acceptSuccesses = 0;
  let acceptConflicts = 0;
  let polling = false;

  const finishOrderProgress = async (rider: Actor, orderId: string): Promise<void> => {
    const pickedUp = await api('POST', `/api/orders/${orderId}/status`, {
      token: rider.token,
      body: { status: 'PICKED_UP' },
    });
    if (pickedUp.status !== 200) {
      progress.failed += 1;
      recordFailure(`pickup ${orderId}`, pickedUp);
      return;
    }
    progress.pickupSucceeded += 1;
    await sleep(120 + Math.floor(Math.random() * 180));
    const delivered = await api('POST', `/api/orders/${orderId}/status`, {
      token: rider.token,
      body: { status: 'DELIVERED' },
    });
    if (delivered.status !== 200) {
      progress.failed += 1;
      recordFailure(`deliver ${orderId}`, delivered);
      return;
    }
    progress.delivered += 1;
    deliveredOrders.add(orderId);
  };

  const handleOffer = async (rider: Actor, offer: { offer_id: string; order_id: string }): Promise<void> => {
    if (acceptedOrders.has(offer.order_id) || inFlightOffers.has(offer.offer_id)) return;
    inFlightOffers.add(offer.offer_id);
    try {
      const response = await api('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token });
      if (response.status === 200) {
        acceptSuccesses += 1;
        const orderIds: string[] = Array.isArray(response.body.order_ids) ? response.body.order_ids : [offer.order_id];
        for (const orderId of orderIds) {
          if (acceptedOrders.has(orderId)) {
            duplicateAssignments += 1;
            continue;
          }
          acceptedOrders.set(orderId, { riderId: rider.id });
          const timer = setTimeout(() => {
            void finishOrderProgress(rider, orderId);
          }, 80 + Math.floor(Math.random() * 120));
          progressTimers.push(timer);
        }
      } else if (response.status === 409) {
        acceptConflicts += 1;
      } else {
        progress.failed += 1;
        recordFailure(`accept ${offer.offer_id}`, response);
      }
    } finally {
      inFlightOffers.delete(offer.offer_id);
    }
  };

  const pollOffers = async (): Promise<void> => {
    await pool(riders, 25, async (rider) => {
      const response = await api('GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
      if (response.status !== 200) return;
      const offers = (response.body.offers ?? []) as Array<{ offer_id: string; order_id: string }>;
      for (const offer of offers) {
        await handleOffer(rider, offer);
      }
    });
  };

  const pollTimer = setInterval(() => {
    if (polling || stopped) return;
    polling = true;
    void pollOffers()
      .catch((error) => {
        if (failures.length < 30) failures.push({ step: 'poll offers', detail: String(error) });
      })
      .finally(() => {
        polling = false;
      });
  }, pollMs);

  const deadline = startedAt + timeoutSeconds * 1000;
  while (Date.now() < deadline) {
    if (acceptedOrders.size >= ordersTarget && deliveredOrders.size >= ordersTarget) break;
    await sleep(150);
  }

  clearInterval(pollTimer);
  clearInterval(moverTimer);
  stopped = true;
  // Let in-flight progress finish briefly.
  await sleep(250);

  // 5. Final verification from real order reads.
  const finalStates: Array<{ index: number; orderId: string; status: string; riderId: string }> = [];
  let finalReadsFailed = 0;
  const indexesToCheck = Array.from({ length: ordersTarget }, (_, index) => index);
  await pool(indexesToCheck, concurrency, async (index) => {
    const orderId = orderIdsByIndex[index];
    if (!orderId) {
      finalReadsFailed += 1;
      return;
    }
    const customer = customers[index]!;
    const response = await api('GET', `/api/orders/${orderId}`, { token: customer.token });
    if (response.status !== 200) {
      finalReadsFailed += 1;
      recordFailure(`final read ${orderId}`, response);
      return;
    }
    finalStates.push({
      index,
      orderId,
      status: String(response.body.status),
      riderId: String(response.body.rider_id ?? ''),
    });
  });

  const deliveredCount = finalStates.filter((state) => state.status === 'DELIVERED').length;
  const assignedCount = finalStates.filter((state) => state.riderId !== '').length;
  const durationSeconds = Math.round(((Date.now() - startedAt) / 1000) * 10) / 10;
  const ok =
    deliveredCount === ordersTarget &&
    assignedCount === ordersTarget &&
    duplicateAssignments === 0 &&
    orderSetupFailed === 0 &&
    finalReadsFailed === 0 &&
    progress.failed === 0;

  const summary = {
    ok,
    base_url: baseUrl,
    duration_seconds: durationSeconds,
    orders_target: ordersTarget,
    orders_created: ordersCreated,
    orders_ready: ordersReady,
    payments_succeeded: paymentsSucceeded,
    orders_accepted: acceptedOrders.size,
    orders_picked_up: progress.pickupSucceeded,
    orders_delivered: deliveredCount,
    orders_assigned: assignedCount,
    duplicate_assignments: duplicateAssignments,
    accept_successes: acceptSuccesses,
    accept_conflicts: acceptConflicts,
    riders: ridersTarget,
    riders_pinged: ridersPinged,
    pings_failed: pingsFailed,
    order_setup_failed: orderSetupFailed,
    progress_failed: progress.failed,
    final_reads_failed: finalReadsFailed,
    failures: failures.slice(0, 10),
  };
  console.log(JSON.stringify(summary, null, 2));
  if (!ok) process.exitCode = 1;
}

main().catch((error) => {
  console.error(JSON.stringify({ ok: false, error: String(error) }));
  process.exitCode = 1;
});
