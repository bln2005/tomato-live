// Drives a running server over HTTP only, the way an outside tester would.
//   node scripts/simulate.ts --url http://localhost:3000 --orders 200 --riders 100 --seconds 30
import { createHmac } from 'node:crypto';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:3000' },
    orders: { type: 'string', default: '200' },
    riders: { type: 'string', default: '100' },
    seconds: { type: 'string', default: '30' },
    secret: { type: 'string', default: 'whsec_aiopen_r2_test' },
  },
});
const [ORDERS, RIDERS, SECONDS] = [Number(values.orders), Number(values.riders), Number(values.seconds)];
const CAPACITY = 2;
const near = { lat: 12.9 + Math.random() * 0.1, lng: 77.5 + Math.random() * 0.1 };
type Who = { id: string; token: string };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const latencies: Record<string, number[]> = {};
const note = (name: string, ms: number) => (latencies[name] ??= []).push(ms);
let failures = 0;

async function call(name: string, method: string, path: string, who?: Who, body?: string | object, headers: Record<string, string> = {}): Promise<any> {
  const start = performance.now();
  const res = await fetch(values.url + path, {
    method,
    headers: { ...(body && { 'content-type': 'application/json' }), ...(who && { authorization: `Bearer ${who.token}` }), ...headers },
    body: typeof body === 'object' ? JSON.stringify(body) : body,
  });
  const json = await res.json();
  note(name, performance.now() - start);
  if (!res.ok) {
    failures++;
    if (failures <= 5) console.log('unexpected response', name, res.status, JSON.stringify(json));
  }
  return json;
}

const actors = await call('actors', 'POST', '/api/eval/actors', undefined, { riders: RIDERS, restaurants: 5, customers: 20, near, rider_capacity: CAPACITY });
const readyAt = new Map<string, number>();
const assignedTo = new Map<string, string>();
const delivered = new Set<string>();
const problems: string[] = [];
let trackEvents = 0;
let finished = false;

async function rider(me: Who) {
  const pos = { lat: near.lat + (Math.random() - 0.5) * 0.05, lng: near.lng + (Math.random() - 0.5) * 0.05 };
  let carrying = 0;
  const trips: Promise<void>[] = [];

  const trip = async (orderId: string) => {
    await sleep(2_000 + Math.random() * 3_000);
    await call('status', 'POST', `/api/orders/${orderId}/status`, me, { status: 'PICKED_UP' });
    await sleep(2_000 + Math.random() * 3_000);
    carrying--; // the server frees the slot when it commits, just before we hear back
    await call('status', 'POST', `/api/orders/${orderId}/status`, me, { status: 'DELIVERED' });
    delivered.add(orderId);
  };

  await sleep(Math.random() * 1_000);
  for (let tick = 0; !finished; tick++) {
    if (tick % 5 === 0) {
      pos.lat += (Math.random() - 0.5) * 0.002;
      pos.lng += (Math.random() - 0.5) * 0.002;
      await call('ping', 'POST', `/api/riders/${me.id}/location`, me, pos);
    }
    const { offers = [] } = await call('offers', 'GET', `/api/riders/${me.id}/offers`, me);
    for (const offer of offers) {
      if (!readyAt.has(offer.order_id)) continue; // someone else's order on a shared server
      if (Math.random() < 0.05) {
        await call('decline', 'POST', `/api/riders/${me.id}/offers/${offer.offer_id}/decline`, me);
        continue;
      }
      const res = await call('accept', 'POST', `/api/riders/${me.id}/offers/${offer.offer_id}/accept`, me);
      if (!res.accepted) continue;
      const other = assignedTo.get(offer.order_id);
      if (other) problems.push(`order ${offer.order_id} went to both ${other} and ${me.id}`);
      assignedTo.set(offer.order_id, me.id);
      note('ready to accepted', performance.now() - readyAt.get(offer.order_id)!);
      if (++carrying > CAPACITY) problems.push(`rider ${me.id} carried ${carrying}`);
      trips.push(trip(offer.order_id));
    }
    await sleep(1_000);
  }
  await Promise.all(trips);
}

async function follow(customer: Who, orderId: string) {
  const res = await fetch(`${values.url}/api/orders/${orderId}/track`, { headers: { authorization: `Bearer ${customer.token}` } });
  for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) trackEvents += chunk.split('event: ').length - 1;
}

const streams: Promise<void>[] = [];
async function order(i: number) {
  await sleep((i / ORDERS) * SECONDS * 1_000);
  const customer = actors.customers[i % actors.customers.length];
  const restaurant = actors.restaurants[i % actors.restaurants.length];
  const o = await call('create order', 'POST', '/api/orders', customer, {
    restaurant_id: restaurant.id,
    items: [{ name: 'Masala dosa', quantity: 1 + (i % 3), price: 90 }],
    drop: { lat: near.lat + (Math.random() - 0.5) * 0.04, lng: near.lng + (Math.random() - 0.5) * 0.04 },
  }, { 'idempotency-key': `sim-${i}` });
  if (i % 10 === 0) streams.push(follow(customer, o.id));
  const raw = JSON.stringify({ id: `evt_${o.id}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', values.secret).update(`${t}.${raw}`).digest('hex');
  await call('webhook', 'POST', '/api/payments/webhook', undefined, raw, { 'x-signature': `t=${t},v1=${v1}` });
  await call('status', 'POST', `/api/orders/${o.id}/status`, restaurant, { status: 'ACCEPTED' });
  readyAt.set(o.id, performance.now()); // before the call: the offer can arrive before the response does
  await call('status', 'POST', `/api/orders/${o.id}/status`, restaurant, { status: 'READY' });
}

console.log(`${ORDERS} orders over ${SECONDS} s, ${RIDERS} moving riders, ${values.url}`);
const started = performance.now();
const fleet = actors.riders.map(rider);
await Promise.all(Array.from({ length: ORDERS }, (_, i) => order(i)));
const deadline = performance.now() + 90_000;
while (delivered.size < ORDERS && performance.now() < deadline) await sleep(200);
finished = true;
await Promise.all(fleet);
await Promise.race([Promise.all(streams), sleep(3_000)]);

const pct = (xs: number[], p: number) => Math.round(xs[Math.min(xs.length - 1, Math.floor(xs.length * p))]);
console.table(Object.fromEntries(Object.entries(latencies).map(([name, xs]) => {
  xs.sort((a, b) => a - b);
  return [name, { count: xs.length, 'p50 ms': pct(xs, 0.5), 'p95 ms': pct(xs, 0.95), 'max ms': pct(xs, 1) }];
})));
console.log(`delivered ${delivered.size}/${ORDERS} in ${Math.round((performance.now() - started) / 1000)} s, tracking events ${trackEvents}, unexpected responses ${failures}`);
console.log(problems.length ? problems.join('\n') : 'zero double assignments, zero riders over capacity');
process.exit(problems.length || delivered.size < ORDERS ? 1 : 0);
