import { createHmac } from 'node:crypto';
import pg from 'pg';

// Each test file gets its own database and Redis index, so the files can run at the same time.
const PG = process.env.TEST_PG_URL ?? 'postgres://tomato:tomato@localhost:5544';
const REDIS = process.env.TEST_REDIS_URL ?? 'redis://localhost:56379';
const SECRET = 'whsec_aiopen_r2_test';

export type Who = { id: string; token: string };

export async function boot(name: string, redisDb: number, env: Record<string, string> = {}) {
  const admin = new pg.Client({ connectionString: `${PG}/postgres` });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS tomato_test_${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE tomato_test_${name}`);
  await admin.end();
  Object.assign(process.env, {
    DATABASE_URL: `${PG}/tomato_test_${name}`, REDIS_URL: `${REDIS}/${redisDb}`, JWT_SECRET: 'test',
    PAYMENT_WEBHOOK_SECRET: SECRET, EVAL_HOOKS_ENABLED: 'true', MOCK_PAYMENTS_ENABLED: 'true',
    ADMIN_EMAIL: 'admin@test.local', ADMIN_PASSWORD: 'admin-password', ANTHROPIC_API_KEY: '', ...env,
  });

  const { migrate, pool } = await import('../src/db.ts');
  const { redis, closeRealtime } = await import('../src/realtime.ts');
  const { seedAdmin } = await import('../src/auth.ts');
  const { startWorker } = await import('../src/dispatch.ts');
  const { buildApp } = await import('../src/app.ts');
  await redis.flushdb();
  await migrate();
  await seedAdmin();
  const stopWorkers = [startWorker(), startWorker()]; // two, to prove they can share the queue
  const app = await buildApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;

  async function call(method: string, path: string, who?: Who | null, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(body !== undefined && { 'content-type': 'application/json' }),
        ...(who && { authorization: `Bearer ${who.token}` }), ...headers,
      },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    return { status: res.status, headers: res.headers, body: (await res.json()) as any };
  }

  const signature = (raw: string, t = Math.floor(Date.now() / 1000), secret = SECRET) =>
    `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}`;
  const webhook = (event: object, header?: string) => {
    const raw = JSON.stringify(event);
    return call('POST', '/api/payments/webhook', null, raw, { 'x-signature': header ?? signature(raw) });
  };
  const actors = async (riders: number, near = { lat: 12.97, lng: 77.59 }, capacity = 2) =>
    (await call('POST', '/api/eval/actors', null, { riders, restaurants: 1, customers: 1, near, rider_capacity: capacity })).body as
      { riders: Who[]; restaurants: Who[]; customers: Who[] };

  let n = 0;
  const place = async (customer: Who, restaurant: Who, drop?: object) =>
    (await call('POST', '/api/orders', customer, { restaurant_id: restaurant.id, items: [{ name: 'Dosa', quantity: 2, price: 80 }], drop },
      { 'idempotency-key': `k${++n}` })).body;
  const setStatus = (who: Who, id: string, status: string) => call('POST', `/api/orders/${id}/status`, who, { status });
  const pay = (o: any, id = `evt_${o.id}`) => webhook({ id, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
  const readyOrder = async (customer: Who, restaurant: Who, drop?: object) => {
    const o = await place(customer, restaurant, drop);
    await pay(o);
    await setStatus(restaurant, o.id, 'ACCEPTED');
    await setStatus(restaurant, o.id, 'READY');
    return o;
  };
  const ping = (r: Who, lat: number, lng: number) => call('POST', `/api/riders/${r.id}/location`, r, { lat, lng });
  const offers = async (r: Who) => (await call('GET', `/api/riders/${r.id}/offers`, r)).body.offers as any[];
  const accept = (r: Who, offerId: string) => call('POST', `/api/riders/${r.id}/offers/${offerId}/accept`, r);

  async function until<T>(what: string, fn: () => Promise<T | undefined | false>, ms = 8_000): Promise<T> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = await fn();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  async function close() {
    app.server.closeAllConnections();
    await app.close();
    await Promise.all(stopWorkers.map((stop) => stop()));
    await closeRealtime();
    await pool.end();
  }
  return { base, call, signature, webhook, actors, place, setStatus, pay, readyOrder, ping, offers, accept, until, close, pool };
}
