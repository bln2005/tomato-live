import { randomBytes } from 'node:crypto';

const env = process.env;
const flag = (name: string) => env[name] === 'true' || env[name] === '1';
const num = (name: string, fallback: number) => (env[name] ? Number(env[name]) : fallback);

if (env.NODE_ENV === 'production') {
  for (const name of ['DATABASE_URL', 'REDIS_URL', 'JWT_SECRET', 'PAYMENT_WEBHOOK_SECRET']) {
    if (!env[name]) throw new Error(`${name} must be set in production`);
  }
}

export const config = {
  port: num('PORT', 3000),
  databaseUrl: env.DATABASE_URL ?? 'postgres://tomato:tomato@localhost:5544/tomato',
  redisUrl: env.REDIS_URL ?? 'redis://localhost:56379',
  jwtSecret: env.JWT_SECRET ?? randomBytes(32).toString('hex'),
  webhookSecret: env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
  webhookToleranceS: 300,
  evalHooks: flag('EVAL_HOOKS_ENABLED'),
  mockPayments: flag('MOCK_PAYMENTS_ENABLED'),
  adminEmail: env.ADMIN_EMAIL,
  adminPassword: env.ADMIN_PASSWORD,
  anthropicKey: env.ANTHROPIC_API_KEY,
  /** all | api | worker: the same build can be split into separate processes. */
  role: env.PROCESS_ROLE ?? 'all',

  offerTtlMs: num('OFFER_TTL_MS', 30_000),
  /** After an ignored or declined offer, a rider is not asked again about that order for this long. */
  reofferCooldownMs: num('REOFFER_COOLDOWN_MS', 60_000),
  riderOfflineMs: num('RIDER_OFFLINE_MS', 60_000),
  radiusM: num('DISPATCH_RADIUS_M', 5_000),
  maxRadiusM: num('DISPATCH_MAX_RADIUS_M', 10_000),
  workerConcurrency: num('WORKER_CONCURRENCY', 4),
};
