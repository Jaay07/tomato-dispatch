import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createOrderFull,
  evalActors,
  http,
  loginAdmin,
  startServer,
  waitForOffer,
} from './helpers.js';

test('support answers come from real order tools and ops can classify delays', async () => {
  const server = await startServer({ workerPollMs: 5, offerTimeoutMs: 5000, riderOfflineMs: 60000 }, { startBackground: false });
  try {
    const actors = await evalActors(server, { riders: 1, restaurants: 1, customers: 2, rider_capacity: 1 });
    const rider = actors.riders[0]!;
    const restaurant = actors.restaurants[0]!;
    const customerA = actors.customers[0]!;
    const customerB = actors.customers[1]!;

    // Order 1 starts PLACED and paid.
    const order1 = await createOrderFull({
      server,
      customerToken: customerA.token,
      restaurantId: restaurant.id,
      restaurantToken: restaurant.token,
      total: 22,
      pay: true,
      accept: false,
      ready: false,
    });

    const where1 = await http(server.baseUrl, 'POST', '/api/support/ask', {
      token: customerA.token,
      body: { question: 'Where is my order?' },
    });
    assert.equal(where1.status, 200);
    assert.equal(where1.body.intent, 'WHERE_IS_MY_ORDER');
    assert.equal(where1.body.grounded, true);
    assert.equal(where1.body.order_id, order1.id);
    assert.equal(where1.body.status, 'PLACED');
    assert.match(where1.body.answer, new RegExp(`Order ${order1.id} is PLACED`));
    assert.match(where1.body.answer, /Payment is paid/);
    assert.doesNotMatch(where1.body.answer, /DELIVERED|PICKED_UP/);
    assert.deepEqual(
      where1.body.tool_calls.map((call: any) => call.name),
      ['get_order', 'get_rider_location'],
    );
    assert.equal(where1.body.data.order.status, 'PLACED');
    assert.equal(where1.body.tool_calls[0].result.status, 'PLACED');

    const whyEarly = await http(server.baseUrl, 'POST', '/api/support/ask', {
      token: customerA.token,
      body: { question: 'Why is it late?', order_id: order1.id },
    });
    assert.equal(whyEarly.status, 200);
    assert.equal(whyEarly.body.intent, 'WHY_LATE');
    assert.equal(whyEarly.body.status, 'PLACED');
    assert.equal(whyEarly.body.data.delay.is_late, false);
    assert.match(whyEarly.body.answer, /not late yet/);
    assert.ok(whyEarly.body.tool_calls.some((call: any) => call.name === 'classify_delay'));

    const forbidden = await http(server.baseUrl, 'POST', '/api/support/ask', {
      token: customerB.token,
      body: { question: 'Where is my order?', order_id: order1.id },
    });
    assert.equal(forbidden.status, 403);

    // Move order 1 to READY with an assigned rider.
    assert.equal(
      (
        await http(server.baseUrl, 'POST', `/api/orders/${order1.id}/status`, {
          token: restaurant.token,
          body: { status: 'ACCEPTED' },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await http(server.baseUrl, 'POST', `/api/orders/${order1.id}/status`, {
          token: restaurant.token,
          body: { status: 'READY' },
        })
      ).status,
      200,
    );
    server.handle.services.engine.tick();
    const offer = await waitForOffer(server, rider, order1.id, 2000);
    const accepted = await http(server.baseUrl, 'POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
      token: rider.token,
    });
    assert.equal(accepted.status, 200);

    const whereReady = await http(server.baseUrl, 'POST', '/api/support/ask', {
      token: customerA.token,
      body: { question: 'Where is my order?', order_id: order1.id },
    });
    assert.equal(whereReady.status, 200);
    assert.equal(whereReady.body.status, 'READY');
    assert.match(whereReady.body.answer, new RegExp(`Order ${order1.id} is READY`));
    assert.match(whereReady.body.answer, /Rider Eval Rider 1 has accepted it/);
    assert.match(whereReady.body.answer, /m from the restaurant/);
    assert.match(whereReady.body.answer, /estimated arrival is in about/);
    assert.equal(whereReady.body.data.order.rider_id, rider.id);
    const riderTool = whereReady.body.tool_calls.find((call: any) => call.name === 'get_rider_location');
    assert.ok(riderTool.result);
    assert.equal(riderTool.result.rider_id, rider.id);

    assert.equal(
      (
        await http(server.baseUrl, 'POST', `/api/orders/${order1.id}/status`, {
          token: rider.token,
          body: { status: 'PICKED_UP' },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await http(server.baseUrl, 'POST', `/api/orders/${order1.id}/status`, {
          token: rider.token,
          body: { status: 'DELIVERED' },
        })
      ).status,
      200,
    );

    const whereDelivered = await http(server.baseUrl, 'POST', '/api/support/ask', {
      token: customerA.token,
      body: { question: 'Where is my order?', order_id: order1.id },
    });
    assert.equal(whereDelivered.status, 200);
    assert.equal(whereDelivered.body.status, 'DELIVERED');
    assert.match(whereDelivered.body.answer, new RegExp(`Order ${order1.id} is DELIVERED`));
    assert.equal(whereDelivered.body.data.order.status, 'DELIVERED');

    // Order 2 is made to look like it has waited 6 minutes at READY with no rider.
    const order2 = await createOrderFull({
      server,
      customerToken: customerB.token,
      restaurantId: restaurant.id,
      restaurantToken: restaurant.token,
      total: 19,
    });
    const now = Date.now();
    server.db
      .prepare('UPDATE orders SET created_at = ?, accepted_at = ?, ready_at = ? WHERE id = ?')
      .run(now - 13 * 60_000, now - 12 * 60_000, now - 6 * 60_000, order2.id);

    const whyLate = await http(server.baseUrl, 'POST', '/api/support/ask', {
      token: customerB.token,
      body: { question: 'Why is my order late?', order_id: order2.id },
    });
    assert.equal(whyLate.status, 200);
    assert.equal(whyLate.body.intent, 'WHY_LATE');
    assert.equal(whyLate.body.status, 'READY');
    assert.equal(whyLate.body.grounded, true);
    assert.equal(whyLate.body.data.delay.is_late, true);
    assert.equal(whyLate.body.data.delay.primary_reason, 'NO_RIDER_AVAILABLE');
    assert.match(whyLate.body.answer, /is delayed/);
    assert.match(whyLate.body.answer, /no rider has accepted the order yet/i);
    assert.match(whyLate.body.answer, /READY/);

    const adminToken = await loginAdmin(server);

    const classify = await http(server.baseUrl, 'POST', '/api/support/classify-delays', {
      token: adminToken,
      body: {},
    });
    assert.equal(classify.status, 200);
    const classified = classify.body.orders.find((entry: any) => entry.order_id === order2.id);
    assert.ok(classified, 'order 2 should be in the classification report');
    assert.equal(classified.primary_reason, 'NO_RIDER_AVAILABLE');
    assert.ok(classified.reasons.some((reason: any) => reason.code === 'NO_RIDER_AVAILABLE'));
    assert.ok(classify.body.by_reason.NO_RIDER_AVAILABLE >= 1);
    assert.ok(classify.body.delayed_orders >= 1);
    assert.ok(classify.body.primary_reason_counts.NO_RIDER_AVAILABLE >= 1);

    const opsDelays = await http(server.baseUrl, 'GET', '/api/ops/delays', { token: adminToken });
    assert.equal(opsDelays.status, 200);
    assert.ok(opsDelays.body.analysed_orders >= 1);
    assert.ok(opsDelays.body.by_reason.NO_RIDER_AVAILABLE >= 1);

    const nonAdminClassify = await http(server.baseUrl, 'POST', '/api/support/classify-delays', {
      token: customerA.token,
      body: {},
    });
    assert.equal(nonAdminClassify.status, 403);

    const adminAsk = await http(server.baseUrl, 'POST', '/api/support/ask', {
      token: adminToken,
      body: { question: 'Classify delay reasons for ops' },
    });
    assert.equal(adminAsk.status, 200);
    assert.equal(adminAsk.body.intent, 'OPS_DELAYS');
    assert.equal(adminAsk.body.order_id, null);
    assert.equal(adminAsk.body.status, null);
    assert.equal(adminAsk.body.grounded, true);
    assert.equal(adminAsk.body.tool_calls[0].name, 'classify_all_delays');
    assert.match(adminAsk.body.answer, /Delay classification/);
    assert.ok(adminAsk.body.data.report.delayed_orders >= 1);
    assert.ok(adminAsk.body.data.report.by_reason.NO_RIDER_AVAILABLE >= 1);
  } finally {
    await server.close();
  }
});
