import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp, type AppHandle, type CreateAppOptions } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import type { Db } from '../src/db.js';
import { buildWebhookSignature } from '../src/payments.js';

export type Json = any;

export function makeConfig(overrides: Partial<Config> = {}): Config {
  const base = loadConfig({ NODE_ENV: 'test' } as unknown as NodeJS.ProcessEnv);
  return {
    ...base,
    nodeEnv: 'test',
    dbPath: ':memory:',
    jwtSecret: 'test-secret-for-integration-tests-only-0123456789',
    webhookSecret: 'whsec_aiopen_r2_test',
    adminEmail: 'admin@test.tomato',
    adminPassword: 'admin-test-password',
    evalEnabled: true,
    rateLimitEnabled: false,
    workerPollMs: 5,
    workerBatchSize: 25,
    offerTimeoutMs: 5000,
    riderOfflineMs: 5000,
    dispatchRadiusM: 5000,
    etaSpeedMps: 5,
    etaPickupBufferS: 60,
    ...overrides,
  };
}

export interface TestServer {
  baseUrl: string;
  handle: AppHandle;
  config: Config;
  db: Db;
  close: () => Promise<void>;
}

export async function startServer(overrides: Partial<Config> = {}, options: CreateAppOptions = {}): Promise<TestServer> {
  const config = makeConfig(overrides);
  const handle = createApp(config, {
    dbPath: ':memory:',
    startBackground: true,
    ...options,
  });
  const server = await new Promise<Server>((resolve, reject) => {
    const listener = handle.app.listen(0, '127.0.0.1', () => resolve(listener));
    listener.on('error', reject);
  });
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    handle,
    config,
    db: handle.services.db,
    close: async () => {
      handle.services.engine.stop();
      handle.services.tracker.stop();
      (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await handle.close();
    },
  };
}

export interface HttpOptions {
  token?: string;
  body?: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
}

export async function http(baseUrl: string, method: string, path: string, options: HttpOptions = {}): Promise<{
  status: number;
  body: Json;
  text: string;
  headers: { get(name: string): string | null };
}> {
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
  const response = await fetch(`${baseUrl}${path}`, { method, headers, body });
  const text = await response.text();
  let parsed: Json = null;
  try {
    parsed = text === '' ? null : JSON.parse(text);
  } catch {
    parsed = null;
  }
  return { status: response.status, body: parsed, text, headers: response.headers };
}

export interface EvalActors {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

export async function evalActors(
  server: TestServer,
  input: { riders: number; restaurants: number; customers: number; near?: { lat: number; lng: number }; rider_capacity?: number },
): Promise<EvalActors> {
  const response = await http(server.baseUrl, 'POST', '/api/eval/actors', {
    body: {
      near: input.near ?? { lat: 37.7749, lng: -122.4194 },
      rider_capacity: input.rider_capacity ?? 1,
      ...input,
    },
  });
  if (response.status !== 200) throw new Error(`eval actors failed: ${response.status} ${response.text}`);
  return response.body as EvalActors;
}

export function signedHeader(secret: string, rawBody: string, timestampSeconds = Math.floor(Date.now() / 1000)): string {
  return buildWebhookSignature(secret, timestampSeconds, rawBody);
}

export async function sendWebhookRaw(
  server: TestServer,
  payload: { id: string; type?: string; data: { order_id: string; amount: number; currency?: string } },
  options: { secret?: string; timestampSeconds?: number; signature?: string } = {},
) {
  const raw = JSON.stringify(payload);
  const signature =
    options.signature ?? signedHeader(options.secret ?? server.config.webhookSecret, raw, options.timestampSeconds);
  return http(server.baseUrl, 'POST', '/api/payments/webhook', {
    rawBody: raw,
    headers: { 'X-Signature': signature },
  });
}

export async function payOrder(
  server: TestServer,
  orderId: string,
  amount: number,
  options: { eventId?: string } = {},
) {
  return sendWebhookRaw(server, {
    id: options.eventId ?? `evt_${randomUUID()}`,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount },
  });
}

export interface OrderSetupOptions {
  customerToken: string;
  restaurantId: string;
  restaurantToken: string;
  total?: number;
  key?: string;
  items?: unknown[];
  dropoff?: { lat: number; lng: number; address?: string };
  batchable?: boolean;
  pay?: boolean;
  accept?: boolean;
  ready?: boolean;
  server: TestServer;
}

export async function createOrderFull(options: OrderSetupOptions): Promise<Json> {
  const total = options.total ?? 20;
  const create = await http(options.server.baseUrl, 'POST', '/api/orders', {
    token: options.customerToken,
    headers: { 'Idempotency-Key': options.key ?? `idem-${randomUUID()}` },
    body: {
      restaurant_id: options.restaurantId,
      total,
      items: options.items ?? [{ name: 'Test meal', qty: 1, price: total }],
      ...(options.dropoff ? { dropoff: options.dropoff } : {}),
      ...(options.batchable !== undefined ? { batchable: options.batchable } : {}),
    },
  });
  if (create.status !== 201) throw new Error(`create order failed: ${create.status} ${create.text}`);
  let order = create.body;
  if (options.pay !== false) {
    const paid = await payOrder(options.server, order.id, total);
    if (paid.status !== 200) throw new Error(`pay failed: ${paid.status} ${paid.text}`);
    order = paid.body.order;
  }
  if (options.accept !== false) {
    const accepted = await http(options.server.baseUrl, 'POST', `/api/orders/${order.id}/status`, {
      token: options.restaurantToken,
      body: { status: 'ACCEPTED' },
    });
    if (accepted.status !== 200) throw new Error(`accept failed: ${accepted.status} ${accepted.text}`);
    order = accepted.body;
  }
  if (options.ready !== false) {
    const ready = await http(options.server.baseUrl, 'POST', `/api/orders/${order.id}/status`, {
      token: options.restaurantToken,
      body: { status: 'READY' },
    });
    if (ready.status !== 200) throw new Error(`ready failed: ${ready.status} ${ready.text}`);
    order = ready.body;
  }
  return order;
}

export async function waitFor<T>(
  fn: () => Promise<T> | T,
  predicate: (value: T) => boolean,
  label = 'condition',
  timeoutMs = 3000,
  intervalMs = 15,
): Promise<T> {
  const started = Date.now();
  let last: T | undefined;
  while (Date.now() - started < timeoutMs) {
    last = await fn();
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs} ms. Last value: ${JSON.stringify(last)?.slice(0, 800)}`);
}

export async function getOffers(server: TestServer, rider: { id: string; token: string }): Promise<Array<{ offer_id: string; order_id: string }>> {
  const response = await http(server.baseUrl, 'GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
  if (response.status !== 200) throw new Error(`offers failed: ${response.status} ${response.text}`);
  return response.body.offers;
}

export async function waitForOffer(
  server: TestServer,
  rider: { id: string; token: string },
  orderId: string,
  timeoutMs = 2500,
): Promise<{ offer_id: string; order_id: string }> {
  return waitFor(
    () => getOffers(server, rider),
    (offers) => offers.some((offer) => offer.order_id === orderId),
    `offer for ${orderId} on ${rider.id}`,
    timeoutMs,
  ).then((offers) => offers.find((offer) => offer.order_id === orderId)!);
}

export async function loginAdmin(server: TestServer): Promise<string> {
  const response = await http(server.baseUrl, 'POST', '/api/auth/login', {
    body: { email: server.config.adminEmail, password: server.config.adminPassword },
  });
  if (response.status !== 200) throw new Error(`admin login failed: ${response.status} ${response.text}`);
  return response.body.token as string;
}

export class SseClient {
  readonly messages: Json[] = [];
  private readonly controller = new AbortController();
  private reader: { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> } | null = null;
  private buffer = '';
  private waiters: Array<() => boolean> = [];
  private closed = false;
  status = 0;

  static async connect(url: string, token?: string): Promise<SseClient> {
    const client = new SseClient();
    const headers: Record<string, string> = { Accept: 'text/event-stream' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(url, { headers, signal: client.controller.signal });
    client.status = response.status;
    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => '');
      throw new Error(`SSE connect failed: ${response.status} ${text}`);
    }
    client.reader = response.body.getReader() as unknown as NonNullable<SseClient['reader']>;
    void client.readLoop();
    return client;
  }

  private async readLoop(): Promise<void> {
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await this.reader!.read();
        if (done) break;
        this.buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let separator = this.buffer.indexOf('\n\n');
        while (separator !== -1) {
          const frame = this.buffer.slice(0, separator);
          this.buffer = this.buffer.slice(separator + 2);
          this.handleFrame(frame);
          separator = this.buffer.indexOf('\n\n');
        }
      }
    } catch {
      // Abort or server close.
    } finally {
      this.closed = true;
      for (const waiter of [...this.waiters]) waiter();
    }
  }

  private handleFrame(frame: string): void {
    const dataLines: string[] = [];
    for (const line of frame.split('\n')) {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) return;
    try {
      this.messages.push(JSON.parse(dataLines.join('\n')));
    } catch {
      // Ignore a malformed frame in tests.
    }
    for (const waiter of [...this.waiters]) waiter();
  }

  async waitFor(predicate: (message: Json) => boolean, fromIndex = 0, timeoutMs = 4000, label = 'SSE message'): Promise<Json> {
    const find = () => {
      for (let index = fromIndex; index < this.messages.length; index += 1) {
        if (predicate(this.messages[index])) return { index, message: this.messages[index] };
      }
      return null;
    };
    const immediate = find();
    if (immediate) return immediate.message;
    return new Promise<Json>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for ${label}. Messages so far: ${JSON.stringify(this.messages.slice(-3)).slice(0, 1200)}`));
      }, timeoutMs);
      const waiter = () => {
        const found = find();
        if (found) {
          clearTimeout(timer);
          resolve(found.message);
          return true;
        }
        return this.closed;
      };
      this.waiters.push(waiter);
      if (this.closed) waiter();
    });
  }

  get cursor(): number {
    return this.messages.length;
  }

  async close(): Promise<void> {
    this.controller.abort();
    try {
      await this.reader?.cancel();
    } catch {
      // Already cancelled.
    }
    this.closed = true;
    for (const waiter of [...this.waiters]) waiter();
  }
}
