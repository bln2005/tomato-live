import { pool } from './db.ts';
import { dropOf, etaSeconds, pickupOf } from './eta.ts';
import { travelS } from './geo.ts';
import { type RiderPosition, riderPosition } from './locations.ts';
import type { OrderRow } from './orders.ts';

export const REASONS = {
  AWAITING_PAYMENT: 'the payment has not gone through yet',
  RESTAURANT_SLOW_TO_ACCEPT: 'the restaurant took longer than usual to accept the order',
  KITCHEN_DELAY: 'the kitchen needed longer than usual to prepare the food',
  NO_RIDER_AVAILABLE: 'no rider was free near the restaurant',
  RIDERS_NOT_RESPONDING: 'riders who were offered the order did not take it',
  RIDER_SLOW_TO_PICK_UP: 'the rider needed longer than usual to collect the food',
  SLOW_TRANSIT: 'the trip to you is taking longer than usual',
  RIDER_OFFLINE: "we have lost contact with the rider's phone",
} as const;
export type Reason = keyof typeof REASONS;

export type Diagnosis = {
  late: boolean;
  minutes_late: number;
  primary_reason: Reason | null;
  reasons: { reason: Reason; minutes_over: number }[];
  unanswered_offers: number;
};

/** Compares how long each stage took with what it should take. Pure, so every label can be traced to timestamps. */
export function diagnose(o: OrderRow, unanswered: number, rider: RiderPosition | null, now = Date.now()): Diagnosis {
  const over = (from: Date | null, to: Date | null, allowedS: number) => {
    if (!from) return 0;
    const end = to ?? o.cancelled_at ?? o.delivered_at;
    return ((end?.getTime() ?? now) - from.getTime()) / 1000 - allowedS;
  };
  const found: [Reason, number][] = [
    [o.payment_status === 'PAID' || o.accepted_at ? 'RESTAURANT_SLOW_TO_ACCEPT' : 'AWAITING_PAYMENT', over(o.placed_at, o.accepted_at, 5 * 60)],
    ['KITCHEN_DELAY', over(o.accepted_at, o.ready_at, 15 * 60)],
    [unanswered > 0 ? 'RIDERS_NOT_RESPONDING' : 'NO_RIDER_AVAILABLE', over(o.ready_at, o.assigned_at, 2 * 60)],
    ['RIDER_SLOW_TO_PICK_UP', over(o.assigned_at, o.picked_up_at, 10 * 60)],
    ['SLOW_TRANSIT', over(o.picked_up_at, o.delivered_at, travelS(pickupOf(o), dropOf(o)) * 1.5 + 180)],
  ];
  const active = o.rider_id && (o.status === 'READY' || o.status === 'PICKED_UP');
  if (active && !rider?.online) found.push(['RIDER_OFFLINE', 1]);

  const reasons = found
    .filter(([, s]) => s > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([reason, s]) => ({ reason, minutes_over: Math.ceil(s / 60) }));
  const eta = etaSeconds(o, rider?.online ? rider : null);
  const arrival = o.delivered_at?.getTime() ?? (eta === null ? null : now + eta * 1000);
  const lateMs = arrival === null ? 0 : arrival - o.promised_at.getTime();
  return {
    late: lateMs > 0,
    minutes_late: lateMs > 0 ? Math.ceil(lateMs / 60_000) : 0,
    primary_reason: reasons[0]?.reason ?? null,
    reasons,
    unanswered_offers: unanswered,
  };
}

export async function diagnoseOrder(o: OrderRow): Promise<Diagnosis> {
  const { rows: [{ n }] } = await pool.query(
    "SELECT count(*) AS n FROM offers WHERE order_id = $1 AND status IN ('EXPIRED','DECLINED')", [o.id]);
  return diagnose(o, n, o.rider_id ? await riderPosition(o.rider_id) : null);
}

/** Delay reasons across recent orders, for the operations team. */
export async function delayReport(hours: number) {
  const { rows } = await pool.query(
    `SELECT o.*, (SELECT count(*) FROM offers f WHERE f.order_id = o.id AND f.status IN ('EXPIRED','DECLINED')) AS unanswered
       FROM orders o WHERE placed_at > now() - make_interval(hours => $1) ORDER BY placed_at DESC LIMIT 1000`, [hours]);
  const byReason: Partial<Record<Reason, number>> = {};
  const orders = [];
  for (const row of rows) {
    const active = row.rider_id && (row.status === 'READY' || row.status === 'PICKED_UP');
    const d = diagnose(row, row.unanswered, active ? await riderPosition(row.rider_id) : null);
    if (!d.primary_reason) continue;
    byReason[d.primary_reason] = (byReason[d.primary_reason] ?? 0) + 1;
    if (orders.length < 100) orders.push({ order_id: row.id, status: row.status, ...d });
  }
  return { window_hours: hours, orders_checked: rows.length, by_reason: byReason, orders };
}
