import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { boot, type Who } from './harness.ts';

let h: Awaited<ReturnType<typeof boot>>;
// Short timers, so timeouts can be tested for real.
before(async () => { h = await boot('dispatch', 2, { OFFER_TTL_MS: '1500', REOFFER_COOLDOWN_MS: '500', RIDER_OFFLINE_MS: '4000' }); });
after(() => h.close());

// Tests use cities far apart, so one test's riders never see another's orders.
const at = (i: number) => ({ lat: 10 + i, lng: 70 });
const firstOffer = (r: Who) => h.until('an offer', async () => (await h.offers(r))[0]);

test('the nearest rider is asked first; after the timeout the next one is, and a late accept fails', async () => {
  const p = at(0);
  const { riders: [near, far, away], restaurants: [rest], customers: [cust] } = await h.actors(3, p, 1);
  await Promise.all([h.ping(near, p.lat + 0.001, p.lng), h.ping(far, p.lat + 0.01, p.lng), h.ping(away, p.lat + 0.5, p.lng)]);
  const o = await h.readyOrder(cust, rest);
  const offer = await firstOffer(near);
  assert.equal(offer.order_id, o.id);
  assert.deepEqual(await h.offers(far), []);
  assert.equal((await h.accept(far, offer.offer_id)).status, 403);

  const second = await firstOffer(far);
  const late = await h.accept(near, offer.offer_id);
  assert.equal(late.status, 409);
  assert.equal(late.body.error.code, 'OFFER_EXPIRED');
  assert.equal((await h.accept(far, second.offer_id)).status, 200);
  assert.equal((await h.accept(far, second.offer_id)).status, 200); // a retry is harmless
  assert.equal((await h.call('GET', `/api/orders/${o.id}`, cust)).body.rider_id, far.id);
  assert.deepEqual(await h.offers(away), []);

  assert.equal((await h.setStatus(near, o.id, 'PICKED_UP')).status, 403);
  assert.equal((await h.setStatus(far, o.id, 'PICKED_UP')).status, 200);
  assert.equal((await h.setStatus(far, o.id, 'DELIVERED')).status, 200);
});

test('a decline moves on at once, and a rider silent too long gets nothing', async () => {
  const p = at(2);
  const { riders: [a, b, silent], restaurants: [rest], customers: [cust] } = await h.actors(3, p, 1);
  await h.ping(silent, p.lat, p.lng);
  await new Promise((r) => setTimeout(r, 4_200));
  await Promise.all([h.ping(a, p.lat + 0.001, p.lng), h.ping(b, p.lat + 0.002, p.lng)]);
  await h.readyOrder(cust, rest);
  const offer = await firstOffer(a);
  const start = Date.now();
  assert.equal((await h.call('POST', `/api/riders/${a.id}/offers/${offer.offer_id}/decline`, a)).status, 200);
  await firstOffer(b);
  assert.ok(Date.now() - start < 1_000);
  assert.deepEqual(await h.offers(silent), []);
});

test('an order waits for a rider to come online', async () => {
  const p = at(4);
  const { riders: [r], restaurants: [rest], customers: [cust] } = await h.actors(1, p, 1);
  const o = await h.readyOrder(cust, rest);
  await new Promise((res) => setTimeout(res, 300));
  await h.ping(r, p.lat, p.lng);
  assert.equal((await firstOffer(r)).order_id, o.id);
});

test('cancelling frees the rider for the next order', async () => {
  const p = at(6);
  const { riders: [r], restaurants: [rest], customers: [cust] } = await h.actors(1, p, 1);
  await h.ping(r, p.lat, p.lng);
  const first = await h.readyOrder(cust, rest);
  const offer = await firstOffer(r);
  await h.setStatus(rest, first.id, 'CANCELLED');
  assert.equal((await h.accept(r, offer.offer_id)).status, 409);
  const second = await h.readyOrder(cust, rest);
  assert.equal((await firstOffer(r)).order_id, second.id);
});

test('accept racing cancel leaves one consistent outcome', async () => {
  const p = at(8);
  const { riders, restaurants: [rest], customers: [cust] } = await h.actors(6, p, 1);
  await Promise.all(riders.map((r, i) => h.ping(r, p.lat + i * 0.0001, p.lng)));
  await Promise.all(riders.map(async () => {
    const o = await h.readyOrder(cust, rest);
    const { rider, offer } = await h.until('offer', async () => {
      const { rows: [f] } = await h.pool.query("SELECT id, rider_id FROM offers WHERE order_id = $1 AND status = 'PENDING'", [o.id]);
      return f && { rider: riders.find((r) => r.id === f.rider_id)!, offer: f.id as string };
    });
    await Promise.all([h.accept(rider, offer), h.setStatus(rest, o.id, 'CANCELLED')]);
    assert.equal((await h.call('GET', `/api/orders/${o.id}`, cust)).body.status, 'CANCELLED');
  }));
  const { rows: [{ load }] } = await h.pool.query('SELECT sum(load) AS load FROM riders WHERE id = ANY($1)', [riders.map((r) => r.id)]);
  assert.equal(load, 0);
});

test('a second order on the same route is batched to the rider already collecting there', async () => {
  const p = at(10);
  const { riders: [a, b], restaurants: [rest], customers: [cust] } = await h.actors(2, p, 2);
  await Promise.all([h.ping(a, p.lat + 0.001, p.lng), h.ping(b, p.lat + 0.005, p.lng)]);
  await h.readyOrder(cust, rest);
  await h.accept(a, (await firstOffer(a)).offer_id);
  await Promise.all([h.ping(a, p.lat + 0.003, p.lng), h.ping(b, p.lat + 0.002, p.lng)]); // b is now nearer
  const o = await h.readyOrder(cust, rest);
  const offer = await firstOffer(a);
  assert.equal(offer.order_id, o.id);
  assert.equal(offer.batched, true);
});

test('race: 60 orders, 20 riders, accepts sent in triplicate; no double assignment, no overload, all delivered', async () => {
  const p = at(12);
  const { riders, restaurants: [rest], customers: [cust] } = await h.actors(20, p, 2);
  let done = false;
  const accepted: string[] = [];
  let peak = 0;
  const work = riders.map(async (r, i) => {
    let carrying = 0;
    while (!done) {
      await h.ping(r, p.lat + i * 0.001, p.lng);
      await Promise.all((await h.offers(r)).map(async (f) => {
        const res = await Promise.all([1, 2, 3].map(() => h.accept(r, f.offer_id)));
        if (!res.some((x) => x.status === 200)) return;
        accepted.push(f.order_id);
        peak = Math.max(peak, ++carrying);
        await h.setStatus(r, f.order_id, 'PICKED_UP');
        carrying--; // before the request: the server may offer the freed slot as soon as it commits
        await h.setStatus(r, f.order_id, 'DELIVERED');
      }));
      await new Promise((res) => setTimeout(res, 30));
    }
  });
  const orders = await Promise.all(Array.from({ length: 60 }, () => h.readyOrder(cust, rest)));
  try {
    await h.until('all delivered', async () => {
      const { rows: [{ n }] } = await h.pool.query("SELECT count(*) AS n FROM orders WHERE restaurant_id = $1 AND status = 'DELIVERED'", [rest.id]);
      return n === orders.length;
    }, 30_000);
  } finally {
    done = true;
    await Promise.all(work);
  }
  assert.equal(accepted.length, 60);
  assert.equal(new Set(accepted).size, 60);
  assert.ok(peak <= 2);
  const { rows: [{ load }] } = await h.pool.query('SELECT sum(load) AS load FROM riders WHERE id = ANY($1)', [riders.map((r) => r.id)]);
  assert.equal(load, 0);
  const { body: stats } = await h.call('GET', '/api/ops/stats');
  assert.equal(stats.double_assigned_orders, 0);
  assert.equal(stats.riders_over_capacity, 0);
});
