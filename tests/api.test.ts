import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  createOrderFull,
  evalActors,
  getOffers,
  http,
  loginAdmin,
  payOrder,
  sendWebhookRaw,
  startServer,
  waitFor,
  waitForOffer,
} from './helpers.js';

test('auth, roles, validation, docs and one error format', async () => {
  const server = await startServer();
  try {
    const health = await http(server.baseUrl, 'GET', '/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.status, 'ok');
    assert.equal(health.body.eval_enabled, true);

    const docs = await http(server.baseUrl, 'GET', '/docs/');
    assert.equal(docs.status, 200);
    assert.match(docs.headers.get('content-type') ?? '', /text\/html/);
    assert.match(docs.text, /Swagger UI|swagger-ui/i);

    const spec = await http(server.baseUrl, 'GET', '/openapi.json');
    assert.equal(spec.status, 200);
    assert.equal(spec.body.openapi, '3.0.3');
    for (const path of [
      '/api/orders',
      '/api/orders/{id}',
      '/api/orders/{id}/status',
      '/api/orders/{id}/track',
      '/api/riders/{id}/location',
      '/api/riders/{id}/offers',
      '/api/riders/{id}/offers/{offerId}/accept',
      '/api/payments/webhook',
      '/api/eval/actors',
      '/api/support/ask',
      '/api/riders/{id}/offers/{offerId}/accept',
    ]) {
      assert.ok(spec.body.paths[path], `missing OpenAPI path ${path}`);
    }

    const missing = await http(server.baseUrl, 'GET', '/api/does-not-exist');
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, 'ROUTE_NOT_FOUND');
    assert.equal(typeof missing.body.error.message, 'string');
    assert.equal(typeof missing.body.error.request_id, 'string');

    const noAuth = await http(server.baseUrl, 'POST', '/api/orders', { body: { restaurant_id: 'x' } });
    assert.equal(noAuth.status, 401);
    assert.equal(noAuth.body.error.code, 'UNAUTHORIZED');

    const invalidJson = await http(server.baseUrl, 'POST', '/api/auth/login', {
      rawBody: '{"email":',
      headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(invalidJson.status, 400);
    assert.equal(invalidJson.body.error.code, 'INVALID_JSON');

    const badRegister = await http(server.baseUrl, 'POST', '/api/auth/register', {
      body: { email: 'not-an-email', password: '123' },
    });
    assert.equal(badRegister.status, 400);
    assert.equal(badRegister.body.error.code, 'VALIDATION_ERROR');
    assert.ok(Array.isArray(badRegister.body.error.details));
    assert.ok(badRegister.body.error.details.length >= 2);

    const customer = await http(server.baseUrl, 'POST', '/api/auth/register', {
      body: { email: `customer-${randomUUID()}@example.com`, password: 'customer-pass-123', name: 'Dana', lat: 37.775, lng: -122.419 },
    });
    assert.equal(customer.status, 201);
    assert.equal(customer.body.user.role, 'customer');
    assert.equal(customer.body.actor.type, 'customer');
    const customerToken = customer.body.token as string;

    const restaurantEmail = `restaurant-${randomUUID()}@example.com`;
    const restaurant = await http(server.baseUrl, 'POST', '/api/auth/register', {
      body: {
        email: restaurantEmail,
        password: 'restaurant-pass-123',
        role: 'restaurant',
        restaurant_name: 'Test Kitchen',
        lat: 37.7751,
        lng: -122.4192,
      },
    });
    assert.equal(restaurant.status, 201);
    assert.equal(restaurant.body.actor.type, 'restaurant');
    const restaurantId = restaurant.body.actor.id as string;

    const rider = await http(server.baseUrl, 'POST', '/api/auth/register', {
      body: { email: `rider-${randomUUID()}@example.com`, password: 'rider-pass-123', role: 'rider', name: 'Rae', capacity: 2 },
    });
    assert.equal(rider.status, 201);
    assert.equal(rider.body.actor.type, 'rider');
    assert.equal(rider.body.actor.status, 'offline');
    assert.equal(rider.body.actor.capacity, 2);

    const wrongLogin = await http(server.baseUrl, 'POST', '/api/auth/login', {
      body: { email: restaurantEmail, password: 'wrong-password' },
    });
    assert.equal(wrongLogin.status, 401);
    assert.equal(wrongLogin.body.error.code, 'INVALID_CREDENTIALS');

    const adminToken = await loginAdmin(server);
    const me = await http(server.baseUrl, 'GET', '/api/auth/me', { token: adminToken });
    assert.equal(me.status, 200);
    assert.equal(me.body.user.role, 'admin');

    const customerMe = await http(server.baseUrl, 'GET', '/api/auth/me', { token: customerToken });
    assert.equal(customerMe.status, 200);
    assert.equal(customerMe.body.actor.type, 'customer');

    const missingKey = await http(server.baseUrl, 'POST', '/api/orders', {
      token: customerToken,
      body: { restaurant_id: restaurantId, total: 10 },
    });
    assert.equal(missingKey.status, 400);
    assert.equal(missingKey.body.error.code, 'IDEMPOTENCY_KEY_REQUIRED');

    const missingRestaurant = await http(server.baseUrl, 'POST', '/api/orders', {
      token: customerToken,
      headers: { 'Idempotency-Key': randomUUID() },
      body: { total: 10 },
    });
    assert.equal(missingRestaurant.status, 400);
    assert.equal(missingRestaurant.body.error.code, 'VALIDATION_ERROR');

    const badLocation = await http(server.baseUrl, 'POST', '/api/orders', {
      token: customerToken,
      headers: { 'Idempotency-Key': randomUUID() },
      body: { restaurant_id: restaurantId, total: 10, dropoff: { lat: 200, lng: 0 } },
    });
    assert.equal(badLocation.status, 400);
    assert.equal(badLocation.body.error.code, 'VALIDATION_ERROR');

    const restaurantCannotOrder = await http(server.baseUrl, 'POST', '/api/orders', {
      token: restaurant.body.token,
      headers: { 'Idempotency-Key': randomUUID() },
      body: { restaurant_id: restaurantId, total: 10 },
    });
    assert.equal(restaurantCannotOrder.status, 403);
    assert.equal(restaurantCannotOrder.body.error.code, 'FORBIDDEN');
  } finally {
    await server.close();
  }

  const disabled = await startServer({ evalEnabled: false });
  try {
    const response = await http(disabled.baseUrl, 'POST', '/api/eval/actors', {
      body: { riders: 1, restaurants: 1, customers: 1, near: { lat: 37.77, lng: -122.41 } },
    });
    assert.equal(response.status, 404);
    assert.equal(response.body.error.code, 'EVAL_DISABLED');
  } finally {
    await disabled.close();
  }
});

test('idempotent order creation, payment webhook safety and legal state machine', async () => {
  const server = await startServer({ offerTimeoutMs: 5000 });
  try {
    const actors = await evalActors(server, { riders: 2, restaurants: 1, customers: 2, rider_capacity: 1 });
    const [riderA, riderB] = actors.riders;
    const restaurant = actors.restaurants[0]!;
    const [customerA, customerB] = actors.customers;
    assert.ok(riderA && riderB && customerA && customerB);

    const key = `idem-${randomUUID()}`;
    const body = {
      restaurant_id: restaurant.id,
      total: 24.5,
      items: [
        { name: 'Margherita pizza', qty: 1, price: 18.5 },
        { name: 'Lemonade', qty: 1, price: 6 },
      ],
      notes: 'Ring the bell',
    };
    const created = await http(server.baseUrl, 'POST', '/api/orders', {
      token: customerA.token,
      headers: { 'Idempotency-Key': key },
      body,
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.status, 'PLACED');
    assert.equal(created.body.payment_status, 'pending');
    assert.equal(created.body.total, 24.5);
    assert.equal(created.body.total_cents, 2450);
    assert.match(created.body.id, /^ord_/);
    const orderId = created.body.id as string;

    const replay = await http(server.baseUrl, 'POST', '/api/orders', {
      token: customerA.token,
      headers: { 'Idempotency-Key': key },
      body,
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.id, orderId);
    assert.equal(replay.headers.get('idempotency-replayed'), 'true');
    const orderCount = server.db.prepare('SELECT COUNT(*) AS count FROM orders WHERE customer_id = ?').get(customerA.id) as { count: number };
    assert.equal(Number(orderCount.count), 1);

    const conflict = await http(server.baseUrl, 'POST', '/api/orders', {
      token: customerA.token,
      headers: { 'Idempotency-Key': key },
      body: { ...body, total: 30 },
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, 'IDEMPOTENCY_CONFLICT');
    assert.equal(conflict.body.error.details.existing_order_id, orderId);

    // The same key is scoped per customer.
    const otherCustomer = await http(server.baseUrl, 'POST', '/api/orders', {
      token: customerB.token,
      headers: { 'Idempotency-Key': key },
      body: { restaurant_id: restaurant.id, total: 12 },
    });
    assert.equal(otherCustomer.status, 201);
    assert.notEqual(otherCustomer.body.id, orderId);

    // Payment must succeed before ACCEPTED.
    const acceptUnpaid = await http(server.baseUrl, 'POST', `/api/orders/${orderId}/status`, {
      token: restaurant.token,
      body: { status: 'ACCEPTED' },
    });
    assert.equal(acceptUnpaid.status, 402);
    assert.equal(acceptUnpaid.body.error.code, 'PAYMENT_REQUIRED');

    const skip = await http(server.baseUrl, 'POST', `/api/orders/${orderId}/status`, {
      token: restaurant.token,
      body: { status: 'READY' },
    });
    assert.equal(skip.status, 409);
    assert.equal(skip.body.error.code, 'ILLEGAL_TRANSITION');

    const wrongRestaurantRole = await http(server.baseUrl, 'POST', `/api/orders/${orderId}/status`, {
      token: customerA.token,
      body: { status: 'ACCEPTED' },
    });
    assert.equal(wrongRestaurantRole.status, 403);

    const tokenParts = (restaurant.token as string).split('.');
    const tamperedPayload = `${tokenParts[1]!.slice(0, 6)}${tokenParts[1]![6] === 'A' ? 'B' : 'A'}${tokenParts[1]!.slice(7)}`;
    const wrongActorRestaurant = await http(server.baseUrl, 'POST', `/api/orders/${orderId}/status`, {
      token: `${tokenParts[0]}.${tamperedPayload}.${tokenParts[2]}`,
      body: { status: 'ACCEPTED' },
    });
    assert.equal(wrongActorRestaurant.status, 401);

    // Pay the main order with a valid signed event.
    const mainPaid = await sendWebhookRaw(server, {
      id: `evt_${randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 24.5 },
    });
    assert.equal(mainPaid.status, 200);
    assert.equal(mainPaid.body.order.payment_status, 'paid');

    // Forged signature, wrong amount and expired timestamp must not mark an order paid.
    const forgedTestOrder = otherCustomer.body.id as string;
    const forgedSignature = await sendWebhookRaw(
      server,
      { id: 'evt_bad_sig', type: 'payment.succeeded', data: { order_id: forgedTestOrder, amount: 12 } },
      { secret: 'wrong-secret' },
    );
    assert.equal(forgedSignature.status, 401);
    assert.equal(forgedSignature.body.error.code, 'INVALID_SIGNATURE');

    const wrongAmount = await payOrder(server, forgedTestOrder, 99, { eventId: 'evt_wrong_amount' });
    assert.equal(wrongAmount.status, 400);
    assert.equal(wrongAmount.body.error.code, 'PAYMENT_AMOUNT_MISMATCH');

    const oldSignature = await sendWebhookRaw(
      server,
      { id: 'evt_old', type: 'payment.succeeded', data: { order_id: forgedTestOrder, amount: 12 } },
      { timestampSeconds: Math.floor(Date.now() / 1000) - 1000 },
    );
    assert.equal(oldSignature.status, 401);
    assert.equal(oldSignature.body.error.code, 'WEBHOOK_TIMESTAMP_EXPIRED');

    const afterFailures = await http(server.baseUrl, 'GET', `/api/orders/${forgedTestOrder}`, { token: customerB.token });
    assert.equal(afterFailures.body.payment_status, 'pending');

    // Valid signed event, then an exact captured replay and a new-id retry.
    const validPayload = { id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: forgedTestOrder, amount: 12 } };
    const raw = JSON.stringify(validPayload);
    const signature = (await import('./helpers.js')).signedHeader(server.config.webhookSecret, raw);
    const valid = await http(server.baseUrl, 'POST', '/api/payments/webhook', {
      rawBody: raw,
      headers: { 'X-Signature': signature },
    });
    assert.equal(valid.status, 200);
    assert.equal(valid.body.duplicate, false);
    assert.equal(valid.body.order_changed, true);
    assert.equal(valid.body.order.payment_status, 'paid');

    const exactReplay = await http(server.baseUrl, 'POST', '/api/payments/webhook', {
      rawBody: raw,
      headers: { 'X-Signature': signature },
    });
    assert.equal(exactReplay.status, 200);
    assert.equal(exactReplay.body.duplicate, true);
    assert.equal(exactReplay.body.order_changed, false);

    const newIdRetry = await payOrder(server, forgedTestOrder, 12, { eventId: `evt_${randomUUID()}` });
    assert.equal(newIdRetry.status, 200);
    assert.equal(newIdRetry.body.duplicate, true);
    assert.equal(newIdRetry.body.already_paid, true);

    const paymentCount = server.db.prepare('SELECT COUNT(*) AS count FROM payments WHERE order_id = ?').get(forgedTestOrder) as { count: number };
    assert.equal(Number(paymentCount.count), 1);

    const eventConflict = await sendWebhookRaw(server, {
      id: validPayload.id,
      type: 'payment.succeeded',
      data: { order_id: forgedTestOrder, amount: 13 },
    });
    assert.equal(eventConflict.status, 409);
    assert.equal(eventConflict.body.error.code, 'WEBHOOK_EVENT_CONFLICT');

    // Access control on reads.
    const forbiddenRead = await http(server.baseUrl, 'GET', `/api/orders/${orderId}`, { token: customerB.token });
    assert.equal(forbiddenRead.status, 403);
    const restaurantRead = await http(server.baseUrl, 'GET', `/api/orders/${orderId}`, { token: restaurant.token });
    assert.equal(restaurantRead.status, 200);
    const riderReadBeforeOffer = await http(server.baseUrl, 'GET', `/api/orders/${orderId}`, { token: riderA.token });
    assert.equal(riderReadBeforeOffer.status, 403);

    // Payment succeeded for the main order already (helper above); continue.
    const accepted = await http(server.baseUrl, 'POST', `/api/orders/${orderId}/status`, {
      token: restaurant.token,
      body: { status: 'ACCEPTED' },
    });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.status, 'ACCEPTED');
    assert.ok(accepted.body.accepted_at);

    const customerReady = await http(server.baseUrl, 'POST', `/api/orders/${orderId}/status`, {
      token: customerA.token,
      body: { status: 'READY' },
    });
    assert.equal(customerReady.status, 403);

    const ready = await http(server.baseUrl, 'POST', `/api/orders/${orderId}/status`, {
      token: restaurant.token,
      body: { status: 'READY' },
    });
    assert.equal(ready.status, 200);
    assert.equal(ready.body.status, 'READY');
    assert.ok(ready.body.ready_at);

    const cancelAfterReady = await http(server.baseUrl, 'POST', `/api/orders/${orderId}/status`, {
      token: customerA.token,
      body: { status: 'CANCELLED', reason: 'too slow' },
    });
    assert.equal(cancelAfterReady.status, 409);
    assert.equal(cancelAfterReady.body.error.code, 'CANCELLATION_NOT_ALLOWED');

    const pickupWithoutRider = await http(server.baseUrl, 'POST', `/api/orders/${orderId}/status`, {
      token: riderA.token,
      body: { status: 'PICKED_UP' },
    });
    assert.equal(pickupWithoutRider.status, 409);
    assert.equal(pickupWithoutRider.body.error.code, 'NO_RIDER_ASSIGNED');

    // Dispatch is queue-driven: the offer arrives asynchronously for whichever rider is nearest.
    const candidates = await waitFor(
      async () => {
        const [offersA, offersB] = await Promise.all([getOffers(server, riderA), getOffers(server, riderB)]);
        return [
          ...offersA.filter((entry) => entry.order_id === orderId).map((entry) => ({ rider: riderA, offer: entry })),
          ...offersB.filter((entry) => entry.order_id === orderId).map((entry) => ({ rider: riderB, offer: entry })),
        ];
      },
      (entries) => entries.length > 0,
      'offer for either rider',
      2000,
    );
    assert.equal(candidates.length, 1);
    const winner = candidates[0]!.rider;
    const loser = winner.id === riderA.id ? riderB : riderA;
    const offer = candidates[0]!.offer;
    const offersForLoser = await getOffers(server, loser);
    assert.equal(offersForLoser.some((entry) => entry.order_id === orderId), false);
    assert.deepEqual(Object.keys(offer).sort(), ['offer_id', 'order_id']);

    const wrongRiderAccept = await http(server.baseUrl, 'POST', `/api/riders/${loser.id}/offers/${offer.offer_id}/accept`, {
      token: loser.token,
    });
    assert.equal(wrongRiderAccept.status, 403);
    assert.equal(wrongRiderAccept.body.error.code, 'OFFER_NOT_FOR_RIDER');

    const acceptedOffer = await http(server.baseUrl, 'POST', `/api/riders/${winner.id}/offers/${offer.offer_id}/accept`, {
      token: winner.token,
    });
    assert.equal(acceptedOffer.status, 200);
    assert.equal(acceptedOffer.body.ok, true);
    assert.equal(acceptedOffer.body.order.status, 'READY');
    assert.equal(acceptedOffer.body.order.rider_id, winner.id);
    assert.ok(acceptedOffer.body.order.eta_seconds > 0);
    assert.equal(acceptedOffer.body.order.payment_status, 'paid');

    const doubleAccept = await http(server.baseUrl, 'POST', `/api/riders/${winner.id}/offers/${offer.offer_id}/accept`, {
      token: winner.token,
    });
    assert.equal(doubleAccept.status, 409);
    assert.equal(doubleAccept.body.error.code, 'OFFER_ALREADY_ACCEPTED');

    const wrongRiderPickup = await http(server.baseUrl, 'POST', `/api/orders/${orderId}/status`, {
      token: loser.token,
      body: { status: 'PICKED_UP' },
    });
    assert.equal(wrongRiderPickup.status, 403);
    assert.equal(wrongRiderPickup.body.error.code, 'NOT_ASSIGNED_RIDER');

    const pickedUp = await http(server.baseUrl, 'POST', `/api/orders/${orderId}/status`, {
      token: winner.token,
      body: { status: 'PICKED_UP' },
    });
    assert.equal(pickedUp.status, 200);
    assert.equal(pickedUp.body.status, 'PICKED_UP');

    const illegalDeliverByRestaurant = await http(server.baseUrl, 'POST', `/api/orders/${orderId}/status`, {
      token: restaurant.token,
      body: { status: 'DELIVERED' },
    });
    assert.equal(illegalDeliverByRestaurant.status, 403);

    const delivered = await http(server.baseUrl, 'POST', `/api/orders/${orderId}/status`, {
      token: winner.token,
      body: { status: 'DELIVERED' },
    });
    assert.equal(delivered.status, 200);
    assert.equal(delivered.body.status, 'DELIVERED');
    assert.equal(delivered.body.eta_seconds, 0);

    const afterDelivered = await http(server.baseUrl, 'POST', `/api/orders/${orderId}/status`, {
      token: winner.token,
      body: { status: 'PICKED_UP' },
    });
    assert.equal(afterDelivered.status, 409);
    assert.equal(afterDelivered.body.error.code, 'ILLEGAL_TRANSITION');

    // Customer cancellation is allowed before READY, and it blocks later acceptance.
    const cancelOrder = await createOrderFull({
      server,
      customerToken: customerA.token,
      restaurantId: restaurant.id,
      restaurantToken: restaurant.token,
      total: 9.5,
      pay: true,
      accept: false,
      ready: false,
    });
    const cancelled = await http(server.baseUrl, 'POST', `/api/orders/${cancelOrder.id}/status`, {
      token: customerA.token,
      body: { status: 'CANCELLED', reason: 'Changed my mind' },
    });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.status, 'CANCELLED');
    assert.equal(cancelled.body.payment_status, 'refund_pending');
    const acceptCancelled = await http(server.baseUrl, 'POST', `/api/orders/${cancelOrder.id}/status`, {
      token: restaurant.token,
      body: { status: 'ACCEPTED' },
    });
    assert.equal(acceptCancelled.status, 409);
    assert.equal(acceptCancelled.body.error.code, 'ILLEGAL_TRANSITION');
  } finally {
    await server.close();
  }
});
