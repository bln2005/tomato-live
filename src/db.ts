import pg from 'pg';
import { config } from './config.ts';

pg.types.setTypeParser(20, Number); // bigint: paise and counts stay far below 2^53

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 12 });
pool.on('error', (err) => console.error('idle postgres client error', err.message));

export type Db = pg.Pool | pg.PoolClient;

/** Postgres breaks a deadlock by failing one side. That side can simply run again. */
export async function tx<T>(fn: (db: pg.PoolClient) => Promise<T>, retries = 3): Promise<T> {
  try {
    return await attempt(fn);
  } catch (err) {
    if (retries > 0 && (err as { code?: string }).code === '40P01') return tx(fn, retries - 1);
    throw err;
  }
}

async function attempt<T>(fn: (db: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch((e) => { broken = e; });
    throw err;
  } finally {
    client.release(broken);
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name text NOT NULL,
  email text UNIQUE,
  password_hash text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS restaurants (
  id uuid PRIMARY KEY REFERENCES users(id),
  lat double precision NOT NULL,
  lng double precision NOT NULL
);

-- load = accepted, undelivered orders + offers waiting for an answer.
-- The CHECK makes "more than capacity" impossible to commit, whatever the code does.
CREATE TABLE IF NOT EXISTS riders (
  id uuid PRIMARY KEY REFERENCES users(id),
  capacity int NOT NULL CHECK (capacity BETWEEN 1 AND 10),
  load int NOT NULL DEFAULT 0,
  CONSTRAINT rider_within_capacity CHECK (load BETWEEN 0 AND capacity)
);

CREATE TABLE IF NOT EXISTS orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES users(id),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  rider_id uuid REFERENCES riders(id),
  status text NOT NULL DEFAULT 'PLACED'
    CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status text NOT NULL DEFAULT 'PENDING'
    CHECK (payment_status IN ('PENDING','PAID','FAILED','REFUND_DUE')),
  items jsonb NOT NULL,
  total_paise bigint NOT NULL CHECK (total_paise > 0),
  pickup_lat double precision NOT NULL,
  pickup_lng double precision NOT NULL,
  drop_lat double precision NOT NULL,
  drop_lng double precision NOT NULL,
  drop_estimated boolean NOT NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL,
  placed_at timestamptz NOT NULL DEFAULT now(),
  promised_at timestamptz NOT NULL,
  accepted_at timestamptz,
  ready_at timestamptz,
  assigned_at timestamptz,
  picked_up_at timestamptz,
  delivered_at timestamptz,
  cancelled_at timestamptz,
  UNIQUE (customer_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS orders_customer ON orders (customer_id, placed_at DESC);
CREATE INDEX IF NOT EXISTS orders_rider_active ON orders (rider_id) WHERE status IN ('READY','PICKED_UP');
CREATE INDEX IF NOT EXISTS orders_waiting ON orders (ready_at) WHERE status = 'READY' AND rider_id IS NULL;
CREATE INDEX IF NOT EXISTS orders_placed ON orders (placed_at);

CREATE TABLE IF NOT EXISTS offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id),
  rider_id uuid NOT NULL REFERENCES riders(id),
  status text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING','ACCEPTED','DECLINED','EXPIRED','REVOKED')),
  distance_m int NOT NULL,
  batched boolean NOT NULL DEFAULT false,
  surge numeric(3,2) NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  responded_at timestamptz
);
-- At most one live offer per order: this index alone rules out two riders on one order.
CREATE UNIQUE INDEX IF NOT EXISTS one_live_offer_per_order ON offers (order_id) WHERE status IN ('PENDING','ACCEPTED');
CREATE INDEX IF NOT EXISTS offers_rider_pending ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_order ON offers (order_id, created_at);

-- The dispatch queue. It lives in Postgres so a job commits together with the change that caused it.
CREATE TABLE IF NOT EXISTS jobs (
  id bigserial PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('DISPATCH','EXPIRE_OFFER')),
  order_id uuid NOT NULL,
  offer_id uuid,
  run_at timestamptz NOT NULL DEFAULT now(),
  attempts int NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS jobs_due ON jobs (run_at, id);

CREATE TABLE IF NOT EXISTS payment_events (
  id text PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id),
  type text NOT NULL,
  amount_paise bigint,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS order_events (
  id bigserial PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id),
  type text NOT NULL,
  actor_id uuid,
  data jsonb NOT NULL DEFAULT '{}',
  at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS order_events_order ON order_events (order_id, id);
`;

export async function migrate() {
  await tx(async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(727274)'); // instances booting together take turns
    await db.query(SCHEMA);
  });
}
