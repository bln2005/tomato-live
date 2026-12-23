import { createHash } from 'node:crypto';
import type { Actor, Role } from './auth.ts';
import { type Db, pool, tx } from './db.ts';
import { badRequest, conflict, forbidden, notFound } from './errors.ts';
import { etaSeconds, promiseSeconds } from './eta.ts';
import type { Point } from './geo.ts';
import { type RiderPosition, riderPosition } from './locations.ts';
import { announceOrder } from './realtime.ts';

export type Status = 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED';
export const STATUSES: Status[] = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'];

export type Item = { name: string; quantity: number; price: number };
export type OrderRow = {
  id: string; customer_id: string; restaurant_id: string; rider_id: string | null;
  status: Status; payment_status: 'PENDING' | 'PAID' | 'FAILED' | 'REFUND_DUE';
  items: Item[]; total_paise: number;
  pickup_lat: number; pickup_lng: number; drop_lat: number; drop_lng: number; drop_estimated: boolean;
  request_hash: string; placed_at: Date; promised_at: Date;
  accepted_at: Date | null; ready_at: Date | null; assigned_at: Date | null;
  picked_up_at: Date | null; delivered_at: Date | null; cancelled_at: Date | null;
};

/** The whole state machine: from -> to -> who may do it. Anything missing is illegal. */
export const TRANSITIONS: Record<Status, Partial<Record<Status, Role[]>>> = {
  PLACED: { ACCEPTED: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  ACCEPTED: { READY: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  READY: { PICKED_UP: ['rider', 'admin'], CANCELLED: ['restaurant', 'admin'] },
  PICKED_UP: { DELIVERED: ['rider', 'admin'] },
  DELIVERED: {},
  CANCELLED: {},
};

const STAMP: Partial<Record<Status, string>> = {
  ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at',
};

export async function logEvent(db: Db, orderId: string, type: string, actorId: string | null, data: object = {}) {
  await db.query('INSERT INTO order_events (order_id, type, actor_id, data) VALUES ($1,$2,$3,$4)', [orderId, type, actorId, data]);
}

export function assertCanView(actor: Actor, o: OrderRow) {
  const allowed = actor.role === 'admin' || [o.customer_id, o.restaurant_id, o.rider_id].includes(actor.id);
  if (!allowed) throw forbidden('This order belongs to someone else');
}

export async function getOrder(id: string, db: Db = pool, lock = false): Promise<OrderRow> {
  const { rows } = await db.query(`SELECT * FROM orders WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`, [id]);
  if (!rows[0]) throw notFound('Order');
  return rows[0];
}

export async function getOrderFor(actor: Actor, id: string): Promise<OrderRow> {
  const order = await getOrder(id);
  assertCanView(actor, order);
  return order;
}

export async function createOrder(
  customer: Actor,
  key: string,
  input: { restaurant_id: string; items: Item[]; drop?: Point },
): Promise<{ order: OrderRow; replayed: boolean }> {
  const hash = createHash('sha256').update(JSON.stringify([input.restaurant_id, input.items, input.drop ?? null])).digest('hex');
  const totalPaise = input.items.reduce((sum, i) => sum + Math.round(i.price * 100) * i.quantity, 0);
  if (totalPaise <= 0) throw badRequest('The order total must be more than zero');

  return tx(async (db) => {
    const { rows: [restaurant] } = await db.query('SELECT lat, lng FROM restaurants WHERE id = $1', [input.restaurant_id]);
    if (!restaurant) throw notFound('Restaurant');
    // Without an address, assume a point about 1.5 km away and say so with drop_estimated.
    const drop = input.drop ?? { lat: Math.min(85, restaurant.lat + 0.01), lng: Math.min(180, restaurant.lng + 0.01) };
    // Concurrent duplicates block here on the unique index until the first commits, then insert nothing.
    const { rows: [created] } = await db.query(
      `INSERT INTO orders (customer_id, restaurant_id, items, total_paise, pickup_lat, pickup_lng, drop_lat, drop_lng,
                           drop_estimated, idempotency_key, request_hash, promised_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, now() + make_interval(secs => $12))
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING *`,
      [customer.id, input.restaurant_id, JSON.stringify(input.items), totalPaise, restaurant.lat, restaurant.lng,
        drop.lat, drop.lng, !input.drop, key, hash, promiseSeconds(restaurant, drop)],
    );
    if (created) {
      await logEvent(db, created.id, 'PLACED', customer.id);
      return { order: created, replayed: false };
    }
    const { rows: [existing] } = await db.query(
      'SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2', [customer.id, key]);
    if (existing.request_hash !== hash) {
      throw conflict('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different order');
    }
    return { order: existing, replayed: true };
  });
}

/** Frees one slot on a rider and wakes the orders that have waited longest for one. */
export async function releaseSlot(db: Db, riderId: string) {
  await db.query('UPDATE riders SET load = load - 1 WHERE id = $1', [riderId]);
  await db.query(
    `UPDATE jobs SET run_at = now() WHERE id IN (
       SELECT id FROM jobs WHERE kind = 'DISPATCH' AND run_at > now() ORDER BY id LIMIT 2 FOR UPDATE SKIP LOCKED)`);
  await db.query("NOTIFY dispatch");
}

export async function enqueueDispatch(db: Db, orderId: string) {
  await db.query("INSERT INTO jobs (kind, order_id) VALUES ('DISPATCH', $1)", [orderId]);
  await db.query('NOTIFY dispatch'); // delivered on commit, never before
}

export async function changeStatus(actor: Actor, orderId: string, to: Status): Promise<OrderRow> {
  const updated = await tx(async (db) => {
    const order = await getOrder(orderId, db, true); // the row lock serialises every change to one order
    assertCanView(actor, order);
    const roles = TRANSITIONS[order.status][to];
    if (!roles) {
      throw conflict('ILLEGAL_TRANSITION', `An order cannot go from ${order.status} to ${to}`, {
        from: order.status, to, allowed: Object.keys(TRANSITIONS[order.status]),
      });
    }
    if (!roles.includes(actor.role)) throw forbidden(`A ${actor.role} cannot move an order from ${order.status} to ${to}`);
    if (to === 'ACCEPTED' && order.payment_status !== 'PAID') {
      throw conflict('PAYMENT_REQUIRED', 'The order can be accepted only after its payment succeeds');
    }
    if (to === 'PICKED_UP' && !order.rider_id) throw conflict('NO_RIDER', 'No rider has accepted this order yet');

    const refund = to === 'CANCELLED' && order.payment_status === 'PAID';
    const { rows: [next] } = await db.query(
      `UPDATE orders SET status = $2, ${STAMP[to]} = now(), payment_status = CASE WHEN $3 THEN 'REFUND_DUE' ELSE payment_status END
       WHERE id = $1 RETURNING *`, [orderId, to, refund]);
    await logEvent(db, orderId, to, actor.id, { from: order.status, by: actor.role });

    if (to === 'READY') await enqueueDispatch(db, orderId);
    if (to === 'DELIVERED' && order.rider_id) await releaseSlot(db, order.rider_id);
    if (to === 'CANCELLED') {
      const { rows: [offer] } = await db.query(
        `UPDATE offers SET status = 'REVOKED', responded_at = now()
         WHERE order_id = $1 AND status IN ('PENDING','ACCEPTED') RETURNING rider_id`, [orderId]);
      if (offer) await releaseSlot(db, offer.rider_id);
    }
    return next as OrderRow;
  });
  await announceOrder(orderId, 'status');
  return updated;
}

export function present(o: OrderRow, rider: RiderPosition | null = null) {
  const eta = etaSeconds(o, rider?.online ? rider : null);
  return {
    id: o.id,
    status: o.status,
    total: o.total_paise / 100,
    currency: 'INR',
    payment_status: o.payment_status,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    items: o.items,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    drop: { lat: o.drop_lat, lng: o.drop_lng },
    drop_estimated: o.drop_estimated,
    rider_location: o.rider_id ? rider : null,
    eta_seconds: eta,
    eta_at: eta === null ? null : new Date(Date.now() + eta * 1000).toISOString(),
    promised_at: o.promised_at,
    placed_at: o.placed_at,
    accepted_at: o.accepted_at,
    ready_at: o.ready_at,
    assigned_at: o.assigned_at,
    picked_up_at: o.picked_up_at,
    delivered_at: o.delivered_at,
    cancelled_at: o.cancelled_at,
  };
}

/** Riders are only shown while they carry the order, not after. */
export const presentLive = async (o: OrderRow) =>
  present(o, o.rider_id && (o.status === 'READY' || o.status === 'PICKED_UP') ? await riderPosition(o.rider_id) : null);
