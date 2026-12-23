import { config } from './config.ts';
import type { Point } from './geo.ts';
import { redis, riderChannel } from './realtime.ts';

// riders:geo   GEO set of online riders only, so nearest-rider searches never wade through stale ones
// riders:seen  sorted set rider -> last ping in ms, for offline detection
const GEO = 'riders:geo';
const SEEN = 'riders:seen';

export type RiderPosition = Point & { online: boolean; updated_at: string };

const PINGS_PER_10S = 100;

/** One round trip, constant memory per rider, and Postgres is never touched. False means the rider is flooding us. */
export async function recordPing(riderId: string, p: Point): Promise<boolean> {
  const at = Date.now();
  const window = `rl:ping:${riderId}:${Math.floor(at / 10_000)}`;
  const res = await redis.pipeline()
    .geoadd(GEO, p.lng, p.lat, riderId)
    .zadd(SEEN, at, riderId)
    .publish(riderChannel(riderId), JSON.stringify({ lat: p.lat, lng: p.lng, online: true, updated_at: new Date(at).toISOString() }))
    .incr(window)
    .expire(window, 20)
    .exec();
  const failed = res?.find(([err]) => err);
  if (failed) throw failed[0];
  return Number(res?.[3]?.[1]) <= PINGS_PER_10S;
}

export async function riderPosition(riderId: string): Promise<RiderPosition | null> {
  const [[, pos], [, seen]] = (await redis.pipeline().geopos(GEO, riderId).zscore(SEEN, riderId).exec()) as any;
  if (!pos?.[0] || !seen) return null;
  return {
    lng: Number(pos[0][0]),
    lat: Number(pos[0][1]),
    online: Number(seen) >= Date.now() - config.riderOfflineMs,
    updated_at: new Date(Number(seen)).toISOString(),
  };
}

/** Online riders around a point, nearest first. */
export async function nearestRiders(p: Point, radiusM: number, limit = 300): Promise<{ id: string; distanceM: number }[]> {
  const found = (await redis.call(
    'GEOSEARCH', GEO, 'FROMLONLAT', p.lng, p.lat, 'BYRADIUS', radiusM, 'm', 'ASC', 'COUNT', limit, 'WITHDIST',
  )) as [string, string][];
  if (found.length === 0) return [];
  const seen = await redis.zmscore(SEEN, ...found.map(([id]) => id));
  const cutoff = Date.now() - config.riderOfflineMs;
  return found
    .filter((_, i) => Number(seen[i] ?? 0) >= cutoff)
    .map(([id, d]) => ({ id, distanceM: Number(d) }));
}

export const onlineCount = () => redis.zcount(SEEN, Date.now() - config.riderOfflineMs, '+inf');

// Atomic, so a ping that lands during the sweep is not thrown away.
const SWEEP = `
local stale = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', '(' .. ARGV[1], 'LIMIT', 0, 1000)
for _, id in ipairs(stale) do
  redis.call('ZREM', KEYS[1], id)
  redis.call('ZREM', KEYS[2], id)
end
return stale`;

/** Drops riders silent for 60 s and tells anyone tracking them. */
export async function sweepOffline(): Promise<number> {
  const stale = (await redis.eval(SWEEP, 2, GEO, SEEN, Date.now() - config.riderOfflineMs)) as string[];
  await Promise.all(stale.map((id) => redis.publish(riderChannel(id), JSON.stringify({ online: false }))));
  return stale.length;
}
