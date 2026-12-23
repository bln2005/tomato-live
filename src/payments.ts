import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from './config.ts';
import { tx } from './db.ts';
import { AppError, badRequest } from './errors.ts';
import { getOrder, logEvent } from './orders.ts';
import { announceOrder } from './realtime.ts';

const hmac = (t: string, raw: Buffer) => createHmac('sha256', config.webhookSecret).update(`${t}.`).update(raw).digest();

export const sign = (raw: string, t = Math.floor(Date.now() / 1000)) =>
  `t=${t},v1=${hmac(String(t), Buffer.from(raw)).toString('hex')}`;

const rejected = (message: string) => new AppError(401, 'INVALID_SIGNATURE', message);

/** Checks the exact bytes received. Re-serialised JSON would not match the provider's signature. */
export function verifySignature(header: string | undefined, raw: Buffer) {
  if (!header) throw rejected('X-Signature is missing');
  const parts = header.split(',').map((p) => p.trim().split('='));
  const t = parts.find(([k]) => k === 't')?.[1];
  const signatures = parts.filter(([k]) => k === 'v1').map(([, v]) => v ?? '');
  if (!t || !/^\d{1,12}$/.test(t) || signatures.length === 0) throw rejected('X-Signature is malformed');
  const expected = hmac(t, raw);
  const genuine = signatures.some((s) => /^[0-9a-f]{64}$/i.test(s) && timingSafeEqual(Buffer.from(s, 'hex'), expected));
  if (!genuine) throw rejected('The signature does not match');
  if (Math.abs(Date.now() / 1000 - Number(t)) > config.webhookToleranceS) throw rejected('The signature timestamp is too old');
}

export type PaymentEvent = { id: string; type: string; data: { order_id: string; amount?: number } };

export async function handlePaymentEvent(event: PaymentEvent) {
  if (event.type !== 'payment.succeeded' && event.type !== 'payment.failed') return { received: true, ignored: true };

  const result = await tx(async (db) => {
    const order = await getOrder(event.data.order_id, db, true);
    const paise = event.data.amount === undefined ? null : Math.round(event.data.amount * 100);
    // The primary key is the replay guard, in the same transaction as the effect.
    const { rowCount } = await db.query(
      'INSERT INTO payment_events (id, order_id, type, amount_paise) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING',
      [event.id, order.id, event.type, paise]);
    if (rowCount === 0) return { received: true, duplicate: true, changed: false };

    if (event.type === 'payment.succeeded' && paise !== order.total_paise) {
      throw badRequest('The amount does not match the order total', { expected: order.total_paise / 100, received: event.data.amount });
    }
    // A late failure never undoes a success, and a second success changes nothing.
    if (order.payment_status === 'PAID' || order.payment_status === 'REFUND_DUE') return { received: true, changed: false };
    const next = event.type === 'payment.failed' ? 'FAILED' : order.status === 'CANCELLED' ? 'REFUND_DUE' : 'PAID';
    await db.query('UPDATE orders SET payment_status = $2 WHERE id = $1', [order.id, next]);
    await logEvent(db, order.id, `PAYMENT_${next}`, null, { event_id: event.id });
    return { received: true, changed: true };
  });
  if (result.changed) await announceOrder(event.data.order_id, 'payment');
  return result;
}
