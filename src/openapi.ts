const errorRef = { $ref: '#/components/schemas/Error' };

const standardErrors = {
  '400': { description: 'Validation error or bad request', content: { 'application/json': { schema: errorRef } } },
  '401': { description: 'Missing, invalid or expired JWT, or invalid webhook signature', content: { 'application/json': { schema: errorRef } } },
  '403': { description: 'The authenticated actor is not allowed to do this', content: { 'application/json': { schema: errorRef } } },
  '404': { description: 'Resource not found', content: { 'application/json': { schema: errorRef } } },
  '409': { description: 'Conflict: illegal transition, idempotency conflict, expired offer or capacity exceeded', content: { 'application/json': { schema: errorRef } } },
  '429': { description: 'Rate limit exceeded', content: { 'application/json': { schema: errorRef } } },
  '500': { description: 'Unexpected server error', content: { 'application/json': { schema: errorRef } } },
};

const orderResponse = {
  description: 'Order JSON. The order is returned at the top level.',
  content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } },
};

const exampleOrder = {
  id: 'ord_8f2c1d9e4b7a6c5d3e2f',
  status: 'READY',
  payment_status: 'paid',
  total: 24.5,
  total_cents: 2450,
  currency: 'USD',
  customer_id: 'cust_1a2b3c4d5e6f7a8b',
  restaurant_id: 'rest_9f8e7d6c5b4a3f2e',
  restaurant: { id: 'rest_9f8e7d6c5b4a3f2e', name: 'Tomato Kitchen', lat: 37.7751, lng: -122.4192, address: '101 Market Street' },
  items: [{ name: 'Margherita pizza', qty: 1, price: 18.5 }, { name: 'Lemonade', qty: 1, price: 6 }],
  pickup: { lat: 37.7751, lng: -122.4192 },
  dropoff: { lat: 37.7762, lng: -122.418, address: '55 Mission Street' },
  rider_id: 'rider_42ab13cd9e8f7a61',
  rider: {
    id: 'rider_42ab13cd9e8f7a61',
    name: 'Maya',
    capacity: 2,
    status: 'online',
    online: true,
    lat: 37.7755,
    lng: -122.419,
    last_seen_at: '2026-12-23T10:15:00.000Z',
    location_updated_at: '2026-12-23T10:15:00.000Z',
    location_age_seconds: 1,
    location_stale: false,
  },
  accepted_offer_id: 'off_1f2e3d4c5b6a7988',
  batchable: false,
  batch_group_id: null,
  batch_order_ids: [],
  surge_multiplier: 1,
  eta_seconds: 420,
  eta_at: '2026-12-23T10:22:01.000Z',
  cancel_reason: null,
  created_at: '2026-12-23T10:05:00.000Z',
  updated_at: '2026-12-23T10:14:20.000Z',
  accepted_at: '2026-12-23T10:06:00.000Z',
  ready_at: '2026-12-23T10:14:00.000Z',
  assigned_at: '2026-12-23T10:14:20.000Z',
  picked_up_at: null,
  delivered_at: null,
  cancelled_at: null,
};

export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Dispatch API',
    version: '1.0.0',
    description: [
      'Backend for an on-demand food delivery marketplace: orders, payments, async dispatch, rider location ingestion, live SSE tracking and grounded AI support.',
      '',
      '## Architecture',
      '- **HTTP API** validates input and writes state. It never runs dispatch inside a request.',
      '- **Dispatch worker** polls the durable `dispatch_jobs` queue in SQLite (WAL). On `READY` it offers the order to the nearest eligible rider within `DISPATCH_RADIUS_M`.',
      '- **Location store** keeps one row per rider in `rider_locations`, updated in place, with a lat/lng bounding-box index and a geohash. Riders silent for 60 s are marked offline.',
      '- **Realtime gateway** is Server-Sent Events at `GET /api/orders/{id}/track`. Each message is a default SSE event whose JSON has a `type` field.',
      '- **Payments** are verified from the raw request bytes with HMAC-SHA256 and processed idempotently by event id.',
      '- **Support** uses registered tools (`get_order`, `get_rider_location`, `classify_delay`, `classify_all_delays`) and composes answers only from their results.',
      '',
      '## Auth',
      'Send `Authorization: Bearer <JWT>` on every protected route. Roles are `customer`, `restaurant`, `rider` and `admin`. Use `POST /api/auth/register` or `POST /api/auth/login`; the eval hook returns ready tokens.',
      '',
      '## State machine',
      '`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`. Cancellation: a customer may cancel in `PLACED` or `ACCEPTED`; an admin may also cancel in `READY`. No cancellation after pickup. `ACCEPTED` requires `payment_status = paid`. A rider can move to `PICKED_UP` only after accepting an offer.',
      '',
      '## Idempotency',
      '`POST /api/orders` requires `Idempotency-Key`. Repeating the key with the same body for the same customer returns the same order (200, header `Idempotency-Replayed: true`). Reusing it with a different body is 409 `IDEMPOTENCY_CONFLICT`.',
      '',
      '## Dispatch guarantees',
      'Offers reserve capacity. Capacity used = active assigned orders (`READY` or `PICKED_UP`) + live `PENDING` offers. A partial unique index allows only one `PENDING` offer per order. Accept uses conditional updates in one SQLite IMMEDIATE transaction, so two riders can never win one order and one rider can never exceed `capacity`. Offers expire after 30 s; a late accept returns 409 `OFFER_EXPIRED` and the next rider is tried.',
      '',
      '## Payment webhook',
      '`X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Forged signatures and timestamps outside ±300 s are rejected with 401. The same event id with the same payload is idempotent (200, `duplicate: true`); the same event id with a different payload is 409 `WEBHOOK_EVENT_CONFLICT`.',
      '',
      '## Eval actors',
      '`POST /api/eval/actors` is available when `EVAL_ENABLED=true`. Riders start online near `near`, with the requested `rider_capacity`. Each rider must keep sending pings every 5 s to stay online after 60 s.',
      '',
      '## Errors',
      'Every error uses `{"error":{"code","message","details"?,"request_id"?}}`.',
    ].join('\n'),
  },
  servers: [{ url: '/', description: 'Current deployment' }],
  tags: [
    { name: 'Meta', description: 'Health and docs' },
    { name: 'Auth', description: 'Accounts and JWTs' },
    { name: 'Eval', description: 'Test actor hook' },
    { name: 'Orders', description: 'Create, read, transition and track orders' },
    { name: 'Riders', description: 'Location pings and dispatch offers' },
    { name: 'Payments', description: 'Signed mock-provider webhook' },
    { name: 'Support', description: 'Grounded support answers and delay classification' },
    { name: 'Ops', description: 'Operations endpoints' },
    { name: 'Bonus', description: 'Surge quote' },
  ],
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      queryToken: { type: 'apiKey', in: 'query', name: 'token', description: 'JWT for EventSource clients that cannot set headers.' },
    },
    schemas: {
      Error: {
        type: 'object',
        required: ['error'],
        properties: {
          error: {
            type: 'object',
            required: ['code', 'message'],
            properties: {
              code: { type: 'string', example: 'VALIDATION_ERROR' },
              message: { type: 'string', example: 'Request body is invalid.' },
              details: {},
              request_id: { type: 'string' },
            },
          },
        },
      },
      Role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
      OrderStatus: { type: 'string', enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
      PaymentStatus: { type: 'string', enum: ['pending', 'paid', 'refund_pending', 'refunded'] },
      Rider: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          capacity: { type: 'integer', minimum: 1, maximum: 10 },
          status: { type: 'string', enum: ['online', 'offline'] },
          online: { type: 'boolean' },
          lat: { type: 'number', nullable: true },
          lng: { type: 'number', nullable: true },
          last_seen_at: { type: 'string', format: 'date-time', nullable: true },
          location_updated_at: { type: 'string', format: 'date-time', nullable: true },
          location_age_seconds: { type: 'integer', nullable: true },
          location_stale: { type: 'boolean' },
        },
      },
      Item: {
        type: 'object',
        properties: { name: { type: 'string' }, qty: { type: 'number' }, price: { type: 'number' } },
      },
      Order: {
        type: 'object',
        required: ['id', 'status', 'total', 'total_cents', 'payment_status'],
        properties: {
          id: { type: 'string', example: 'ord_8f2c1d9e4b7a6c5d3e2f' },
          status: { $ref: '#/components/schemas/OrderStatus' },
          payment_status: { $ref: '#/components/schemas/PaymentStatus' },
          total: { type: 'number', description: 'Order total in major currency units.', example: 24.5 },
          total_cents: { type: 'integer', example: 2450 },
          currency: { type: 'string', example: 'USD' },
          customer_id: { type: 'string' },
          restaurant_id: { type: 'string' },
          restaurant: {
            type: 'object',
            nullable: true,
            properties: { id: { type: 'string' }, name: { type: 'string' }, lat: { type: 'number' }, lng: { type: 'number' }, address: { type: 'string', nullable: true } },
          },
          items: { type: 'array', items: { $ref: '#/components/schemas/Item' } },
          pickup: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' } } },
          dropoff: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' }, address: { type: 'string', nullable: true } } },
          notes: { type: 'string', nullable: true },
          rider_id: { type: 'string', nullable: true },
          rider: { allOf: [{ $ref: '#/components/schemas/Rider' }], nullable: true },
          accepted_offer_id: { type: 'string', nullable: true },
          batchable: { type: 'boolean' },
          batch_group_id: { type: 'string', nullable: true },
          batch_order_ids: { type: 'array', items: { type: 'string' } },
          surge_multiplier: { type: 'number', example: 1 },
          eta_seconds: { type: 'integer', nullable: true, description: 'Live ETA in seconds; null until a rider has a location.' },
          eta_at: { type: 'string', format: 'date-time', nullable: true },
          cancel_reason: { type: 'string', nullable: true },
          created_at: { type: 'string', format: 'date-time' },
          updated_at: { type: 'string', format: 'date-time' },
          accepted_at: { type: 'string', format: 'date-time', nullable: true },
          ready_at: { type: 'string', format: 'date-time', nullable: true },
          assigned_at: { type: 'string', format: 'date-time', nullable: true },
          picked_up_at: { type: 'string', format: 'date-time', nullable: true },
          delivered_at: { type: 'string', format: 'date-time', nullable: true },
          cancelled_at: { type: 'string', format: 'date-time', nullable: true },
        },
        example: exampleOrder,
      },
      Offer: {
        type: 'object',
        required: ['offer_id', 'order_id'],
        properties: { offer_id: { type: 'string', example: 'off_1f2e3d4c5b6a7988' }, order_id: { type: 'string', example: 'ord_8f2c1d9e4b7a6c5d3e2f' } },
      },
      EvalActorsRequest: {
        type: 'object',
        required: ['riders', 'restaurants', 'customers', 'near'],
        properties: {
          riders: { type: 'integer', minimum: 0, maximum: 500, example: 100 },
          restaurants: { type: 'integer', minimum: 0, maximum: 100, example: 5 },
          customers: { type: 'integer', minimum: 0, maximum: 2000, example: 200 },
          near: { type: 'object', required: ['lat', 'lng'], properties: { lat: { type: 'number', example: 37.7749 }, lng: { type: 'number', example: -122.4194 } } },
          rider_capacity: { type: 'integer', minimum: 1, maximum: 10, default: 2 },
        },
      },
      EvalActorsResponse: {
        type: 'object',
        required: ['riders', 'restaurants', 'customers'],
        properties: {
          riders: { type: 'array', items: { type: 'object', required: ['id', 'token', 'capacity'], properties: { id: { type: 'string' }, token: { type: 'string' }, capacity: { type: 'integer' } } } },
          restaurants: { type: 'array', items: { type: 'object', required: ['id', 'token'], properties: { id: { type: 'string' }, token: { type: 'string' } } } },
          customers: { type: 'array', items: { type: 'object', required: ['id', 'token'], properties: { id: { type: 'string' }, token: { type: 'string' } } } },
        },
      },
      RegisterRequest: {
        type: 'object',
        required: ['email', 'password'],
        properties: {
          email: { type: 'string', format: 'email' },
          password: { type: 'string', minLength: 8, maxLength: 128 },
          role: { type: 'string', enum: ['customer', 'restaurant', 'rider'], default: 'customer' },
          name: { type: 'string' },
          restaurant_name: { type: 'string' },
          address: { type: 'string' },
          lat: { type: 'number' },
          lng: { type: 'number' },
          capacity: { type: 'integer', minimum: 1, maximum: 10, default: 2 },
        },
      },
      LoginRequest: { type: 'object', required: ['email', 'password'], properties: { email: { type: 'string', format: 'email' }, password: { type: 'string' } } },
      AuthResponse: {
        type: 'object',
        required: ['token', 'token_type', 'expires_in', 'user'],
        properties: {
          token: { type: 'string' },
          token_type: { type: 'string', example: 'Bearer' },
          expires_in: { type: 'integer', example: 86400 },
          user: {
            type: 'object',
            properties: { id: { type: 'string' }, role: { $ref: '#/components/schemas/Role' }, actor_id: { type: 'string' }, email: { type: 'string' }, name: { type: 'string', nullable: true } },
          },
          actor: { type: 'object', additionalProperties: true },
        },
      },
      OrderCreateRequest: {
        type: 'object',
        description: '`restaurant_id` is required. `total` is optional: when omitted it is derived from priced items, or defaults to 20.00. `dropoff` defaults to the customer profile location.',
        required: ['restaurant_id'],
        properties: {
          restaurant_id: { type: 'string' },
          items: {
            type: 'array',
            items: {
              oneOf: [
                { type: 'string' },
                { type: 'object', properties: { name: { type: 'string' }, qty: { type: 'number' }, quantity: { type: 'number' }, price: { type: 'number' }, unit_price: { type: 'number' } } },
              ],
            },
            example: [{ name: 'Margherita pizza', qty: 1, price: 18.5 }, { name: 'Lemonade', qty: 1, price: 6 }],
          },
          total: { type: 'number', minimum: 0, example: 24.5 },
          total_cents: { type: 'integer', minimum: 0, example: 2450 },
          currency: { type: 'string', example: 'USD' },
          dropoff: { type: 'object', required: ['lat', 'lng'], properties: { lat: { type: 'number' }, lng: { type: 'number' }, address: { type: 'string' } } },
          dropoff_lat: { type: 'number' },
          dropoff_lng: { type: 'number' },
          dropoff_address: { type: 'string' },
          notes: { type: 'string' },
          batchable: { type: 'boolean', description: 'Opt in to batching two READY orders from the same restaurant on one rider route.' },
        },
      },
      StatusUpdateRequest: {
        type: 'object',
        description: 'Send the next target status. `action` and `to` are accepted as aliases for `status`.',
        properties: {
          status: { $ref: '#/components/schemas/OrderStatus' },
          action: { $ref: '#/components/schemas/OrderStatus' },
          reason: { type: 'string' },
        },
        example: { status: 'READY' },
      },
      AcceptOfferResponse: {
        type: 'object',
        required: ['ok', 'offer_id', 'order_id', 'order'],
        properties: {
          ok: { type: 'boolean', example: true },
          offer_id: { type: 'string' },
          offer_ids: { type: 'array', items: { type: 'string' } },
          batch: { type: 'boolean' },
          order_ids: { type: 'array', items: { type: 'string' } },
          order: { $ref: '#/components/schemas/Order' },
          orders: { type: 'array', items: { $ref: '#/components/schemas/Order' } },
        },
      },
      LocationPing: { type: 'object', required: ['lat', 'lng'], properties: { lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 }, accuracy_m: { type: 'number' } } },
      LocationPingResponse: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, rider_id: { type: 'string' }, status: { type: 'string' }, lat: { type: 'number' }, lng: { type: 'number' }, updated_at: { type: 'string', format: 'date-time' } },
      },
      RiderState: {
        allOf: [
          { $ref: '#/components/schemas/Rider' },
          {
            type: 'object',
            properties: {
              active_orders: { type: 'integer' },
              pending_offers: { type: 'integer' },
              capacity_used: { type: 'integer' },
              available_capacity: { type: 'integer' },
            },
          },
        ],
      },
      WebhookPayload: {
        type: 'object',
        required: ['id', 'type', 'data'],
        properties: {
          id: { type: 'string', example: 'evt_01J9Z3K7M2' },
          type: { type: 'string', enum: ['payment.succeeded'], example: 'payment.succeeded' },
          data: { type: 'object', required: ['order_id', 'amount'], properties: { order_id: { type: 'string' }, amount: { type: 'number', example: 24.5 }, currency: { type: 'string' } } },
        },
      },
      WebhookResult: {
        type: 'object',
        properties: {
          received: { type: 'boolean' },
          event_id: { type: 'string' },
          type: { type: 'string' },
          duplicate: { type: 'boolean' },
          already_paid: { type: 'boolean' },
          order_changed: { type: 'boolean' },
          order_id: { type: 'string', nullable: true },
          order: { $ref: '#/components/schemas/Order' },
        },
      },
      SupportAskRequest: {
        type: 'object',
        required: ['question'],
        properties: {
          question: { type: 'string', example: 'Where is my order?' },
          order_id: { type: 'string', description: 'Optional. Customers default to their latest active order, then latest order.' },
        },
      },
      ToolCall: {
        type: 'object',
        properties: { name: { type: 'string', enum: ['get_order', 'get_rider_location', 'classify_delay', 'classify_all_delays'] }, arguments: { type: 'object' }, result: {} },
      },
      DelayReason: { type: 'object', properties: { code: { type: 'string' }, label: { type: 'string' }, detail: { type: 'string' } } },
      DelayClassification: {
        type: 'object',
        properties: {
          order_id: { type: 'string' },
          status: { type: 'string' },
          is_late: { type: 'boolean' },
          primary_reason: { type: 'string', nullable: true },
          primary_reason_label: { type: 'string', nullable: true },
          reasons: { type: 'array', items: { $ref: '#/components/schemas/DelayReason' } },
          elapsed_seconds: { type: 'integer' },
          expected_seconds: { type: 'integer' },
          evaluated_at: { type: 'string', format: 'date-time' },
        },
      },
      OpsDelayReport: {
        type: 'object',
        properties: {
          generated_at: { type: 'string', format: 'date-time' },
          analysed_orders: { type: 'integer' },
          active_orders: { type: 'integer' },
          delayed_orders: { type: 'integer' },
          on_time_orders: { type: 'integer' },
          by_reason: { type: 'object', additionalProperties: { type: 'integer' } },
          primary_reason_counts: { type: 'object', additionalProperties: { type: 'integer' } },
          orders: { type: 'array', items: { allOf: [{ $ref: '#/components/schemas/DelayClassification' }, { type: 'object', properties: { restaurant_id: { type: 'string' }, rider_id: { type: 'string', nullable: true }, created_at: { type: 'string', nullable: true } } }] } },
        },
      },
      SupportAnswer: {
        type: 'object',
        required: ['answer', 'intent', 'grounded', 'tool_calls'],
        properties: {
          answer: { type: 'string', example: 'Order ord_8f2c... is READY. Rider Maya has accepted it and was 240 m from the restaurant at the latest location. The estimated arrival is in about 7 min (ETA 2026-12-23T10:22:01.000Z).' },
          intent: { type: 'string', enum: ['WHERE_IS_MY_ORDER', 'WHY_LATE', 'OPS_DELAYS'] },
          order_id: { type: 'string', nullable: true },
          status: { type: 'string', nullable: true },
          grounded: { type: 'boolean', example: true },
          tool_calls: { type: 'array', items: { $ref: '#/components/schemas/ToolCall' } },
          data: { type: 'object', additionalProperties: true },
        },
      },
    },
  },
  security: [{ bearerAuth: [] }],
  paths: {
    '/health': {
      get: {
        tags: ['Meta'],
        summary: 'Health and queue snapshot',
        security: [],
        responses: { '200': { description: 'Service is up', content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } } },
      },
    },
    '/api/auth/register': {
      post: {
        tags: ['Auth'],
        summary: 'Register a customer, restaurant or rider',
        security: [],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/RegisterRequest' } } } },
        responses: {
          '201': { description: 'Account and JWT created', content: { 'application/json': { schema: { $ref: '#/components/schemas/AuthResponse' } } } },
          ...standardErrors,
        },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Log in with email and password',
        security: [],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/LoginRequest' } } } },
        responses: {
          '200': { description: 'JWT issued', content: { 'application/json': { schema: { $ref: '#/components/schemas/AuthResponse' } } } },
          ...standardErrors,
        },
      },
    },
    '/api/auth/me': {
      get: {
        tags: ['Auth'],
        summary: 'Current user and actor profile',
        responses: { '200': { description: 'Current identity', content: { 'application/json': { schema: { type: 'object' } } } }, ...standardErrors },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Eval'],
        summary: 'Create ready-to-use test actors (enabled by EVAL_ENABLED)',
        description: 'Returns exactly `{riders:[{id,token,capacity}], restaurants:[{id,token}], customers:[{id,token}]}`. Riders start online around `near`.',
        security: [],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/EvalActorsRequest' } } } },
        responses: {
          ...standardErrors,
          '200': { description: 'Actors created', content: { 'application/json': { schema: { $ref: '#/components/schemas/EvalActorsResponse' } } } },
          '404': { description: 'Eval hook is disabled', content: { 'application/json': { schema: errorRef } } },
        },
      },
    },
    '/api/orders': {
      post: {
        tags: ['Orders'],
        summary: 'Create an order (customer)',
        description: 'Requires `Idempotency-Key`. Initial status is `PLACED` and `payment_status` is `pending`. Returns 201 on create, or 200 with the original order for an idempotent replay.',
        parameters: [
          { name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', maxLength: 255 }, example: 'order-create-0001' },
        ],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/OrderCreateRequest' } } } },
        responses: {
          '201': orderResponse,
          '200': { description: 'Idempotent replay: the same order is returned', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } },
          ...standardErrors,
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        summary: 'Get an order',
        description: 'Visible to the owning customer, owning restaurant, assigned or offered rider, and admins.',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': orderResponse, ...standardErrors },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        summary: 'Advance or cancel an order',
        description: 'Restaurant: ACCEPTED, READY. Rider (assigned): PICKED_UP, DELIVERED. Customer: CANCELLED in PLACED or ACCEPTED. Admin: any legal transition. Illegal transitions return 409 `ILLEGAL_TRANSITION`. ACCEPTED before payment returns 402 `PAYMENT_REQUIRED`. READY queues dispatch; dispatch runs in the worker, not in this request.',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/StatusUpdateRequest' } } } },
        responses: {
          '200': orderResponse,
          '402': { description: 'Payment has not succeeded yet', content: { 'application/json': { schema: errorRef } } },
          ...standardErrors,
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Orders'],
        summary: 'Live order tracking (Server-Sent Events)',
        description: 'Opens a `text/event-stream`. The first message has `type: "snapshot"`. Later messages have `type: "order_update"` on status/payment/assignment changes or `type: "rider_location"` when the assigned rider pings (every 5 s). Every payload is an Order object at top level, with an additional nested `order` object, `order_id`, `type` and `event`; `eta_seconds` and `eta_at` update with each rider location. A heartbeat comment is sent every 15 s. EventSource clients can pass `?token=<JWT>` instead of an Authorization header.',
        security: [{ bearerAuth: [] }, { queryToken: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'token', in: 'query', required: false, schema: { type: 'string' }, description: 'JWT alternative for EventSource.' },
        ],
        responses: {
          '200': {
            description: 'SSE stream',
            content: {
              'text/event-stream': {
                schema: { type: 'string' },
                example: 'data: {"type":"snapshot","order_id":"ord_8f2c...","status":"READY","eta_seconds":420,...}\n\ndata: {"type":"rider_location","order_id":"ord_8f2c...","status":"READY","rider":{"lat":37.7755,"lng":-122.419},"eta_seconds":390,...}\n\n',
              },
            },
          },
          ...standardErrors,
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'],
        summary: 'Ingest a rider location ping',
        description: 'Rider self (or admin). Upserts the latest position in the geospatial store and marks the rider online. Pings for assigned active orders are pushed to tracking subscribers with a fresh ETA. Limit: 120 pings/min per rider.',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/LocationPing' } } } },
        responses: {
          '200': { description: 'Location stored', content: { 'application/json': { schema: { $ref: '#/components/schemas/LocationPingResponse' } } } },
          ...standardErrors,
        },
      },
    },
    '/api/riders/{id}': {
      get: {
        tags: ['Riders'],
        summary: 'Rider state, location, capacity usage and online flag',
        description: 'Rider self or admin. Useful to verify the 60 s offline rule without waiting for a worker sweep: status is computed as offline when the last ping is older than `RIDER_OFFLINE_MS`.',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'Rider state', content: { 'application/json': { schema: { $ref: '#/components/schemas/RiderState' } } } },
          ...standardErrors,
        },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Riders'],
        summary: 'List live offers for a rider',
        description: 'Rider self or admin. Only unexpired PENDING offers are returned, with exactly `offer_id` and `order_id`.',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'Pending offers',
            content: {
              'application/json': {
                schema: { type: 'object', required: ['offers'], properties: { offers: { type: 'array', items: { $ref: '#/components/schemas/Offer' } } } },
                example: { offers: [{ offer_id: 'off_1f2e3d4c5b6a7988', order_id: 'ord_8f2c1d9e4b7a6c5d3e2f' }] },
              },
            },
          },
          ...standardErrors,
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Riders'],
        summary: 'Accept an offer',
        description: 'Atomic and capacity-checked. First accept wins; a second accept gets 409. A late accept after 30 s gets 409 `OFFER_EXPIRED`, the offer is expired, and the order is queued for another rider. An offline rider gets 409 `RIDER_OFFLINE`. Batch offers accept all orders in the batch group together.',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: {
          '200': { description: 'Offer accepted and order assigned', content: { 'application/json': { schema: { $ref: '#/components/schemas/AcceptOfferResponse' } } } },
          ...standardErrors,
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/decline': {
      post: {
        tags: ['Riders'],
        summary: 'Decline an offer and move it to the next rider',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: { '200': { description: 'Offer declined', content: { 'application/json': { schema: { type: 'object' } } } }, ...standardErrors },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'Mock provider payment webhook',
        description: 'Verifies `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>` against the exact raw body. Rejects missing/invalid signatures and timestamps more than 300 s from now. Processes by event `id` idempotently; a repeat returns 200 with `duplicate: true`. Marks the order paid only when type is `payment.succeeded` and `data.amount` matches `order.total`. It does not auto-accept the order; the restaurant must call `/status` with `ACCEPTED` after payment.',
        security: [],
        parameters: [
          { name: 'X-Signature', in: 'header', required: true, schema: { type: 'string' }, example: 't=1798020000,v1=4f1c...' },
        ],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/WebhookPayload' } } } },
        responses: {
          '200': { description: 'Webhook accepted or idempotently replayed', content: { 'application/json': { schema: { $ref: '#/components/schemas/WebhookResult' } } } },
          '503': { description: 'Webhook secret not configured', content: { 'application/json': { schema: errorRef } } },
          ...standardErrors,
        },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['Support'],
        summary: 'Grounded support answer through tool calls',
        description: 'Answers "where is my order?" and "why is it late?" using actual order and rider data. The `tool_calls` array records every lookup used to build the answer. Customers default to their latest active order; admins can ask for an aggregate delay classification without an order id. The answer never contains a status that was not returned by `get_order`.',
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/SupportAskRequest' } } } },
        responses: {
          '200': { description: 'Grounded answer', content: { 'application/json': { schema: { $ref: '#/components/schemas/SupportAnswer' } } } },
          ...standardErrors,
        },
      },
    },
    '/api/support/classify-delays': {
      post: {
        tags: ['Support'],
        summary: 'Classify delay reasons for ops (admin)',
        description: 'Returns per-order delay codes and an aggregate summary. Optional body `{order_ids?: string[], include_delivered?: boolean}`.',
        requestBody: { required: false, content: { 'application/json': { schema: { type: 'object', properties: { order_ids: { type: 'array', items: { type: 'string' } }, include_delivered: { type: 'boolean' } } } } } },
        responses: {
          '200': { description: 'Delay report', content: { 'application/json': { schema: { $ref: '#/components/schemas/OpsDelayReport' } } } },
          ...standardErrors,
        },
      },
    },
    '/api/ops/delays': {
      get: {
        tags: ['Ops'],
        summary: 'Active delay classification report (admin)',
        parameters: [
          { name: 'include_delivered', in: 'query', schema: { type: 'boolean', default: false } },
          { name: 'order_ids', in: 'query', schema: { type: 'string' }, description: 'Comma-separated order ids.' },
        ],
        responses: {
          '200': { description: 'Delay report', content: { 'application/json': { schema: { $ref: '#/components/schemas/OpsDelayReport' } } } },
          ...standardErrors,
        },
      },
    },
    '/api/surge': {
      get: {
        tags: ['Bonus'],
        summary: 'Surge-aware quote for a point',
        security: [],
        parameters: [
          { name: 'lat', in: 'query', required: true, schema: { type: 'number' } },
          { name: 'lng', in: 'query', required: true, schema: { type: 'number' } },
        ],
        responses: {
          '200': {
            description: 'Surge multiplier (1.0 to 1.5) from unassigned READY orders nearby',
            content: { 'application/json': { schema: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' }, surge_multiplier: { type: 'number' }, basis: { type: 'string' } } } } },
          },
          ...standardErrors,
        },
      },
    },
  },
};
