import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { boot, type Who } from './harness.ts';

let h: Awaited<ReturnType<typeof boot>>;
let customer: Who, restaurant: Who, rider: Who, admin: Who;
before(async () => {
  h = await boot('api', 1);
  const a = await h.actors(1);
  [customer, restaurant, rider] = [a.customers[0], a.restaurants[0], a.riders[0]];
  admin = (await h.call('POST', '/api/auth/login', null, { email: 'admin@test.local', password: 'admin-password' })).body;
});
after(() => h.close());

const order = (over: object = {}) => ({ restaurant_id: restaurant.id, items: [{ name: 'Idli', quantity: 3, price: 40.1 }], ...over });

test('register, login and role checks', async () => {
  const account = { email: 'A@example.com', password: 'long-password', name: 'A', role: 'customer' };
  assert.equal((await h.call('POST', '/api/auth/register', null, account)).status, 201);
  assert.equal((await h.call('POST', '/api/auth/register', null, account)).body.error.code, 'EMAIL_TAKEN');
  assert.equal((await h.call('POST', '/api/auth/login', null, { email: 'a@example.com', password: 'long-password' })).status, 200);
  assert.equal((await h.call('POST', '/api/auth/login', null, { email: 'a@example.com', password: 'wrong' })).status, 401);
  assert.equal((await h.call('POST', '/api/auth/register', null, { ...account, email: 'x@example.com', role: 'admin' })).status, 400);
  assert.equal((await h.call('POST', '/api/orders', null, {})).status, 401);
  assert.equal((await h.call('POST', '/api/orders', { id: '', token: 'junk' }, order())).status, 401);
  assert.equal((await h.call('POST', '/api/orders', rider, order(), { 'idempotency-key': 'r' })).status, 403);
});

test('every error has the same shape', async () => {
  const cases = [
    await h.call('GET', '/nope'),
    await h.call('POST', '/api/orders', customer, '{broken', { 'idempotency-key': 'x' }),
    await h.call('POST', '/api/orders', customer, order({ items: [] }), { 'idempotency-key': 'x' }),
    await h.call('POST', '/api/orders', customer, order({ items: [{ name: 'x', quantity: -1, price: 5 }] }), { 'idempotency-key': 'x' }),
    await h.call('POST', '/api/orders', customer, order()),
    await h.call('GET', `/api/orders/${customer.id}`, customer),
    await h.call('POST', `/api/riders/${rider.id}/location`, rider, { lat: 'abc', lng: 1 }),
    await h.call('POST', `/api/riders/${rider.id}/location`, rider, { lat: 91, lng: 1 }),
  ];
  assert.deepEqual(cases.map((c) => c.status), [404, 400, 400, 400, 400, 404, 400, 400]);
  for (const c of cases) assert.ok(c.body.error.code && c.body.error.message, JSON.stringify(c.body));
});

test('20 parallel requests with one idempotency key create one order', async () => {
  const all = await Promise.all(Array.from({ length: 20 }, () => h.call('POST', '/api/orders', customer, order(), { 'idempotency-key': 'same' })));
  assert.equal(new Set(all.map((r) => r.body.id)).size, 1);
  assert.equal(all.filter((r) => r.status === 201).length, 1);
  assert.equal(all[0].body.total, 120.3);
  assert.equal(all[0].body.status, 'PLACED');
  const other = await h.call('POST', '/api/orders', customer, order({ items: [{ name: 'Vada', price: 10 }] }), { 'idempotency-key': 'same' });
  assert.equal(other.status, 409);
});

test('only legal transitions, by the right role, after payment', async () => {
  const o = await h.place(customer, restaurant);
  const step = async (who: Who, status: string) => { const r = await h.setStatus(who, o.id, status); return r.body.error?.code ?? r.body.status; };
  assert.equal(await step(restaurant, 'DELIVERED'), 'ILLEGAL_TRANSITION');
  assert.equal(await step(restaurant, 'READY'), 'ILLEGAL_TRANSITION');
  assert.equal(await step(restaurant, 'ACCEPTED'), 'PAYMENT_REQUIRED');
  await h.pay(o);
  assert.equal(await step(customer, 'ACCEPTED'), 'FORBIDDEN');
  assert.equal(await step(rider, 'ACCEPTED'), 'FORBIDDEN'); // not their order
  const race = await Promise.all(Array.from({ length: 8 }, () => step(restaurant, 'ACCEPTED')));
  assert.equal(race.filter((r) => r === 'ACCEPTED').length, 1);
  assert.equal(await step(restaurant, 'READY'), 'READY');
  assert.equal(await step(customer, 'CANCELLED'), 'FORBIDDEN');
  assert.equal(await step(admin, 'PICKED_UP'), 'NO_RIDER');
  assert.equal(await step(restaurant, 'CANCELLED'), 'CANCELLED');
  assert.equal(await step(admin, 'READY'), 'ILLEGAL_TRANSITION');
  assert.equal((await h.call('GET', `/api/orders/${o.id}`, customer)).body.payment_status, 'REFUND_DUE');
});

test('orders are private', async () => {
  const o = await h.place(customer, restaurant);
  const stranger = (await h.actors(1)).customers[0];
  assert.equal((await h.call('GET', `/api/orders/${o.id}`, stranger)).status, 403);
  assert.equal((await h.call('GET', `/api/orders/${o.id}/track`, stranger)).status, 403);
  assert.equal((await h.call('POST', '/api/support/ask', stranger, { question: 'where is it?', order_id: o.id })).status, 403);
});

test('forged, stale, tampered and replayed webhooks', async () => {
  const o = await h.place(customer, restaurant);
  const event = { id: 'evt_1', type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } };
  const raw = JSON.stringify(event);
  const now = Math.floor(Date.now() / 1000);
  const paid = async () => (await h.call('GET', `/api/orders/${o.id}`, customer)).body.payment_status;
  for (const bad of ['', 'garbage', `t=${now},v1=00`, h.signature(raw, now, 'wrong'), h.signature(raw, now - 3600), h.signature(raw, now + 3600), h.signature(raw + ' ')]) {
    assert.equal((await h.webhook(event, bad)).status, 401, bad);
  }
  assert.equal((await h.webhook({ ...event, data: { ...event.data, amount: 1 } })).status, 400);
  assert.equal(await paid(), 'PENDING');
  const all = await Promise.all(Array.from({ length: 10 }, () => h.webhook(event)));
  assert.ok(all.every((r) => r.status === 200));
  assert.equal(all.filter((r) => r.body.changed).length, 1);
  assert.equal(await paid(), 'PAID');
  await h.webhook({ id: 'evt_2', type: 'payment.failed', data: { order_id: o.id } });
  assert.equal(await paid(), 'PAID');
});

test('the mock provider pays through the real webhook', async () => {
  const o = await h.place(customer, restaurant);
  assert.equal((await h.call('POST', '/api/payments/pay', customer, { order_id: o.id })).body.changed, true);
});

test('the bare link opens the API docs, and the demo page is separate', async () => {
  const root = await fetch(`${h.base}/`, { redirect: 'manual' });
  assert.equal(root.status, 302);
  assert.equal(root.headers.get('location'), '/docs');
  const demo = await fetch(`${h.base}/demo`);
  assert.equal(demo.status, 200);
  assert.match(demo.headers.get('content-type')!, /text\/html/);
});

test('OpenAPI docs list the contract', async () => {
  const { body } = await h.call('GET', '/docs/json');
  for (const path of ['/api/orders', '/api/orders/{id}/status', '/api/orders/{id}/track', '/api/riders/{id}/location',
    '/api/riders/{id}/offers', '/api/riders/{id}/offers/{offerId}/accept', '/api/payments/webhook', '/api/eval/actors', '/api/support/ask']) {
    assert.ok(body.paths[path], path);
  }
});
