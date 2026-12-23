import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { type Actor, authenticate, createEvalActors, login, register, requireRole } from './auth.ts';
import { config } from './config.ts';
import { pool } from './db.ts';
import { delayReport } from './delays.ts';
import { acceptOffer, declineOffer, openOffers } from './dispatch.ts';
import { AppError, badRequest, forbidden, notFound } from './errors.ts';
import type { Point } from './geo.ts';
import { onlineCount, recordPing } from './locations.ts';
import { changeStatus, createOrder, getOrderFor, type Item, presentLive, type Status, STATUSES } from './orders.ts';
import { handlePaymentEvent, type PaymentEvent, sign, verifySignature } from './payments.ts';
import { hitLimit, redis } from './realtime.ts';
import { askSupport } from './support.ts';
import { trackOrder } from './tracking.ts';

declare module 'fastify' {
  interface FastifyRequest { rawBody?: Buffer; actor?: Actor }
}

const uuid = { type: 'string', format: 'uuid' } as const;
const lat = { type: 'number', minimum: -85, maximum: 85 } as const;
const lng = { type: 'number', minimum: -180, maximum: 180 } as const;
const point = { type: 'object', required: ['lat', 'lng'], properties: { lat, lng } } as const;
const idParam = { type: 'object', required: ['id'], properties: { id: uuid } } as const;
const bearer = [{ bearer: [] }];

/** Accepts common spellings from clients and hands the validators one shape. */
function normalisePoint(p: any) {
  if (!p || typeof p !== 'object') return p;
  const { latitude, longitude, lon, ...rest } = p;
  return { ...rest, lat: p.lat ?? latitude, lng: p.lng ?? longitude ?? lon };
}
function normaliseOrder(b: any) {
  if (!b || typeof b !== 'object') return b;
  return {
    restaurant_id: b.restaurant_id ?? b.restaurantId,
    items: Array.isArray(b.items)
      ? b.items.map((i: any) => (i && typeof i === 'object'
        ? {
            name: i.name ?? i.item ?? i.item_id ?? i.menu_item_id ?? i.id,
            quantity: i.quantity ?? i.qty ?? 1,
            price: i.price ?? i.unit_price ?? 100,
          }
        : i))
      : b.items,
    drop: normalisePoint(b.drop ?? b.dropoff ?? b.delivery_location ?? b.delivery ?? b.location) ?? undefined,
  };
}

export async function buildApp(opts: { logger?: boolean } = {}) {
  const app = Fastify({
    logger: opts.logger ? { level: 'warn' } : false,
    trustProxy: true,
    bodyLimit: 256 * 1024,
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false, allErrors: true } },
  });

  // Keep the exact bytes for webhook signatures, and allow an empty body on action endpoints.
  const parseJson = app.getDefaultJsonParser('error', 'error');
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    req.rawBody = body as Buffer;
    if (body.length === 0) return done(null, {});
    parseJson(req, body.toString('utf8'), done);
  });

  app.setErrorHandler((err: any, req, reply) => {
    let status = 500, code = 'INTERNAL_ERROR', message = 'Something went wrong on our side', details: unknown;
    if (err instanceof AppError) ({ status, code, message, details } = err);
    else if (err.validation) {
      status = 400; code = 'VALIDATION_ERROR'; message = 'The request is not valid';
      details = err.validation.map((v: any) => ({
        field: `${err.validationContext}${v.instancePath}${v.params?.missingProperty ? `/${v.params.missingProperty}` : ''}`,
        problem: v.message,
      }));
    } else if (err.statusCode >= 400 && err.statusCode < 500) {
      status = err.statusCode; code = 'BAD_REQUEST'; message = err.message;
    } else req.log.error(err);
    reply.status(status).send({ error: { code, message, ...(details !== undefined && { details }), request_id: req.id } });
  });
  app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'No such route' } }));

  app.addHook('onRequest', async (req, reply) => {
    reply.header('Access-Control-Allow-Origin', '*');
    if (req.method === 'OPTIONS') {
      return reply
        .header('Access-Control-Allow-Headers', 'Authorization, Content-Type, Idempotency-Key, X-Signature')
        .header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        .status(204).send();
    }
    // Before validation, so an anonymous caller gets 401 whatever the body looks like.
    const { schema, url } = req.routeOptions;
    if (schema?.security) req.actor = authenticate(req, url?.endsWith('/track'));
  });

  const limit = async (reply: FastifyReply, key: string, max: number, windowS: number) => {
    const r = await hitLimit(key, max, windowS);
    reply.header('X-RateLimit-Limit', r.limit).header('X-RateLimit-Remaining', r.remaining);
    if (!r.allowed) {
      reply.header('Retry-After', windowS);
      throw new AppError(429, 'RATE_LIMITED', `Too many requests. The limit is ${max} per ${windowS} s`);
    }
  };

  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Tomato Live API',
        version: '1.0.0',
        description: 'Order dispatch and live tracking. Errors always look like `{"error": {"code", "message", "details"?, "request_id"}}`.',
      },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
      tags: ['Auth', 'Orders', 'Riders', 'Payments', 'Support', 'Ops', 'Evaluation'].map((name) => ({ name })),
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });
  await app.register(fastifyStatic, { root: fileURLToPath(new URL('../public', import.meta.url)), serve: false });

  // The API is the product, so the bare link opens its docs. The page is an optional client of the same API.
  app.get('/', { schema: { hide: true } }, async (_req, reply) => reply.redirect('/docs'));
  app.get('/demo', { schema: { hide: true } }, async (_req, reply) => reply.sendFile('index.html'));

  app.get('/health', { schema: { tags: ['Ops'], summary: 'Checks Postgres and Redis' } }, async () => {
    await Promise.all([pool.query('SELECT 1'), redis.ping()]);
    return { ok: true };
  });

  // ---- Auth ----
  app.post('/api/auth/register', {
    schema: {
      tags: ['Auth'], summary: 'Create a customer, restaurant or rider account',
      body: {
        type: 'object', required: ['email', 'password', 'name', 'role'],
        properties: {
          email: { type: 'string', format: 'email', maxLength: 200 },
          password: { type: 'string', minLength: 8, maxLength: 200 },
          name: { type: 'string', minLength: 1, maxLength: 100 },
          role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] },
          location: { ...point, description: 'Required for restaurants' },
          capacity: { type: 'integer', minimum: 1, maximum: 10, description: 'Riders only, default 2' },
        },
      },
    },
  }, async (req, reply) => {
    await limit(reply, `auth:${req.ip}`, 30, 60);
    return reply.status(201).send(await register(req.body as Parameters<typeof register>[0]));
  });

  app.post('/api/auth/login', {
    schema: {
      tags: ['Auth'], summary: 'Get a token',
      body: {
        type: 'object', required: ['email', 'password'],
        properties: { email: { type: 'string', maxLength: 200 }, password: { type: 'string', maxLength: 200 } },
      },
    },
  }, async (req, reply) => {
    await limit(reply, `auth:${req.ip}`, 30, 60);
    const { email, password } = req.body as { email: string; password: string };
    return login(email, password);
  });

  // ---- Orders ----
  app.post('/api/orders', {
    preValidation: async (req) => { req.body = normaliseOrder(req.body); },
    schema: {
      tags: ['Orders'], security: bearer, summary: 'Place an order (customer)',
      description: 'Repeating a request with the same Idempotency-Key returns the first order with status 200 and `Idempotent-Replayed: true`. The same key with a different body is a 409.',
      headers: { type: 'object', properties: { 'idempotency-key': { type: 'string', minLength: 1, maxLength: 200 } } },
      body: {
        type: 'object', required: ['restaurant_id', 'items'],
        properties: {
          restaurant_id: uuid,
          items: {
            type: 'array', minItems: 1, maxItems: 50,
            items: {
              type: 'object', required: ['name'],
              properties: {
                name: { type: 'string', minLength: 1, maxLength: 200 },
                quantity: { type: 'integer', minimum: 1, maximum: 100, default: 1 },
                price: { type: 'number', minimum: 0, maximum: 100_000, default: 100, description: 'Rupees per unit' },
              },
            },
          },
          drop: { ...point, description: 'Delivery point' },
        },
      },
    },
  }, async (req, reply) => {
    const actor = req.actor!;
    requireRole(actor, 'customer');
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || !key.trim()) throw badRequest('The Idempotency-Key header is required');
    await limit(reply, `orders:${actor.id}`, 1_000, 60);
    const { order, replayed } = await createOrder(actor, key, req.body as { restaurant_id: string; items: Item[]; drop?: Point });
    if (replayed) reply.header('Idempotent-Replayed', 'true');
    return reply.status(replayed ? 200 : 201).send(await presentLive(order));
  });

  app.get('/api/orders/:id', {
    schema: { tags: ['Orders'], security: bearer, summary: 'An order with its ETA and timeline', params: idParam },
  }, async (req) => {
    const order = await getOrderFor(req.actor!, (req.params as { id: string }).id);
    const { rows } = await pool.query('SELECT type, data, at FROM order_events WHERE order_id = $1 ORDER BY id', [order.id]);
    return { ...(await presentLive(order)), timeline: rows };
  });

  app.post('/api/orders/:id/status', {
    preValidation: async (req) => {
      const body = req.body as { status?: unknown } | null;
      if (body && typeof body.status === 'string') body.status = body.status.toUpperCase();
    },
    schema: {
      tags: ['Orders'], security: bearer, summary: 'Move an order through its states',
      description: [
        'PLACED → ACCEPTED (restaurant, after payment) → READY (restaurant) → PICKED_UP (assigned rider) → DELIVERED (assigned rider).',
        'CANCELLED: customer until the food is READY, restaurant until PICKED_UP. An admin may do any legal step. Anything else is a 409.',
      ].join('\n\n'),
      params: idParam,
      body: { type: 'object', required: ['status'], properties: { status: { type: 'string', enum: STATUSES } } },
    },
  }, async (req) => {
    const actor = req.actor!;
    return presentLive(await changeStatus(actor, (req.params as { id: string }).id, (req.body as { status: Status }).status));
  });

  app.get('/api/orders/:id/track', {
    schema: {
      tags: ['Orders'], security: bearer, summary: 'Live tracking (Server-Sent Events)',
      description: 'Events: `snapshot`, `status`, `assigned`, `payment`, `dispatch`, `location`, `rider_offline`, `end`. Each one carries the full state: status, rider location and ETA. Browsers may pass the token as `?token=`.',
      params: idParam,
      querystring: { type: 'object', properties: { token: { type: 'string' } } },
    },
  }, async (req, reply) => {
    await trackOrder(req.actor!, (req.params as { id: string }).id, req, reply);
  });

  // ---- Riders ----
  const self = (req: FastifyRequest) => {
    const actor = req.actor!;
    requireRole(actor, 'rider');
    if (actor.id !== (req.params as { id: string }).id.toLowerCase()) throw forbidden('You can only act as yourself');
    return actor;
  };

  app.post('/api/riders/:id/location', {
    preValidation: async (req) => { req.body = normalisePoint(req.body); },
    schema: { tags: ['Riders'], security: bearer, summary: 'Location ping, every 5 seconds', params: idParam, body: point },
  }, async (req, reply) => {
    const rider = self(req);
    const { lat, lng } = req.body as Point;
    if (!(await recordPing(rider.id, { lat, lng }))) {
      reply.header('Retry-After', 10);
      throw new AppError(429, 'RATE_LIMITED', 'Too many pings. One every 5 seconds is enough');
    }
    return { ok: true };
  });

  app.get('/api/riders/:id/offers', {
    schema: { tags: ['Riders'], security: bearer, summary: 'Offers waiting for this rider', params: idParam },
  }, async (req) => ({ offers: await openOffers(self(req).id) }));

  const offerParams = { type: 'object', required: ['id', 'offerId'], properties: { id: uuid, offerId: uuid } } as const;
  app.post('/api/riders/:id/offers/:offerId/accept', {
    schema: {
      tags: ['Riders'], security: bearer, summary: 'Accept an offer within 30 seconds', params: offerParams,
      description: 'After the timeout this is a 409 `OFFER_EXPIRED` and changes nothing. Repeating a successful accept is safe.',
    },
  }, async (req) => {
    const order = await acceptOffer(self(req), (req.params as { offerId: string }).offerId);
    return { accepted: true, order: await presentLive(order) };
  });

  app.post('/api/riders/:id/offers/:offerId/decline', {
    schema: { tags: ['Riders'], security: bearer, summary: 'Decline an offer so the next rider is asked at once', params: offerParams },
  }, async (req) => {
    await declineOffer(self(req), (req.params as { offerId: string }).offerId);
    return { declined: true };
  });

  // ---- Payments ----
  app.post('/api/payments/webhook', {
    // Verified before validation: an unsigned caller learns nothing about the expected body.
    preValidation: async (req) => verifySignature(req.headers['x-signature'] as string | undefined, req.rawBody ?? Buffer.alloc(0)),
    schema: {
      tags: ['Payments'], summary: 'Signed events from the payment provider',
      description: 'Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`, at most 5 minutes old. A repeated event id answers 200 with `duplicate: true` and changes nothing.',
      body: {
        type: 'object', required: ['id', 'type', 'data'],
        properties: {
          id: { type: 'string', minLength: 1, maxLength: 200 },
          type: { type: 'string' },
          data: { type: 'object', required: ['order_id'], properties: { order_id: uuid, amount: { type: 'number' } } },
        },
      },
    },
  }, async (req) => handlePaymentEvent(req.body as PaymentEvent));

  if (config.mockPayments) {
    app.post('/api/payments/pay', {
      schema: {
        tags: ['Payments'], security: bearer, summary: 'Mock provider: pay for an order',
        description: 'Charges nothing. It signs an event and sends it through the real webhook above.',
        body: {
          type: 'object', required: ['order_id'],
          properties: { order_id: uuid, outcome: { type: 'string', enum: ['succeeded', 'failed'], default: 'succeeded' } },
        },
      },
    }, async (req, reply) => {
      const { order_id, outcome } = req.body as { order_id: string; outcome: string };
      const order = await getOrderFor(req.actor!, order_id);
      const payload = JSON.stringify({
        id: `evt_mock_${order_id}_${outcome}`, type: `payment.${outcome}`, data: { order_id, amount: order.total_paise / 100 },
      });
      const res = await app.inject({
        method: 'POST', url: '/api/payments/webhook', payload,
        headers: { 'content-type': 'application/json', 'x-signature': sign(payload) },
      });
      return reply.status(res.statusCode).send(res.json());
    });
  }

  // ---- Support and operations ----
  app.post('/api/support/ask', {
    preValidation: async (req) => {
      const b = req.body as any;
      if (b && typeof b === 'object') req.body = { ...b, question: b.question ?? b.message ?? b.query, order_id: b.order_id ?? b.orderId };
    },
    schema: {
      tags: ['Support'], security: bearer, summary: 'Ask about an order, for example "where is my order?" or "why is it late?"',
      description: 'Answers come from live order data. `tool_calls` shows the lookups behind each answer. Without `order_id`, the latest open order is used.',
      body: {
        type: 'object', required: ['question'],
        properties: { question: { type: 'string', minLength: 1, maxLength: 1_000 }, order_id: uuid },
      },
    },
  }, async (req, reply) => {
    const actor = req.actor!;
    await limit(reply, `support:${actor.id}`, 30, 60);
    const { question, order_id } = req.body as { question: string; order_id?: string };
    return askSupport(actor, question, order_id);
  });

  app.get('/api/ops/delays', {
    schema: {
      tags: ['Ops'], security: bearer, summary: 'Delay reasons across recent orders (admin)',
      querystring: { type: 'object', properties: { hours: { type: 'string', pattern: '^[0-9]{1,3}$' } } },
    },
  }, async (req) => {
    requireRole(req.actor!, 'admin');
    return delayReport(Number((req.query as { hours?: string }).hours ?? 24));
  });

  app.get('/api/ops/stats', {
    schema: { tags: ['Ops'], summary: 'Queue depth, riders online and the two dispatch invariants' },
  }, async () => {
    const { rows: [row] } = await pool.query(`
      SELECT (SELECT count(*) FROM orders WHERE status = 'READY' AND rider_id IS NULL) AS orders_waiting_for_rider,
             (SELECT count(*) FROM jobs WHERE run_at <= now()) AS jobs_due,
             (SELECT count(*) FROM offers WHERE status = 'PENDING') AS offers_open,
             (SELECT count(*) FROM (SELECT 1 FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1) d) AS double_assigned_orders,
             (SELECT count(*) FROM (SELECT 1 FROM orders o JOIN riders r ON r.id = o.rider_id WHERE o.status IN ('READY','PICKED_UP')
                                     GROUP BY r.id HAVING count(*) > r.capacity) c) AS riders_over_capacity`);
    return { riders_online: await onlineCount(), ...row };
  });

  // ---- Evaluation hook ----
  app.post('/api/eval/actors', {
    preValidation: async (req) => {
      const b = req.body as any;
      if (b && typeof b === 'object') req.body = { ...b, near: normalisePoint(b.near) ?? undefined };
    },
    schema: {
      tags: ['Evaluation'], summary: 'Create test actors with tokens (only when EVAL_HOOKS_ENABLED=true)',
      description: 'Restaurants are placed at `near`. Riders are offline until their first location ping.',
      body: {
        type: 'object',
        properties: {
          riders: { type: 'integer', minimum: 0, maximum: 2_000, default: 0 },
          restaurants: { type: 'integer', minimum: 0, maximum: 2_000, default: 0 },
          customers: { type: 'integer', minimum: 0, maximum: 2_000, default: 0 },
          near: { ...point, default: { lat: 12.9716, lng: 77.5946 } },
          rider_capacity: { type: 'integer', minimum: 1, maximum: 10, default: 2 },
        },
      },
    },
  }, async (req, reply) => {
    if (!config.evalHooks) throw notFound('Route');
    const b = req.body as { riders: number; restaurants: number; customers: number; near: Point; rider_capacity: number };
    return reply.status(200).send(await createEvalActors({ ...b, capacity: b.rider_capacity }));
  });

  return app;
}
