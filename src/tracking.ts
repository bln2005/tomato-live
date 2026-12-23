import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Actor } from './auth.ts';
import { getOrder, getOrderFor, type OrderRow, present } from './orders.ts';
import { distanceM } from './geo.ts';
import { dropOf, pickupOf } from './eta.ts';
import { type RiderPosition, riderPosition } from './locations.ts';
import { orderChannel, riderChannel, subscribe } from './realtime.ts';

const SNAPSHOT_MS = 15_000;

/** Every event carries the full picture, so a client that reconnects has missed nothing. */
function frame(event: string, o: OrderRow, rider: RiderPosition | null) {
  const v = present(o, rider);
  const data = {
    type: event,
    order_id: o.id,
    status: o.status,
    payment_status: o.payment_status,
    rider: o.rider_id ? { id: o.rider_id, ...v.rider_location } : null,
    location: v.rider_location ? { lat: v.rider_location.lat, lng: v.rider_location.lng } : null,
    distance_m: v.rider_location ? Math.round(distanceM(v.rider_location, o.status === 'PICKED_UP' ? dropOf(o) : pickupOf(o))) : null,
    eta_seconds: v.eta_seconds,
    eta_minutes: v.eta_seconds === null ? null : Math.ceil(v.eta_seconds / 60),
    eta_at: v.eta_at,
    at: new Date().toISOString(),
  };
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export async function trackOrder(actor: Actor, orderId: string, req: FastifyRequest, reply: FastifyReply) {
  let order = await getOrderFor(actor, orderId); // errors still go out as normal JSON
  let rider: RiderPosition | null = null;
  let stopRider: (() => void) | undefined;
  let watching: string | null = null;
  let closed = false;

  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'Access-Control-Allow-Origin': '*',
  });
  res.write('retry: 3000\n\n');

  const send = (event: string) => {
    // A slow client skips location frames instead of growing a buffer here. The next one is newer anyway.
    if (closed || (event === 'location' && res.writableNeedDrain)) return;
    res.write(frame(event, order, rider));
  };

  const refresh = async (event: string) => {
    if (closed) return;
    order = await getOrder(orderId);
    const active = order.status === 'READY' || order.status === 'PICKED_UP' ? order.rider_id : null;
    if (active !== watching) {
      stopRider?.();
      stopRider = undefined;
      watching = active;
      if (active) {
        const stop = await subscribe(riderChannel(active), (ping) => {
          if (watching !== active) return;
          rider = ping.online === false ? rider && { ...rider, online: false } : ping;
          send(ping.online === false ? 'rider_offline' : 'location');
        });
        if (closed) return stop();
        stopRider = stop;
      }
    }
    rider = active ? await riderPosition(active) : null;
    send(event);
    if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
      res.write('event: end\ndata: {}\n\n');
      res.end();
    }
  };

  // One at a time and in order, so an older read can never overwrite a newer status.
  let queue = Promise.resolve();
  const enqueue = (event: string) => {
    queue = queue.then(() => refresh(event)).catch((err) => req.log.error(err, 'tracking refresh failed'));
    return queue;
  };

  const stopOrder = await subscribe(orderChannel(orderId), (m) => void enqueue(m.type));
  const timer = setInterval(() => void enqueue('snapshot'), SNAPSHOT_MS);
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    stopOrder();
    stopRider?.();
  };
  res.on('close', cleanup);
  if (res.destroyed) return cleanup();
  await enqueue('snapshot'); // after subscribing, so nothing falls between the two
}
