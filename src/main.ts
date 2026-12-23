import { buildApp } from './app.ts';
import { seedAdmin } from './auth.ts';
import { config } from './config.ts';
import { migrate, pool } from './db.ts';
import { startWorker } from './dispatch.ts';
import { closeRealtime } from './realtime.ts';

await migrate();
await seedAdmin();

const stopWorker = config.role !== 'api' ? startWorker() : undefined;
const app = config.role !== 'worker' ? await buildApp({ logger: true }) : undefined;
await app?.listen({ port: config.port, host: '0.0.0.0' });
console.log(`tomato-live started: role=${config.role} port=${config.port} eval=${config.evalHooks} ai=${config.anthropicKey ? 'claude' : 'rules'}`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  setTimeout(() => process.exit(1), 10_000).unref(); // open tracking streams must not hold up a deploy
  app?.server.closeAllConnections();
  await app?.close();
  await stopWorker?.();
  await closeRealtime();
  await pool.end();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
