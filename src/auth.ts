import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyRequest } from 'fastify';
import jwt from 'jsonwebtoken';
import { config } from './config.ts';
import { pool, tx } from './db.ts';
import { AppError, conflict, forbidden, unauthorized } from './errors.ts';
import type { Point } from './geo.ts';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export type Actor = { id: string; role: Role };

const scryptAsync = promisify(scrypt) as (pw: string, salt: string, len: number) => Promise<Buffer>;

async function hashPassword(password: string) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${(await scryptAsync(password, salt, 32)).toString('hex')}`;
}

async function passwordMatches(password: string, stored: string) {
  const [salt, hash] = stored.split(':');
  return timingSafeEqual(await scryptAsync(password, salt, 32), Buffer.from(hash, 'hex'));
}

export const issueToken = (actor: Actor) =>
  jwt.sign({ role: actor.role }, config.jwtSecret, { subject: actor.id, expiresIn: '24h', algorithm: 'HS256' });

// A rider sends the same token every few seconds. Remembering verified ones saves about a fifth of the CPU under load.
const verified = new Map<string, { actor: Actor; exp: number }>();

function verifyToken(token: string): Actor {
  const hit = verified.get(token);
  if (hit && hit.exp > Date.now()) return hit.actor;
  const claims = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }) as jwt.JwtPayload;
  const actor = { id: claims.sub!, role: claims.role as Role };
  if (verified.size >= 10_000) verified.clear();
  verified.set(token, { actor, exp: claims.exp! * 1000 });
  return actor;
}

/** Browsers cannot set headers on EventSource, so tracking may also pass ?token=. */
export function authenticate(req: FastifyRequest, allowQueryToken = false): Actor {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ')
    ? header.slice(7)
    : allowQueryToken ? (req.query as { token?: string }).token : undefined;
  if (!token) throw unauthorized();
  try {
    return verifyToken(token);
  } catch {
    throw unauthorized('The token is invalid or has expired');
  }
}

export function requireRole(actor: Actor, ...roles: Role[]) {
  if (!roles.includes(actor.role)) throw forbidden(`This needs the role: ${roles.join(' or ')}`);
}

export async function register(input: {
  email: string; password: string; name: string; role: Role; location?: Point; capacity?: number;
}) {
  const hash = await hashPassword(input.password);
  return tx(async (db) => {
    const { rows } = await db.query(
      `INSERT INTO users (role, name, email, password_hash) VALUES ($1,$2,lower($3),$4)
       ON CONFLICT (email) DO NOTHING RETURNING id`,
      [input.role, input.name, input.email, hash],
    );
    if (!rows[0]) throw conflict('EMAIL_TAKEN', 'An account with this email already exists');
    const id: string = rows[0].id;
    if (input.role === 'restaurant') {
      if (!input.location) throw new AppError(400, 'VALIDATION_ERROR', 'A restaurant needs a location');
      await db.query('INSERT INTO restaurants (id, lat, lng) VALUES ($1,$2,$3)', [id, input.location.lat, input.location.lng]);
    }
    if (input.role === 'rider') await db.query('INSERT INTO riders (id, capacity) VALUES ($1,$2)', [id, input.capacity ?? 2]);
    return { id, role: input.role, token: issueToken({ id, role: input.role }) };
  });
}

export async function login(email: string, password: string) {
  const { rows } = await pool.query('SELECT id, role, password_hash FROM users WHERE email = lower($1)', [email]);
  // Hash even when the account is unknown, so timing does not reveal which emails exist.
  const ok = await passwordMatches(password, rows[0]?.password_hash ?? `00:${'0'.repeat(64)}`);
  if (!rows[0] || !ok) throw new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is wrong');
  return { id: rows[0].id, role: rows[0].role, token: issueToken(rows[0]) };
}

export async function seedAdmin() {
  if (!config.adminEmail || !config.adminPassword) return;
  await pool.query(
    `INSERT INTO users (role, name, email, password_hash) VALUES ('admin','Admin',lower($1),$2)
     ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, role = 'admin'`,
    [config.adminEmail, await hashPassword(config.adminPassword)],
  );
}

/** Bulk actors for the evaluation hook. They have no password; their token is the only way in. */
export async function createEvalActors(input: { riders: number; restaurants: number; customers: number; near: Point; capacity: number }) {
  return tx(async (db) => {
    const make = async (role: Role, n: number) => {
      const { rows } = await db.query(
        `INSERT INTO users (role, name) SELECT $1, 'Eval ' || $1 || ' ' || g FROM generate_series(1, $2::int) g RETURNING id`,
        [role, n],
      );
      return rows.map((r) => ({ id: r.id as string, token: issueToken({ id: r.id, role }) }));
    };
    const riders = await make('rider', input.riders);
    const restaurants = await make('restaurant', input.restaurants);
    const customers = await make('customer', input.customers);
    await db.query('INSERT INTO riders (id, capacity) SELECT unnest($1::uuid[]), $2', [riders.map((r) => r.id), input.capacity]);
    await db.query('INSERT INTO restaurants (id, lat, lng) SELECT unnest($1::uuid[]), $2, $3', [
      restaurants.map((r) => r.id), input.near.lat, input.near.lng,
    ]);
    return { riders: riders.map((r) => ({ ...r, capacity: input.capacity })), restaurants, customers };
  });
}
