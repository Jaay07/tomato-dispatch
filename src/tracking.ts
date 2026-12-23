import type { Request, Response } from 'express';
import type { Config } from './config.js';
import type { Db } from './db.js';
import { getOrderRow, serializeOrder } from './orderJson.js';

interface Subscriber {
  id: number;
  res: Response;
}

/**
 * Realtime gateway. Each order has a set of SSE subscribers. Every message is
 * a default "message" event (no event: line) whose JSON payload includes a
 * `type` field, so both EventSource.onmessage and raw fetch stream readers work.
 */
export class TrackingHub {
  private readonly db: Db;
  private readonly config: Config;
  private readonly subscribers = new Map<string, Set<Subscriber>>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private nextSubscriberId = 1;

  constructor(db: Db, config: Config) {
    this.db = db;
    this.config = config;
  }

  start(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => this.heartbeat(), 15000);
    this.heartbeatTimer.unref?.();
  }

  stop(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    for (const set of this.subscribers.values()) {
      for (const subscriber of set) {
        try {
          subscriber.res.end();
        } catch {
          // The connection is already gone.
        }
      }
    }
    this.subscribers.clear();
  }

  subscriberCount(orderId?: string): number {
    if (orderId) return this.subscribers.get(orderId)?.size ?? 0;
    let total = 0;
    for (const set of this.subscribers.values()) total += set.size;
    return total;
  }

  subscribe(orderId: string, req: Request, res: Response, now = Date.now()): void {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const subscriber: Subscriber = { id: this.nextSubscriberId++, res };
    let set = this.subscribers.get(orderId);
    if (!set) {
      set = new Set();
      this.subscribers.set(orderId, set);
    }
    set.add(subscriber);

    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      const current = this.subscribers.get(orderId);
      if (!current) return;
      current.delete(subscriber);
      if (current.size === 0) this.subscribers.delete(orderId);
    };
    req.on('close', cleanup);
    req.on('aborted', cleanup);
    res.on('error', cleanup);
    res.on('close', cleanup);

    const row = getOrderRow(this.db, orderId);
    if (row) {
      const order = serializeOrder(this.db, this.config, row, now);
      this.write(res, { ...order, order, order_id: order.id, type: 'snapshot', event: 'snapshot' });
    }
  }

  /** Publish the current order state. Location pings and status changes use this. */
  publishOrder(orderId: string, type = 'order_update', now = Date.now(), extra: Record<string, unknown> = {}): void {
    const set = this.subscribers.get(orderId);
    if (!set || set.size === 0) return;
    const row = getOrderRow(this.db, orderId);
    if (!row) return;
    const order = serializeOrder(this.db, this.config, row, now);
    const payload = { ...order, ...extra, order, order_id: order.id, type, event: type };
    for (const subscriber of [...set]) {
      this.write(subscriber.res, payload, orderId);
    }
  }

  /** Called after a rider location ping. Publishes to every active order they carry. */
  publishRiderLocation(riderId: string, now = Date.now()): void {
    const rows = this.db
      .prepare("SELECT id FROM orders WHERE rider_id = ? AND status IN ('READY', 'PICKED_UP')")
      .all(riderId) as Array<{ id: string }>;
    for (const row of rows) {
      if (!this.subscribers.has(row.id)) continue;
      this.publishOrder(row.id, 'rider_location', now, { rider_id: riderId });
    }
  }

  private write(res: Response, payload: unknown, orderId?: string): void {
    if (res.writableEnded || res.destroyed) {
      if (orderId) this.removeClosed(orderId);
      return;
    }
    try {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    } catch {
      if (orderId) this.removeClosed(orderId);
    }
  }

  private removeClosed(orderId: string): void {
    const set = this.subscribers.get(orderId);
    if (!set) return;
    for (const subscriber of [...set]) {
      if (subscriber.res.writableEnded || subscriber.res.destroyed) set.delete(subscriber);
    }
    if (set.size === 0) this.subscribers.delete(orderId);
  }

  private heartbeat(): void {
    for (const [orderId, set] of this.subscribers) {
      for (const subscriber of [...set]) {
        if (subscriber.res.writableEnded || subscriber.res.destroyed) {
          set.delete(subscriber);
          continue;
        }
        try {
          subscriber.res.write(`: heartbeat ${Date.now()}\n\n`);
        } catch {
          set.delete(subscriber);
        }
      }
      if (set.size === 0) this.subscribers.delete(orderId);
    }
  }
}
