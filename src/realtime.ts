import { Redis } from 'ioredis';
import { config } from './config.ts';

const options = { maxRetriesPerRequest: 3 };
export const redis = new Redis(config.redisUrl, options);
const subscriber = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
for (const client of [redis, subscriber]) client.on('error', (err) => console.error('redis error', err.message));

type Listener = (message: any) => void;
const listeners = new Map<string, Set<Listener>>();

subscriber.on('message', (channel: string, payload: string) => {
  const message = JSON.parse(payload);
  for (const listener of listeners.get(channel) ?? []) listener(message);
});

/** One Redis connection serves every tracking client on this instance. */
export async function subscribe(channel: string, listener: Listener): Promise<() => void> {
  let set = listeners.get(channel);
  if (!set) listeners.set(channel, (set = new Set()));
  set.add(listener);
  // Always sent, even for a known channel, so awaiting it means "subscribed from here on".
  await subscriber.subscribe(channel);
  return () => {
    set.delete(listener);
    if (set.size === 0 && listeners.get(channel) === set) {
      listeners.delete(channel);
      subscriber.unsubscribe(channel).catch(() => {});
    }
  };
}

export const orderChannel = (id: string) => `order:${id}`;
export const riderChannel = (id: string) => `rider:${id}`;

/** Called after commit. A lost message is repaired by the gateway's periodic snapshot. */
export async function announceOrder(orderId: string, type: string) {
  await redis.publish(orderChannel(orderId), JSON.stringify({ type })).catch(() => {});
}

export async function closeRealtime() {
  redis.disconnect();
  subscriber.disconnect();
}

/** Fixed-window limit shared by all instances. */
export async function hitLimit(key: string, limit: number, windowS: number) {
  const bucket = `rl:${key}:${Math.floor(Date.now() / 1000 / windowS)}`;
  const res = await redis.multi().incr(bucket).expire(bucket, windowS).exec();
  const used = Number(res?.[0]?.[1] ?? 0);
  return { allowed: used <= limit, limit, remaining: Math.max(0, limit - used), windowS };
}
