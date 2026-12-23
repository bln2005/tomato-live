import { type Point, travelS } from './geo.ts';
import type { OrderRow } from './orders.ts';

const ACCEPT_S = 2 * 60;
const PREP_S = 12 * 60;
const FIND_RIDER_S = 4 * 60;
const HANDOVER_S = 90;

const since = (d: Date | null) => (d ? (Date.now() - d.getTime()) / 1000 : 0);
/** A stage that overruns still needs a little longer; it never counts below a minute. */
const left = (expected: number, elapsed: number) => Math.max(60, expected - elapsed);

export const pickupOf = (o: OrderRow): Point => ({ lat: o.pickup_lat, lng: o.pickup_lng });
export const dropOf = (o: OrderRow): Point => ({ lat: o.drop_lat, lng: o.drop_lng });

/** Seconds until the food arrives, or null once there is nothing to wait for. */
export function etaSeconds(o: OrderRow, rider: Point | null): number | null {
  if (o.status === 'DELIVERED' || o.status === 'CANCELLED') return null;
  const lastLeg = travelS(pickupOf(o), dropOf(o));
  if (o.status === 'PICKED_UP') return Math.round(rider ? travelS(rider, dropOf(o)) : left(lastLeg, since(o.picked_up_at)));
  const fetch = (rider ? travelS(rider, pickupOf(o)) : FIND_RIDER_S) + HANDOVER_S;
  if (o.status === 'READY') return Math.round(fetch + lastLeg);
  const kitchen = o.status === 'ACCEPTED' ? left(PREP_S, since(o.accepted_at)) : left(ACCEPT_S, since(o.placed_at)) + PREP_S;
  return Math.round(kitchen + fetch + lastLeg);
}

/** The time promised to the customer at checkout: the first estimate plus a 10 minute margin. */
export const promiseSeconds = (pickup: Point, drop: Point) =>
  Math.round(ACCEPT_S + PREP_S + FIND_RIDER_S + HANDOVER_S + travelS(pickup, drop) + 600);
