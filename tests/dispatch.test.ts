import assert from 'node:assert/strict';
import test from 'node:test';
import { offsetPoint } from '../src/geo.js';
import {
  createOrderFull,
  evalActors,
  getOffers,
  http,
  payOrder,
  startServer,
  waitFor,
  waitForOffer,
} from './helpers.js';

async function ping(server: Awaited<ReturnType<typeof startServer>>, rider: { id: string; token: string }, lat: number, lng: number) {
  const response = await http(server.baseUrl, 'POST', `/api/riders/${rider.id}/location`, {
    token: rider.token,
    body: { lat, lng },
  });
  assert.equal(response.status, 200, `ping failed: ${response.text}`);
  return response;
}

test('dispatch chooses nearest rider, reserves capacity and accepts only once under a parallel race', async () => {
  const server = await startServer({ offerTimeoutMs: 5000, workerPollMs: 5, dispatchRadiusM: 5000 });
  try {
    const actors = await evalActors(server, { riders: 3, restaurants: 1, customers: 2, rider_capacity: 1 });
    const nearRider = actors.riders[0]!;
    const midRider = actors.riders[1]!;
    const farRider = actors.riders[2]!;
    const restaurant = actors.restaurants[0]!;
    const customerA = actors.customers[0]!;
    const customerB = actors.customers[1]!;

    // Create the first order unpaid so we can read the real restaurant pickup point.
    const firstCreate = await http(server.baseUrl, 'POST', '/api/orders', {
      token: customerA.token,
      headers: { 'Idempotency-Key': 'nearest-order-1' },
      body: { restaurant_id: restaurant.id, total: 15 },
    });
    assert.equal(firstCreate.status, 201);
    const orderA = firstCreate.body;
    const pickup = orderA.pickup as { lat: number; lng: number };

    const nearPos = offsetPoint(pickup.lat, pickup.lng, 60, 0);
    const midPos = offsetPoint(pickup.lat, pickup.lng, 400, 0);
    const farPos = offsetPoint(pickup.lat, pickup.lng, 1500, 0);
    await ping(server, nearRider, nearPos.lat, nearPos.lng);
    await ping(server, midRider, midPos.lat, midPos.lng);
    await ping(server, farRider, farPos.lat, farPos.lng);

    const paid = await payOrder(server, orderA.id, 15);
    assert.equal(paid.status, 200);
    const accepted = await http(server.baseUrl, 'POST', `/api/orders/${orderA.id}/status`, {
      token: restaurant.token,
      body: { status: 'ACCEPTED' },
    });
    assert.equal(accepted.status, 200);
    const readyA = await http(server.baseUrl, 'POST', `/api/orders/${orderA.id}/status`, {
      token: restaurant.token,
      body: { status: 'READY' },
    });
    assert.equal(readyA.status, 200);

    const nearOffer = await waitForOffer(server, nearRider, orderA.id, 2000);
    assert.equal((await getOffers(server, midRider)).some((offer) => offer.order_id === orderA.id), false);
    assert.equal((await getOffers(server, farRider)).some((offer) => offer.order_id === orderA.id), false);

    // With the nearest rider's only capacity slot reserved, the next order must go to the next nearest rider.
    const orderB = await createOrderFull({
      server,
      customerToken: customerB.token,
      restaurantId: restaurant.id,
      restaurantToken: restaurant.token,
      total: 18,
      key: 'nearest-order-2',
    });
    const midOffer = await waitForOffer(server, midRider, orderB.id, 2000);
    const nearOffersWhileReserved = await getOffers(server, nearRider);
    assert.equal(nearOffersWhileReserved.some((offer) => offer.order_id === orderB.id), false);
    assert.deepEqual(nearOffersWhileReserved.map((offer) => offer.order_id), [orderA.id]);

    // Parallel accept race: exactly one request may win this offer.
    const race = await Promise.all(
      Array.from({ length: 24 }, () =>
        http(server.baseUrl, 'POST', `/api/riders/${nearRider.id}/offers/${nearOffer.offer_id}/accept`, {
          token: nearRider.token,
        }),
      ),
    );
    const successes = race.filter((response) => response.status === 200);
    const conflicts = race.filter((response) => response.status === 409);
    assert.equal(successes.length, 1, `expected one winner, got statuses ${race.map((response) => response.status).join(',')}`);
    assert.equal(conflicts.length, 23);
    for (const response of conflicts) {
      assert.equal(response.body.error.code, 'OFFER_ALREADY_ACCEPTED');
    }
    const winningOrderId = successes[0]!.body.order.id as string;
    const winningOrder = successes[0]!.body.order;
    assert.equal(winningOrder.rider_id, nearRider.id);

    // The second order stays with the second rider and cannot be taken by the first rider.
    const steal = await http(server.baseUrl, 'POST', `/api/riders/${nearRider.id}/offers/${midOffer.offer_id}/accept`, {
      token: nearRider.token,
    });
    assert.equal(steal.status, 403);
    const midAccept = await http(server.baseUrl, 'POST', `/api/riders/${midRider.id}/offers/${midOffer.offer_id}/accept`, {
      token: midRider.token,
    });
    assert.equal(midAccept.status, 200);
    assert.equal(midAccept.body.order.rider_id, midRider.id);

    // Database invariants: one accepted offer per order, one rider per order, capacity respected.
    for (const orderId of [orderA.id, orderB.id]) {
      const orderRow = server.db.prepare('SELECT rider_id FROM orders WHERE id = ?').get(orderId) as { rider_id: string };
      const acceptedOffers = server.db
        .prepare("SELECT COUNT(*) AS count FROM offers WHERE order_id = ? AND status = 'ACCEPTED'")
        .get(orderId) as { count: number };
      assert.equal(Number(acceptedOffers.count), 1);
      assert.ok(orderRow.rider_id);
    }
    const winningOrderRow = server.db.prepare('SELECT rider_id FROM orders WHERE id = ?').get(winningOrderId) as { rider_id: string };
    assert.equal(winningOrderRow.rider_id, nearRider.id);

    const capacityRows = server.db
      .prepare(
        `SELECT r.id, r.capacity,
           (SELECT COUNT(*) FROM orders o WHERE o.rider_id = r.id AND o.status IN ('READY', 'PICKED_UP')) AS active_orders,
           (SELECT COUNT(*) FROM offers f WHERE f.rider_id = r.id AND f.status = 'PENDING') AS pending_offers
         FROM riders r`,
      )
      .all() as Array<{ id: string; capacity: number; active_orders: number; pending_offers: number }>;
    for (const row of capacityRows) {
      assert.ok(
        Number(row.active_orders) + Number(row.pending_offers) <= Number(row.capacity),
        `rider ${row.id} exceeded capacity: ${JSON.stringify(row)}`,
      );
    }

    const nearState = await http(server.baseUrl, 'GET', `/api/riders/${nearRider.id}`, { token: nearRider.token });
    assert.equal(nearState.status, 200);
    assert.equal(nearState.body.active_orders, 1);
    assert.equal(nearState.body.available_capacity, 0);
    assert.equal(nearState.body.capacity_used, 1);
  } finally {
    await server.close();
  }
});

test('offer expiry moves the order to the next rider and a late accept is rejected', async () => {
  const server = await startServer({ offerTimeoutMs: 250, workerPollMs: 5, riderOfflineMs: 10000 });
  try {
    const actors = await evalActors(server, { riders: 2, restaurants: 1, customers: 1, rider_capacity: 1 });
    const firstRider = actors.riders[0]!;
    const secondRider = actors.riders[1]!;
    const restaurant = actors.restaurants[0]!;
    const customer = actors.customers[0]!;

    const created = await createOrderFull({
      server,
      customerToken: customer.token,
      restaurantId: restaurant.id,
      restaurantToken: restaurant.token,
      total: 14,
      pay: false,
      accept: false,
      ready: false,
    });
    const pickup = created.pickup as { lat: number; lng: number };
    const firstPos = offsetPoint(pickup.lat, pickup.lng, 40, 0);
    const secondPos = offsetPoint(pickup.lat, pickup.lng, 130, 0);
    await ping(server, firstRider, firstPos.lat, firstPos.lng);
    await ping(server, secondRider, secondPos.lat, secondPos.lng);
    assert.equal((await payOrder(server, created.id, 14)).status, 200);
    assert.equal(
      (
        await http(server.baseUrl, 'POST', `/api/orders/${created.id}/status`, {
          token: restaurant.token,
          body: { status: 'ACCEPTED' },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await http(server.baseUrl, 'POST', `/api/orders/${created.id}/status`, {
          token: restaurant.token,
          body: { status: 'READY' },
        })
      ).status,
      200,
    );

    const firstOffer = await waitForOffer(server, firstRider, created.id, 1500);
    const startedWaiting = Date.now();
    const secondOffer = await waitForOffer(server, secondRider, created.id, 3000);
    assert.ok(Date.now() - startedWaiting >= 100, 'second offer should arrive only after the first expires');
    assert.equal((await getOffers(server, firstRider)).some((offer) => offer.order_id === created.id), false);

    const lateAccept = await http(server.baseUrl, 'POST', `/api/riders/${firstRider.id}/offers/${firstOffer.offer_id}/accept`, {
      token: firstRider.token,
    });
    assert.equal(lateAccept.status, 409);
    assert.equal(lateAccept.body.error.code, 'OFFER_EXPIRED');

    // Accepting the expired offer cannot reassign the order.
    const orderBeforeSecondAccept = await http(server.baseUrl, 'GET', `/api/orders/${created.id}`, { token: customer.token });
    assert.equal(orderBeforeSecondAccept.body.rider_id, null);
    assert.equal(orderBeforeSecondAccept.body.status, 'READY');

    const secondAccept = await http(server.baseUrl, 'POST', `/api/riders/${secondRider.id}/offers/${secondOffer.offer_id}/accept`, {
      token: secondRider.token,
    });
    assert.equal(secondAccept.status, 200);
    assert.equal(secondAccept.body.order.rider_id, secondRider.id);

    const firstOfferRow = server.db.prepare('SELECT status FROM offers WHERE id = ?').get(firstOffer.offer_id) as { status: string };
    const secondOfferRow = server.db.prepare('SELECT status FROM offers WHERE id = ?').get(secondOffer.offer_id) as { status: string };
    assert.equal(firstOfferRow.status, 'EXPIRED');
    assert.equal(secondOfferRow.status, 'ACCEPTED');
    const acceptedCount = server.db
      .prepare("SELECT COUNT(*) AS count FROM offers WHERE order_id = ? AND status = 'ACCEPTED'")
      .get(created.id) as { count: number };
    assert.equal(Number(acceptedCount.count), 1);
  } finally {
    await server.close();
  }
});

test('silent riders go offline, their pending offers are revoked and the order moves on', async () => {
  const server = await startServer({ offerTimeoutMs: 10000, riderOfflineMs: 600, workerPollMs: 5, dispatchRadiusM: 5000 });
  let pinger: ReturnType<typeof setInterval> | null = null;
  try {
    const actors = await evalActors(server, { riders: 2, restaurants: 1, customers: 1, rider_capacity: 1 });
    const quietRider = actors.riders[0]!;
    const activeRider = actors.riders[1]!;
    const restaurant = actors.restaurants[0]!;
    const customer = actors.customers[0]!;

    const created = await createOrderFull({
      server,
      customerToken: customer.token,
      restaurantId: restaurant.id,
      restaurantToken: restaurant.token,
      total: 11,
      pay: false,
      accept: false,
      ready: false,
    });
    const pickup = created.pickup as { lat: number; lng: number };
    assert.equal((await payOrder(server, created.id, 11)).status, 200);
    assert.equal(
      (
        await http(server.baseUrl, 'POST', `/api/orders/${created.id}/status`, {
          token: restaurant.token,
          body: { status: 'ACCEPTED' },
        })
      ).status,
      200,
    );

    // Ping both riders right before READY. The quiet rider will stop pinging.
    const quietPos = offsetPoint(pickup.lat, pickup.lng, 30, 0);
    const activePos = offsetPoint(pickup.lat, pickup.lng, 120, 0);
    await ping(server, quietRider, quietPos.lat, quietPos.lng);
    await ping(server, activeRider, activePos.lat, activePos.lng);
    assert.equal(
      (
        await http(server.baseUrl, 'POST', `/api/orders/${created.id}/status`, {
          token: restaurant.token,
          body: { status: 'READY' },
        })
      ).status,
      200,
    );

    pinger = setInterval(() => {
      const jitter = Math.round((Math.random() - 0.5) * 20);
      void ping(server, activeRider, activePos.lat + jitter / 100000, activePos.lng).catch(() => undefined);
    }, 80);

    const quietOffer = await waitForOffer(server, quietRider, created.id, 1500);
    // After 600 ms of silence the worker marks the quiet rider offline, revokes the offer and re-dispatches.
    const nextOffer = await waitForOffer(server, activeRider, created.id, 4000);

    const quietState = await http(server.baseUrl, 'GET', `/api/riders/${quietRider.id}`, { token: quietRider.token });
    assert.equal(quietState.status, 200);
    assert.equal(quietState.body.status, 'offline');
    assert.equal(quietState.body.online, false);
    const quietRow = server.db.prepare('SELECT status FROM riders WHERE id = ?').get(quietRider.id) as { status: string };
    assert.equal(quietRow.status, 'offline');
    const quietOfferRow = server.db.prepare('SELECT status FROM offers WHERE id = ?').get(quietOffer.offer_id) as { status: string };
    assert.equal(quietOfferRow.status, 'REVOKED');

    const orderBeforeAccept = await http(server.baseUrl, 'GET', `/api/orders/${created.id}`, { token: customer.token });
    assert.equal(orderBeforeAccept.body.status, 'READY');
    assert.equal(orderBeforeAccept.body.rider_id, null);

    const offlineAccept = await http(server.baseUrl, 'POST', `/api/riders/${quietRider.id}/offers/${quietOffer.offer_id}/accept`, {
      token: quietRider.token,
    });
    assert.equal(offlineAccept.status, 409);

    const accept = await http(server.baseUrl, 'POST', `/api/riders/${activeRider.id}/offers/${nextOffer.offer_id}/accept`, {
      token: activeRider.token,
    });
    assert.equal(accept.status, 200);
    assert.equal(accept.body.order.rider_id, activeRider.id);
  } finally {
    if (pinger) clearInterval(pinger);
    await server.close();
  }
});

test('batching sends two READY orders from one restaurant on one rider route', async () => {
  const server = await startServer({ offerTimeoutMs: 5000, workerPollMs: 5 }, { startBackground: false });
  try {
    const actors = await evalActors(server, { riders: 1, restaurants: 1, customers: 2, rider_capacity: 2 });
    const rider = actors.riders[0]!;
    const restaurant = actors.restaurants[0]!;
    const customerA = actors.customers[0]!;
    const customerB = actors.customers[1]!;

    const orderA = await createOrderFull({
      server,
      customerToken: customerA.token,
      restaurantId: restaurant.id,
      restaurantToken: restaurant.token,
      total: 13,
      batchable: true,
    });
    const orderB = await createOrderFull({
      server,
      customerToken: customerB.token,
      restaurantId: restaurant.id,
      restaurantToken: restaurant.token,
      total: 17,
      batchable: true,
    });

    // No background loop in this test: run one worker tick deterministically.
    server.handle.services.engine.tick();

    const offers = await getOffers(server, rider);
    assert.equal(offers.length, 2);
    assert.deepEqual(new Set(offers.map((offer) => offer.order_id)), new Set([orderA.id, orderB.id]));

    const rows = server.db.prepare('SELECT id, batch_group_id, rider_id FROM orders WHERE id IN (?, ?)').all(orderA.id, orderB.id) as Array<{
      id: string;
      batch_group_id: string | null;
      rider_id: string | null;
    }>;
    const groupA = rows.find((row) => row.id === orderA.id)!.batch_group_id;
    const groupB = rows.find((row) => row.id === orderB.id)!.batch_group_id;
    assert.ok(groupA);
    assert.equal(groupA, groupB);
    assert.ok(rows.every((row) => row.rider_id === null));

    const offerForA = offers.find((offer) => offer.order_id === orderA.id)!;
    assert.ok(!offerForA.offer_id.includes('batch') || offerForA.offer_id.startsWith('off_'));

    const accept = await http(server.baseUrl, 'POST', `/api/riders/${rider.id}/offers/${offerForA.offer_id}/accept`, {
      token: rider.token,
    });
    assert.equal(accept.status, 200);
    assert.equal(accept.body.ok, true);
    assert.equal(accept.body.batch, true);
    assert.equal(accept.body.order_ids.length, 2);
    assert.deepEqual(new Set(accept.body.order_ids), new Set([orderA.id, orderB.id]));
    assert.equal(accept.body.order.rider_id, rider.id);
    assert.equal(accept.body.order.batch_group_id, groupA);
    assert.equal(accept.body.orders[1].rider_id, rider.id);

    const finalA = await http(server.baseUrl, 'GET', `/api/orders/${orderA.id}`, { token: customerA.token });
    const finalB = await http(server.baseUrl, 'GET', `/api/orders/${orderB.id}`, { token: customerB.token });
    assert.equal(finalA.body.rider_id, rider.id);
    assert.equal(finalB.body.rider_id, rider.id);
    assert.deepEqual(finalA.body.batch_order_ids, [orderB.id]);
    assert.deepEqual(finalB.body.batch_order_ids, [orderA.id]);
    assert.notEqual(finalA.body.accepted_offer_id, finalB.body.accepted_offer_id);
    assert.equal((await getOffers(server, rider)).length, 0);

    const riderState = await http(server.baseUrl, 'GET', `/api/riders/${rider.id}`, { token: rider.token });
    assert.equal(riderState.body.capacity_used, 2);
    assert.equal(riderState.body.available_capacity, 0);
  } finally {
    await server.close();
  }
});

test('rate limiting returns 429 with the standard error format', async () => {
  const server = await startServer({ rateLimitEnabled: true, riderOfflineMs: 60000, workerPollMs: 1000 });
  try {
    const actors = await evalActors(server, { riders: 1, restaurants: 0, customers: 0 });
    const rider = actors.riders[0]!;
    let lastStatus = 0;
    let lastBody: any = null;
    let lastHeaders: { get(name: string): string | null } | null = null;
    for (let index = 0; index < 121; index += 1) {
      const response = await http(server.baseUrl, 'POST', `/api/riders/${rider.id}/location`, {
        token: rider.token,
        body: { lat: 37.7749 + index * 0.000001, lng: -122.4194 },
      });
      if (index < 120) {
        assert.equal(response.status, 200, `ping ${index + 1} should pass: ${response.text}`);
        assert.equal(response.headers.get('ratelimit-limit'), '120');
      } else {
        lastStatus = response.status;
        lastBody = response.body;
        lastHeaders = response.headers;
      }
    }
    assert.equal(lastStatus, 429);
    assert.equal(lastBody.error.code, 'RATE_LIMITED');
    assert.ok(Number(lastHeaders!.get('retry-after')) >= 1);
    assert.equal(lastHeaders!.get('ratelimit-remaining'), '0');
  } finally {
    await server.close();
  }
});
