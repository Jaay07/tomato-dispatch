import { randomUUID } from 'node:crypto';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import swaggerUi from 'swagger-ui-express';
import { z } from 'zod';
import {
  createEvalActors,
  getActorProfile,
  loginAccount,
  registerAccount,
  seedAdmin,
} from './actors.js';
import { makeAuthMiddleware, makeSseAuthMiddleware, publicUser, requireRole } from './auth.js';
import type { Config } from './config.js';
import { loadConfig } from './config.js';
import { closeDatabase, openDatabase, tx, type Db } from './db.js';
import { DispatchEngine } from './dispatch.js';
import { ApiError, badRequest, errorPayload, forbidden, notFound } from './errors.js';
import { iso, computeSurgeMultiplier, getOrderRow, getRiderRow, serializeRider, serializeOrder } from './orderJson.js';
import { SqliteLocationStore } from './locationStore.js';
import { openApiSpec } from './openapi.js';
import { OrderService } from './orders.js';
import { processPaymentWebhook } from './payments.js';
import { actorKey, RateLimiter, rateLimit } from './rateLimit.js';
import { SupportService } from './support.js';
import { TrackingHub } from './tracking.js';
import {
  acceptOfferSchema,
  classifyDelaysSchema,
  createOrderSchema,
  evalActorsSchema,
  idParamSchema,
  locationSchema,
  loginSchema,
  nearSchema,
  orderStatusSchema,
  registerSchema,
  supportAskSchema,
  surgeQuerySchema,
  webhookSchema,
  zodDetails,
} from './validation.js';

export interface AppServices {
  db: Db;
  config: Config;
  store: SqliteLocationStore;
  engine: DispatchEngine;
  tracker: TrackingHub;
  orders: OrderService;
  support: SupportService;
  limiter: RateLimiter;
}

export interface AppHandle {
  app: Express;
  services: AppServices;
  close: () => Promise<void>;
}

export interface CreateAppOptions {
  db?: Db;
  dbPath?: string;
  startBackground?: boolean;
}

function parseWith<S extends z.ZodTypeAny>(schema: S, data: unknown, message = 'Request body is invalid.'): z.infer<S> {
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    throw new ApiError(400, 'VALIDATION_ERROR', message, zodDetails(parsed.error));
  }
  return parsed.data;
}

function riderCapacitySnapshot(db: Db, riderId: string, now: number) {
  const active = db
    .prepare("SELECT COUNT(*) AS count FROM orders WHERE rider_id = ? AND status IN ('READY', 'PICKED_UP')")
    .get(riderId) as { count: number };
  const pending = db
    .prepare("SELECT COUNT(*) AS count FROM offers WHERE rider_id = ? AND status = 'PENDING' AND expires_at > ?")
    .get(riderId, now) as { count: number };
  return { active_orders: Number(active.count), pending_offers: Number(pending.count) };
}

export function createApp(config: Config = loadConfig(), options: CreateAppOptions = {}): AppHandle {
  const db = options.db ?? openDatabase(options.dbPath ?? config.dbPath);
  seedAdmin(db, config);

  const store = new SqliteLocationStore(db, config);
  const engine = new DispatchEngine(db, config, store);
  const tracker = new TrackingHub(db, config);
  const orders = new OrderService(db, config, engine, tracker);
  const support = new SupportService(db, config);
  const limiter = new RateLimiter();

  const auth = makeAuthMiddleware(db, config);
  const sseAuth = makeSseAuthMiddleware(db, config);
  const startBackground = options.startBackground !== false;
  if (startBackground) {
    engine.start();
    tracker.start();
  }

  const app = express();
  app.disable('x-powered-by');

  // CORS and request ids apply to every response, including errors and SSE.
  app.use((req, res, next) => {
    const requestId = randomUUID();
    res.locals.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Idempotency-Key, X-Signature');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  // Generous per-IP safety net. The per-actor limits below are the real limits.
  app.use(
    '/api',
    rateLimit(limiter, config, {
      name: 'global_ip',
      limit: 240000,
      windowMs: 60_000,
      skip: (req) => req.originalUrl.startsWith('/api/eval/'),
    }),
  );

  // The payment webhook needs the exact raw bytes for HMAC verification, so it
  // is mounted before express.json().
  app.post(
    '/api/payments/webhook',
    express.raw({ type: () => true, limit: '256kb' }),
    (req: Request, res: Response, next: NextFunction) => {
      try {
        const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const signature = typeof req.headers['x-signature'] === 'string' ? req.headers['x-signature'] : undefined;
        const result = processPaymentWebhook(db, config, rawBody, signature);
        if (result.order_id && result.order_changed) {
          tracker.publishOrder(result.order_id, 'payment_update');
        }
        res.status(200).json(result);
      } catch (error) {
        next(error);
      }
    },
  );

  app.use(express.json({ limit: '1mb' }));

  // ------------------------------ meta -------------------------------------
  app.get('/', (_req, res) => {
    res.json({
      service: 'tomato-dispatch',
      version: '1.0.0',
      documentation: '/docs',
      openapi: '/openapi.json',
      health: '/health',
      realtime: 'GET /api/orders/:id/track (Server-Sent Events)',
    });
  });

  app.get('/openapi.json', (_req, res) => {
    res.json(openApiSpec);
  });

  const swaggerOptions = { customSiteTitle: 'Tomato Dispatch API' };
  // Serve docs at both /docs and /docs/ (no redirect) by making asset URLs absolute.
  const docsHtml = swaggerUi.generateHTML(openApiSpec, swaggerOptions).replaceAll('="./', '="/docs/');
  app.get('/docs', (_req, res) => {
    res.type('html').send(docsHtml);
  });
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec, swaggerOptions));

  app.get('/health', (_req, res) => {
    const queued = db.prepare("SELECT COUNT(*) AS count FROM dispatch_jobs WHERE status = 'QUEUED'").get() as { count: number };
    const pendingOffers = db.prepare("SELECT COUNT(*) AS count FROM offers WHERE status = 'PENDING'").get() as { count: number };
    const onlineRiders = db
      .prepare("SELECT COUNT(*) AS count FROM riders WHERE status = 'online' AND last_seen_at >= ?")
      .get(Date.now() - config.riderOfflineMs) as { count: number };
    res.json({
      status: 'ok',
      service: 'tomato-dispatch',
      time: iso(Date.now()),
      uptime_seconds: Math.round(process.uptime()),
      eval_enabled: config.evalEnabled,
      dispatch_queue: {
        queued_jobs: Number(queued.count),
        pending_offers: Number(pendingOffers.count),
        online_riders: Number(onlineRiders.count),
      },
    });
  });

  // ------------------------------ auth -------------------------------------
  app.post(
    '/api/auth/register',
    rateLimit(limiter, config, { name: 'register_ip', limit: 30, windowMs: 5 * 60_000 }),
    (req, res) => {
      const input = parseWith(registerSchema, req.body);
      const result = registerAccount(db, config, input);
      res.status(201).json(result);
    },
  );

  app.post(
    '/api/auth/login',
    rateLimit(limiter, config, { name: 'login_ip', limit: 60, windowMs: 5 * 60_000 }),
    (req, res) => {
      const input = parseWith(loginSchema, req.body);
      const result = loginAccount(db, config, input);
      res.status(200).json(result);
    },
  );

  app.get('/api/auth/me', auth, (req, res) => {
    res.json({ user: publicUser(req.auth!), actor: getActorProfile(db, req.auth!.role, req.auth!.actorId) });
  });

  // ------------------------------ eval hook --------------------------------
  app.post('/api/eval/actors', (req, res, next) => {
    if (!config.evalEnabled) {
      return next(new ApiError(404, 'EVAL_DISABLED', 'The eval actor hook is disabled on this deployment.'));
    }
    const input = parseWith(evalActorsSchema, req.body);
    const result = createEvalActors(db, config, input);
    return res.status(200).json(result);
  });

  // ------------------------------ orders -----------------------------------
  app.post(
    '/api/orders',
    auth,
    requireRole('customer'),
    rateLimit(limiter, config, { name: 'create_order', limit: 600, windowMs: 60_000, key: actorKey }),
    (req, res) => {
      const input = parseWith(createOrderSchema, req.body);
      const rawKey = req.header('Idempotency-Key');
      const { order, replayed } = orders.create(req.auth!, input, rawKey);
      res.setHeader('Idempotency-Replayed', String(replayed));
      res.status(replayed ? 200 : 201).json(order);
    },
  );

  app.get(
    '/api/orders/:id',
    auth,
    rateLimit(limiter, config, { name: 'get_order', limit: 12000, windowMs: 60_000, key: actorKey }),
    (req, res) => {
      const { id } = parseWith(idParamSchema, req.params, 'Invalid order id.');
      res.json(orders.get(req.auth!, id));
    },
  );

  app.post(
    '/api/orders/:id/status',
    auth,
    rateLimit(limiter, config, { name: 'order_status', limit: 1200, windowMs: 60_000, key: actorKey }),
    (req, res) => {
      const { id } = parseWith(idParamSchema, req.params, 'Invalid order id.');
      const input = parseWith(orderStatusSchema, req.body);
      res.json(orders.transition(req.auth!, id, input));
    },
  );

  app.get('/api/orders/:id/track', sseAuth, (req, res, next) => {
    try {
      const { id } = parseWith(idParamSchema, req.params, 'Invalid order id.');
      const row = getOrderRow(db, id);
      if (!row) throw notFound('ORDER_NOT_FOUND', 'The order was not found.');
      orders.assertCanView(req.auth!, row);
      tracker.subscribe(id, req, res);
    } catch (error) {
      next(error);
    }
  });

  // ------------------------------ riders -----------------------------------
  app.post(
    '/api/riders/:id/location',
    auth,
    requireRole('rider', 'admin'),
    rateLimit(limiter, config, { name: 'rider_location', limit: 120, windowMs: 60_000, key: actorKey }),
    (req, res) => {
      const { id } = parseWith(idParamSchema, req.params, 'Invalid rider id.');
      if (req.auth!.role === 'rider' && req.auth!.actorId !== id) {
        throw forbidden('FORBIDDEN', 'A rider can send location pings only for themselves.');
      }
      const input = parseWith(locationSchema, req.body);
      const rider = getRiderRow(db, id);
      if (!rider) throw notFound('RIDER_NOT_FOUND', 'The rider was not found.');
      const now = Date.now();
      tx(db, () => {
        store.ping(id, Number(input.lat), Number(input.lng), now);
      });
      tracker.publishRiderLocation(id, now);
      // A fresh ping may free a queued order that was waiting for a rider.
      engine.wake();
      res.json({
        ok: true,
        rider_id: id,
        status: 'online',
        lat: Number(input.lat),
        lng: Number(input.lng),
        updated_at: iso(now),
      });
    },
  );

  app.get(
    '/api/riders/:id',
    auth,
    rateLimit(limiter, config, { name: 'get_rider', limit: 6000, windowMs: 60_000, key: actorKey }),
    (req, res) => {
      const { id } = parseWith(idParamSchema, req.params, 'Invalid rider id.');
      if (req.auth!.role !== 'admin' && !(req.auth!.role === 'rider' && req.auth!.actorId === id)) {
        throw forbidden('FORBIDDEN', 'You can view only your own rider profile.');
      }
      const riderRow = getRiderRow(db, id);
      if (!riderRow) throw notFound('RIDER_NOT_FOUND', 'The rider was not found.');
      const now = Date.now();
      const serialized = serializeRider(db, config, riderRow, now);
      const snapshot = riderCapacitySnapshot(db, id, now);
      res.json({
        ...serialized,
        ...snapshot,
        capacity_used: snapshot.active_orders + snapshot.pending_offers,
        available_capacity: Math.max(0, riderRow.capacity - snapshot.active_orders - snapshot.pending_offers),
      });
    },
  );

  app.get(
    '/api/riders/:id/offers',
    auth,
    rateLimit(limiter, config, { name: 'rider_offers', limit: 12000, windowMs: 60_000, key: actorKey }),
    (req, res) => {
      const { id } = parseWith(idParamSchema, req.params, 'Invalid rider id.');
      if (req.auth!.role !== 'admin' && !(req.auth!.role === 'rider' && req.auth!.actorId === id)) {
        throw forbidden('FORBIDDEN', 'You can view only your own offers.');
      }
      if (!getRiderRow(db, id)) throw notFound('RIDER_NOT_FOUND', 'The rider was not found.');
      res.json({ offers: engine.listOffersForRider(id, Date.now()) });
    },
  );

  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    auth,
    requireRole('rider'),
    rateLimit(limiter, config, { name: 'accept_offer', limit: 600, windowMs: 60_000, key: actorKey }),
    (req, res) => {
      const params = parseWith(
        z.object({ id: z.string().min(1).max(100), offerId: z.string().min(1).max(100) }),
        req.params,
        'Invalid rider or offer id.',
      );
      if (req.auth!.actorId !== params.id) throw forbidden('FORBIDDEN', 'A rider can accept offers only for themselves.');
      parseWith(acceptOfferSchema, req.body ?? {});
      const result = engine.acceptOffer(params.id, params.offerId);
      const now = Date.now();
      const serializedOrders = result.order_ids.map((orderId) => {
        const orderRow = getOrderRow(db, orderId)!;
        return serializeOrder(db, config, orderRow, now);
      });
      for (const orderId of result.order_ids) tracker.publishOrder(orderId, 'order_update', now);
      res.json({
        ok: true,
        offer_id: result.offer_id,
        offer_ids: result.offer_ids,
        batch: result.batch,
        order_ids: result.order_ids,
        order: serializedOrders[0] ?? null,
        orders: serializedOrders,
      });
    },
  );

  app.post(
    '/api/riders/:id/offers/:offerId/decline',
    auth,
    requireRole('rider'),
    rateLimit(limiter, config, { name: 'accept_offer', limit: 600, windowMs: 60_000, key: actorKey }),
    (req, res) => {
      const params = parseWith(
        z.object({ id: z.string().min(1).max(100), offerId: z.string().min(1).max(100) }),
        req.params,
        'Invalid rider or offer id.',
      );
      if (req.auth!.actorId !== params.id) throw forbidden('FORBIDDEN', 'A rider can decline offers only for themselves.');
      const result = engine.declineOffer(params.id, params.offerId);
      res.json({ ok: true, offer_ids: result.offer_ids, order_ids: result.order_ids });
    },
  );

  // ------------------------------ bonus ------------------------------------
  app.get('/api/surge', (req, res) => {
    const query = parseWith(surgeQuerySchema, req.query, 'Invalid query parameters.');
    res.json({
      lat: Number(query.lat),
      lng: Number(query.lng),
      surge_multiplier: computeSurgeMultiplier(db, Number(query.lat), Number(query.lng)),
      basis: 'Dispatched as READY and unassigned within 1.2 km; capped at 1.5x. Used as a 50 m tie-break in dispatch.',
    });
  });

  // ------------------------------ support ----------------------------------
  app.post(
    '/api/support/ask',
    auth,
    rateLimit(limiter, config, { name: 'support_ask', limit: 120, windowMs: 60_000, key: actorKey }),
    (req, res) => {
      const input = parseWith(supportAskSchema, req.body);
      res.json(support.ask(req.auth!, input));
    },
  );

  app.post(
    '/api/support/classify-delays',
    auth,
    requireRole('admin'),
    rateLimit(limiter, config, { name: 'ops_delays', limit: 120, windowMs: 60_000, key: actorKey }),
    (req, res) => {
      const input = parseWith(classifyDelaysSchema, req.body ?? {});
      res.json(
        support.tools.classify_all_delays({
          orderIds: input.order_ids,
          includeDelivered: Boolean(input.include_delivered),
        }),
      );
    },
  );

  app.get('/api/ops/delays', auth, requireRole('admin'), (req, res) => {
    const includeDelivered = String(req.query.include_delivered ?? '').toLowerCase() === 'true';
    const orderIds =
      typeof req.query.order_ids === 'string' && req.query.order_ids.trim() !== ''
        ? req.query.order_ids.split(',').map((value) => value.trim()).filter(Boolean)
        : undefined;
    res.json(support.tools.classify_all_delays({ orderIds, includeDelivered }));
  });

  // ------------------------------ fallbacks --------------------------------
  app.use((req, _res, next) => {
    next(notFound('ROUTE_NOT_FOUND', `No route matches ${req.method} ${req.path}.`));
  });

  app.use((error: unknown, req: Request, res: Response, _next: NextFunction) => {
    const requestId = typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined;
    if (res.headersSent) {
      try {
        res.end();
      } catch {
        // The client is already disconnected.
      }
      return;
    }

    if (error instanceof ApiError) {
      if (error.headers) {
        for (const [key, value] of Object.entries(error.headers)) res.setHeader(key, value);
      }
      res.status(error.status).json(errorPayload(error.code, error.message, error.details, requestId));
      return;
    }

    if (error instanceof z.ZodError) {
      res.status(400).json(errorPayload('VALIDATION_ERROR', 'Request data is invalid.', zodDetails(error), requestId));
      return;
    }

    const candidate = error as { type?: string; status?: number; statusCode?: number; message?: string } | null;
    if (candidate?.type === 'entity.too.large') {
      res.status(413).json(errorPayload('PAYLOAD_TOO_LARGE', 'The request body is too large.', undefined, requestId));
      return;
    }
    if (candidate instanceof SyntaxError || candidate?.type === 'entity.parse.failed') {
      res.status(400).json(errorPayload('INVALID_JSON', 'The request body is not valid JSON.', undefined, requestId));
      return;
    }
    if (candidate?.type === 'charset.unsupported' || candidate?.type === 'encoding.unsupported') {
      res.status(415).json(errorPayload('UNSUPPORTED_MEDIA_TYPE', 'The request encoding is not supported.', undefined, requestId));
      return;
    }

    console.error(
      JSON.stringify({
        level: 'error',
        component: 'http',
        request_id: requestId,
        method: req.method,
        path: req.path,
        message: candidate?.message ?? String(error),
      }),
    );
    res.status(500).json(errorPayload('INTERNAL_ERROR', 'An unexpected error occurred.', undefined, requestId));
  });

  return {
    app,
    services: { db, config, store, engine, tracker, orders, support, limiter },
    close: async () => {
      engine.stop();
      tracker.stop();
      closeDatabase(db);
    },
  };
}

export { webhookSchema, nearSchema, badRequest };
