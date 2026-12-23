import pg from 'pg';
import type { Actor } from './auth.ts';
import { config } from './config.ts';
import { type Db, pool, tx } from './db.ts';
import { conflict, forbidden, notFound } from './errors.ts';
import { dropOf, pickupOf } from './eta.ts';
import { distanceM } from './geo.ts';
import { nearestRiders, sweepOffline } from './locations.ts';
import { enqueueDispatch, getOrder, logEvent, type OrderRow, releaseSlot } from './orders.ts';
import { announceOrder } from './realtime.ts';

// Lock order everywhere: order row, then offer, then rider. That is what keeps this free of deadlocks.

type Job = { id: number; kind: 'DISPATCH' | 'EXPIRE_OFFER'; order_id: string; offer_id: string | null; attempts: number };
type Candidate = { id: string; distanceM: number; batched: boolean };

const SAME_PICKUP_M = 300;
const SAME_AREA_M = 1_500;

/** Orders waiting around this restaurant per free rider slot around it. Above 1 there are not enough riders. */
async function demandRatio(db: Db, order: OrderRow, freeSlots: number) {
  const box = config.radiusM / 111_000;
  const { rows: [{ n }] } = await db.query(
    `SELECT count(*) AS n FROM orders WHERE status = 'READY' AND rider_id IS NULL
       AND pickup_lat BETWEEN $1::float8 - $3::float8 AND $1::float8 + $3::float8
       AND pickup_lng BETWEEN $2::float8 - $3::float8 AND $2::float8 + $3::float8`,
    [order.pickup_lat, order.pickup_lng, box]);
  return n / Math.max(1, freeSlots);
}

async function rankCandidates(db: Db, order: OrderRow, attempts: number) {
  const pickup = pickupOf(order);
  const nearby = await nearestRiders(pickup, config.maxRadiusM);
  if (nearby.length === 0) return { candidates: [] as Candidate[], surge: 1 };

  const { rows } = await db.query(
    `SELECT r.id, r.capacity - r.load AS free, last.at AS last_offer
       FROM riders r
       LEFT JOIN LATERAL (SELECT max(created_at) AS at FROM offers WHERE order_id = $2 AND rider_id = r.id) last ON true
      WHERE r.id = ANY($1::uuid[]) AND r.load < r.capacity`,
    [nearby.map((r) => r.id), order.id]);
  const free = new Map(rows.map((r) => [r.id as string, r]));

  // Surge widens the search at once. Otherwise it widens a little with every fruitless attempt.
  const ratio = await demandRatio(db, order, rows.reduce((sum, r) => sum + r.free, 0));
  const surge = ratio > 1 ? Math.min(2, 1 + (ratio - 1) * 0.25) : 1;
  const radius = surge > 1 ? config.maxRadiusM : Math.min(config.maxRadiusM, config.radiusM * (1 + attempts * 0.25));

  const inReach = nearby.filter((r) => free.has(r.id) && r.distanceM <= radius);
  const fresh = inReach.filter((r) => !free.get(r.id).last_offer);
  const cooled = inReach.filter((r) => {
    const last = free.get(r.id).last_offer;
    return last && Date.now() - last.getTime() > config.offerTtlMs + config.reofferCooldownMs;
  });
  // Everyone gets asked once before anyone is asked twice.
  const candidates: Candidate[] = [...fresh, ...cooled].map((r) => ({ ...r, batched: false }));

  // Batching: someone already collecting here for the same area beats a slightly nearer rider.
  if (candidates.length > 0) {
    const detourM = surge > 1 ? 1_500 : 500;
    const { rows: carrying } = await db.query(
      `SELECT rider_id, pickup_lat, pickup_lng, drop_lat, drop_lng FROM orders WHERE status = 'READY' AND rider_id = ANY($1::uuid[])`,
      [candidates.map((c) => c.id)]);
    const onRoute = new Set(carrying
      .filter((o) => distanceM(pickup, pickupOf(o)) <= SAME_PICKUP_M && distanceM(dropOf(order), dropOf(o)) <= SAME_AREA_M)
      .map((o) => o.rider_id));
    const i = candidates.findIndex((c) => onRoute.has(c.id) && c.distanceM <= candidates[0].distanceM + detourM);
    if (i >= 0) candidates.unshift({ ...candidates.splice(i, 1)[0], batched: true });
  }
  return { candidates, surge };
}

/** Offers a READY order to the best rider. Runs in the worker, never in a request. */
async function dispatchOrder(db: Db, job: Job): Promise<boolean> {
  const order = await getOrder(job.order_id, db, true);
  const live = await db.query("SELECT 1 FROM offers WHERE order_id = $1 AND status IN ('PENDING','ACCEPTED')", [order.id]);
  if (order.status !== 'READY' || order.rider_id || live.rowCount) {
    await db.query('DELETE FROM jobs WHERE id = $1', [job.id]);
    return false;
  }

  const { candidates, surge } = await rankCandidates(db, order, job.attempts);
  for (const rider of candidates) {
    // Reserve the slot first. Under a race the loser matches no row and tries the next rider.
    const reserved = await db.query('UPDATE riders SET load = load + 1 WHERE id = $1 AND load < capacity', [rider.id]);
    if (!reserved.rowCount) continue;
    const { rows: [offer] } = await db.query(
      `INSERT INTO offers (order_id, rider_id, distance_m, batched, surge, expires_at)
       VALUES ($1,$2,$3,$4,$5, clock_timestamp() + make_interval(secs => $6)) RETURNING id, expires_at`,
      [order.id, rider.id, Math.round(rider.distanceM), rider.batched, surge.toFixed(2), config.offerTtlMs / 1000]);
    await db.query("INSERT INTO jobs (kind, order_id, offer_id, run_at) VALUES ('EXPIRE_OFFER',$1,$2,$3)", [order.id, offer.id, offer.expires_at]);
    await db.query('DELETE FROM jobs WHERE id = $1', [job.id]);
    await logEvent(db, order.id, 'OFFERED', rider.id, { offer_id: offer.id, distance_m: Math.round(rider.distanceM), batched: rider.batched, surge });
    return true;
  }

  if (job.attempts === 0) await logEvent(db, order.id, 'NO_RIDER_AVAILABLE', null);
  await db.query(
    `UPDATE jobs SET attempts = attempts + 1, run_at = now() + make_interval(secs => $2) WHERE id = $1`,
    [job.id, job.attempts > 100 ? 30 : Math.min(4, 1 + job.attempts * 0.5)]);
  return false;
}

async function expireOffer(db: Db, job: Job): Promise<boolean> {
  await getOrder(job.order_id, db, true);
  await db.query('DELETE FROM jobs WHERE id = $1', [job.id]);
  const { rows: [offer] } = await db.query(
    `UPDATE offers SET status = 'EXPIRED', responded_at = now() WHERE id = $1 AND status = 'PENDING' RETURNING rider_id`, [job.offer_id]);
  if (!offer) return false; // answered in time
  await logEvent(db, job.order_id, 'OFFER_EXPIRED', offer.rider_id, { offer_id: job.offer_id });
  await enqueueDispatch(db, job.order_id);
  await releaseSlot(db, offer.rider_id);
  return true;
}

/** The rider's answer. The order row lock makes this and the expiry job strictly one after the other. */
export async function acceptOffer(rider: Actor, offerId: string): Promise<OrderRow> {
  const { rows: [ref] } = await pool.query('SELECT order_id, rider_id FROM offers WHERE id = $1', [offerId]);
  if (!ref) throw notFound('Offer');
  if (ref.rider_id !== rider.id) throw forbidden('This offer was made to another rider');

  const result = await tx(async (db) => {
    const order = await getOrder(ref.order_id, db, true);
    const { rows: [offer] } = await db.query(
      'SELECT status, expires_at > clock_timestamp() AS open FROM offers WHERE id = $1 FOR UPDATE', [offerId]);
    if (offer.status === 'ACCEPTED' && order.rider_id === rider.id) return { order, fresh: false }; // a retried request
    if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && !offer.open)) {
      throw conflict('OFFER_EXPIRED', 'This offer expired and the order has moved on to another rider');
    }
    if (offer.status !== 'PENDING') throw conflict('OFFER_CLOSED', `This offer is ${offer.status.toLowerCase()}`);
    if (order.status !== 'READY' || order.rider_id) throw conflict('ORDER_UNAVAILABLE', 'This order no longer needs a rider');

    await db.query("UPDATE offers SET status = 'ACCEPTED', responded_at = now() WHERE id = $1", [offerId]);
    const { rows: [assigned] } = await db.query(
      'UPDATE orders SET rider_id = $2, assigned_at = now() WHERE id = $1 RETURNING *', [order.id, rider.id]);
    await logEvent(db, order.id, 'RIDER_ASSIGNED', rider.id, { offer_id: offerId });
    return { order: assigned as OrderRow, fresh: true };
  });
  if (result.fresh) await announceOrder(result.order.id, 'assigned');
  return result.order;
}

export async function declineOffer(rider: Actor, offerId: string) {
  const { rows: [ref] } = await pool.query('SELECT order_id, rider_id FROM offers WHERE id = $1', [offerId]);
  if (!ref) throw notFound('Offer');
  if (ref.rider_id !== rider.id) throw forbidden('This offer was made to another rider');
  await tx(async (db) => {
    await getOrder(ref.order_id, db, true);
    const { rowCount } = await db.query(
      "UPDATE offers SET status = 'DECLINED', responded_at = now() WHERE id = $1 AND status = 'PENDING'", [offerId]);
    if (!rowCount) throw conflict('OFFER_CLOSED', 'This offer is no longer open');
    await logEvent(db, ref.order_id, 'OFFER_DECLINED', rider.id, { offer_id: offerId });
    await enqueueDispatch(db, ref.order_id);
    await releaseSlot(db, rider.id);
  });
}

export async function openOffers(riderId: string) {
  const { rows } = await pool.query(
    `SELECT f.id AS offer_id, f.order_id, f.expires_at, f.distance_m, f.batched, f.surge::float8 AS surge_multiplier,
            json_build_object('lat', o.pickup_lat, 'lng', o.pickup_lng) AS pickup,
            json_build_object('lat', o.drop_lat, 'lng', o.drop_lng) AS drop
       FROM offers f JOIN orders o ON o.id = f.order_id
      WHERE f.rider_id = $1 AND f.status = 'PENDING' AND f.expires_at > clock_timestamp() ORDER BY f.created_at`, [riderId]);
  return rows;
}

/** Takes one due job. SKIP LOCKED lets any number of workers share the queue without waiting on each other. */
async function runOneJob(): Promise<boolean> {
  let job: Job | undefined;
  let changed = false;
  try {
    await tx(async (db) => {
      const { rows } = await db.query(
        'SELECT * FROM jobs WHERE run_at <= now() ORDER BY run_at, id LIMIT 1 FOR UPDATE SKIP LOCKED');
      job = rows[0];
      if (job) changed = await (job.kind === 'DISPATCH' ? dispatchOrder(db, job) : expireOffer(db, job));
    });
  } catch (err) {
    if (!job) throw err;
    // The transaction rolled back, so the job is still queued. Push it back rather than spin on it.
    console.error('job failed', job.kind, job.order_id, err);
    await pool.query(
      'UPDATE jobs SET attempts = attempts + 1, run_at = now() + make_interval(secs => least(30, 1 + attempts)) WHERE id = $1', [job.id]);
  }
  if (job && changed) await announceOrder(job.order_id, 'dispatch');
  return job !== undefined;
}

/** Starts the worker. NOTIFY wakes it within milliseconds; polling covers timers and lost wake-ups. */
export function startWorker() {
  let running = 0;
  let stopped = false;
  let listener: pg.Client | undefined;
  let retry: NodeJS.Timeout | undefined;

  const loop = async () => {
    running++;
    try {
      while (!stopped && (await runOneJob()));
    } catch (err) {
      console.error('worker error', (err as Error).message);
    } finally {
      running--;
    }
  };
  const pump = () => {
    while (!stopped && running < config.workerConcurrency) void loop();
  };
  const listen = async () => {
    const client = new pg.Client({ connectionString: config.databaseUrl });
    listener = client;
    const reconnect = () => {
      if (stopped || listener !== client) return;
      listener = undefined;
      client.end().catch(() => {});
      retry = setTimeout(listen, 2_000);
    };
    client.on('error', reconnect);
    client.on('end', reconnect);
    client.on('notification', pump);
    try {
      await client.connect();
      await client.query('LISTEN dispatch');
    } catch {
      reconnect();
    }
  };

  void listen();
  const poll = setInterval(() => { if (running === 0) pump(); }, 500);
  const sweep = setInterval(() => sweepOffline().catch((e) => console.error('sweep failed', e.message)), 5_000);

  return async () => {
    stopped = true;
    clearInterval(poll);
    clearInterval(sweep);
    clearTimeout(retry);
    await listener?.end().catch(() => {});
    while (running > 0) await new Promise((r) => setTimeout(r, 10));
  };
}
