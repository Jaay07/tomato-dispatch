import assert from 'node:assert/strict';
import test from 'node:test';
import { offsetPoint } from '../src/geo.js';
import {
  createOrderFull,
  evalActors,
  http,
  payOrder,
  SseClient,
  startServer,
  waitForOffer,
} from './helpers.js';

test('SSE tracking delivers snapshot, assignment and live rider updates with a changing ETA', async () => {
  const server = await startServer({
    offerTimeoutMs: 5000,
    riderOfflineMs: 10000,
    workerPollMs: 5,
    etaSpeedMps: 5,
    etaPickupBufferS: 60,
  });
  let sse: SseClient | null = null;
  try {
    const actors = await evalActors(server, { riders: 1, restaurants: 1, customers: 1, rider_capacity: 1 });
    const rider = actors.riders[0]!;
    const restaurant = actors.restaurants[0]!;
    const customer = actors.customers[0]!;

    const draft = await createOrderFull({
      server,
      customerToken: customer.token,
      restaurantId: restaurant.id,
      restaurantToken: restaurant.token,
      total: 21.5,
      pay: false,
      accept: false,
      ready: false,
    });
    const pickup = draft.pickup as { lat: number; lng: number };
    const dropoff = draft.dropoff as { lat: number; lng: number };

    const startPos = offsetPoint(pickup.lat, pickup.lng, 0, 300);
    const pingStart = await http(server.baseUrl, 'POST', `/api/riders/${rider.id}/location`, {
      token: rider.token,
      body: { lat: startPos.lat, lng: startPos.lng },
    });
    assert.equal(pingStart.status, 200);

    assert.equal((await payOrder(server, draft.id, 21.5)).status, 200);
    assert.equal(
      (
        await http(server.baseUrl, 'POST', `/api/orders/${draft.id}/status`, {
          token: restaurant.token,
          body: { status: 'ACCEPTED' },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await http(server.baseUrl, 'POST', `/api/orders/${draft.id}/status`, {
          token: restaurant.token,
          body: { status: 'READY' },
        })
      ).status,
      200,
    );
    const offer = await waitForOffer(server, rider, draft.id, 2000);

    // EventSource clients cannot set headers, so the query token path must work.
    const badSse = await fetch(`${server.baseUrl}/api/orders/${draft.id}/track?token=not-a-token`, {
      headers: { Accept: 'text/event-stream' },
    });
    assert.equal(badSse.status, 401);
    await badSse.text();

    sse = await SseClient.connect(`${server.baseUrl}/api/orders/${draft.id}/track?token=${encodeURIComponent(customer.token)}`);
    assert.equal(sse.status, 200);

    const snapshot = await sse.waitFor((message) => message.type === 'snapshot', 0, 3000, 'snapshot');
    assert.equal(snapshot.order_id, draft.id);
    assert.equal(snapshot.order.id, draft.id);
    assert.equal(snapshot.status, 'READY');
    assert.equal(snapshot.rider, null);
    assert.equal(snapshot.eta_seconds, null);

    let cursor = sse.cursor;
    const accepted = await http(server.baseUrl, 'POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
      token: rider.token,
    });
    assert.equal(accepted.status, 200);

    const assigned = await sse.waitFor(
      (message) => message.type === 'order_update' && message.rider_id === rider.id && message.status === 'READY',
      cursor,
      3000,
      'assignment update',
    );
    assert.equal(assigned.rider.id, rider.id);
    assert.equal(assigned.order.rider.id, rider.id);
    assert.equal(typeof assigned.eta_seconds, 'number');
    assert.ok(assigned.eta_seconds > 60, `expected a positive READY ETA, got ${assigned.eta_seconds}`);
    assert.equal(assigned.order.eta_seconds, assigned.eta_seconds);
    assert.equal(typeof assigned.eta_at, 'string');
    const etaAtAssignment = assigned.eta_seconds as number;

    // Moving toward the restaurant must lower the READY ETA.
    const closerPos = offsetPoint(pickup.lat, pickup.lng, 0, 40);
    cursor = sse.cursor;
    const closerPing = await http(server.baseUrl, 'POST', `/api/riders/${rider.id}/location`, {
      token: rider.token,
      body: { lat: closerPos.lat, lng: closerPos.lng },
    });
    assert.equal(closerPing.status, 200);
    const closer = await sse.waitFor(
      (message) => message.type === 'rider_location' && Math.abs(message.rider.lat - closerPos.lat) < 1e-6,
      cursor,
      3000,
      'closer rider_location update',
    );
    assert.equal(closer.status, 'READY');
    assert.equal(closer.rider_id, rider.id);
    assert.ok(closer.eta_seconds < etaAtAssignment, 'ETA should drop as the rider gets closer');
    assert.equal(closer.order.eta_seconds, closer.eta_seconds);
    assert.equal(typeof closer.eta_at, 'string');

    // PICKED_UP switches the ETA to rider -> customer.
    cursor = sse.cursor;
    const pickedUp = await http(server.baseUrl, 'POST', `/api/orders/${draft.id}/status`, {
      token: rider.token,
      body: { status: 'PICKED_UP' },
    });
    assert.equal(pickedUp.status, 200);
    const pickedMessage = await sse.waitFor(
      (message) => message.type === 'order_update' && message.status === 'PICKED_UP',
      cursor,
      3000,
      'PICKED_UP update',
    );
    assert.equal(typeof pickedMessage.eta_seconds, 'number');
    assert.ok(pickedMessage.eta_seconds >= 30);

    const farPos = offsetPoint(dropoff.lat, dropoff.lng, 400, 0);
    cursor = sse.cursor;
    const farPing = await http(server.baseUrl, 'POST', `/api/riders/${rider.id}/location`, {
      token: rider.token,
      body: { lat: farPos.lat, lng: farPos.lng },
    });
    assert.equal(farPing.status, 200);
    const far = await sse.waitFor(
      (message) => message.type === 'rider_location' && Math.abs(message.rider.lat - farPos.lat) < 1e-6,
      cursor,
      3000,
      'far rider_location update',
    );
    assert.ok(far.eta_seconds > 30, `expected ~80 s ETA at 400 m, got ${far.eta_seconds}`);
    assert.equal(far.status, 'PICKED_UP');

    const nearPos = offsetPoint(dropoff.lat, dropoff.lng, 15, 0);
    cursor = sse.cursor;
    const nearPing = await http(server.baseUrl, 'POST', `/api/riders/${rider.id}/location`, {
      token: rider.token,
      body: { lat: nearPos.lat, lng: nearPos.lng },
    });
    assert.equal(nearPing.status, 200);
    const near = await sse.waitFor(
      (message) => message.type === 'rider_location' && Math.abs(message.rider.lat - nearPos.lat) < 1e-6,
      cursor,
      3000,
      'near rider_location update',
    );
    assert.ok(near.eta_seconds < far.eta_seconds, 'ETA should drop as the rider reaches the customer');
    assert.ok(near.eta_seconds >= 30);
    assert.ok(near.eta_seconds <= 31);

    cursor = sse.cursor;
    const delivered = await http(server.baseUrl, 'POST', `/api/orders/${draft.id}/status`, {
      token: rider.token,
      body: { status: 'DELIVERED' },
    });
    assert.equal(delivered.status, 200);
    const deliveredMessage = await sse.waitFor(
      (message) => message.type === 'order_update' && message.status === 'DELIVERED',
      cursor,
      3000,
      'DELIVERED update',
    );
    assert.equal(deliveredMessage.eta_seconds, 0);
    assert.equal(deliveredMessage.rider.id, rider.id);
    assert.equal(typeof deliveredMessage.delivered_at, 'string');
  } finally {
    await sse?.close();
    await server.close();
  }
});
