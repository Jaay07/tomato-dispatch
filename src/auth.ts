import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { Request, RequestHandler } from 'express';
import type { Config } from './config.js';
import type { Db } from './db.js';
import { ApiError, forbidden, unauthorized } from './errors.js';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';

export interface AuthContext {
  userId: string;
  role: Role;
  actorId: string;
  email: string;
  name: string | null;
}

export interface TokenPayload {
  sub: string;
  role: Role;
  actor_id: string;
  email: string;
  iat: number;
  exp: number;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

const ROLES: Role[] = ['customer', 'restaurant', 'rider', 'admin'];

function b64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

export function signToken(
  user: { id: string; email: string; role: Role; actor_id: string },
  secret: string,
  ttlSeconds: number,
  nowMs = Date.now(),
): string {
  const iat = Math.floor(nowMs / 1000);
  const header = b64urlJson({ alg: 'HS256', typ: 'JWT' });
  const payload = b64urlJson({
    sub: user.id,
    role: user.role,
    actor_id: user.actor_id,
    email: user.email,
    iat,
    exp: iat + ttlSeconds,
  } satisfies TokenPayload);
  const signingInput = `${header}.${payload}`;
  const signature = createHmac('sha256', secret).update(signingInput).digest('base64url');
  return `${signingInput}.${signature}`;
}

export function verifyToken(token: string, secret: string, nowMs = Date.now()): TokenPayload {
  const parts = token.split('.');
  if (parts.length !== 3) throw unauthorized('INVALID_TOKEN', 'The access token is malformed.');
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  let header: { alg?: string; typ?: string };
  let payload: Partial<TokenPayload>;
  try {
    header = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8')) as { alg?: string; typ?: string };
    payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8')) as Partial<TokenPayload>;
  } catch {
    throw unauthorized('INVALID_TOKEN', 'The access token is malformed.');
  }
  if (header.alg !== 'HS256') throw unauthorized('INVALID_TOKEN', 'The access token uses an unsupported algorithm.');
  const expected = createHmac('sha256', secret).update(`${headerPart}.${payloadPart}`).digest();
  let provided: Buffer;
  try {
    provided = Buffer.from(signaturePart, 'base64url');
  } catch {
    throw unauthorized('INVALID_TOKEN', 'The access token signature is invalid.');
  }
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    throw unauthorized('INVALID_TOKEN', 'The access token signature is invalid.');
  }
  if (
    typeof payload.sub !== 'string' ||
    typeof payload.actor_id !== 'string' ||
    typeof payload.email !== 'string' ||
    typeof payload.exp !== 'number' ||
    typeof payload.role !== 'string' ||
    !ROLES.includes(payload.role as Role)
  ) {
    throw unauthorized('INVALID_TOKEN', 'The access token payload is invalid.');
  }
  if (payload.exp * 1000 <= nowMs) {
    throw unauthorized('TOKEN_EXPIRED', 'The access token has expired.');
  }
  return payload as TokenPayload;
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function verifyPassword(password: string, stored: string | null | undefined): boolean {
  if (!stored) return false;
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  try {
    const salt = Buffer.from(parts[1] as string, 'hex');
    const expected = Buffer.from(parts[2] as string, 'hex');
    const actual = scryptSync(password, salt, expected.length);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

interface UserRow {
  id: string;
  email: string;
  password_hash: string | null;
  role: Role;
  actor_id: string;
  name: string | null;
}

export function findAuthContext(db: Db, userId: string): AuthContext | null {
  const row = db.prepare('SELECT id, email, role, actor_id, name FROM users WHERE id = ?').get(userId) as
    | Pick<UserRow, 'id' | 'email' | 'role' | 'actor_id' | 'name'>
    | undefined;
  if (!row) return null;
  return { userId: row.id, role: row.role, actorId: row.actor_id, email: row.email, name: row.name };
}

function authenticateRequest(db: Db, config: Config, req: Request, allowQueryToken: boolean): AuthContext {
  let token: string | null = null;
  const header = req.headers.authorization;
  if (header && header.toLowerCase().startsWith('bearer ')) {
    token = header.slice(7).trim();
  }
  if (!token && allowQueryToken && typeof req.query.token === 'string' && req.query.token.trim() !== '') {
    token = req.query.token.trim();
  }
  if (!token) throw unauthorized('UNAUTHORIZED', 'Provide a Bearer token in the Authorization header.');
  const payload = verifyToken(token, config.jwtSecret);
  const auth = findAuthContext(db, payload.sub);
  if (!auth) throw unauthorized('INVALID_TOKEN', 'The access token refers to an unknown user.');
  return auth;
}

export function makeAuthMiddleware(db: Db, config: Config): RequestHandler {
  return (req, _res, next) => {
    try {
      req.auth = authenticateRequest(db, config, req, false);
      next();
    } catch (error) {
      next(error);
    }
  };
}

/** SSE clients cannot set headers, so the tracking route also accepts ?token=. */
export function makeSseAuthMiddleware(db: Db, config: Config): RequestHandler {
  return (req, _res, next) => {
    try {
      req.auth = authenticateRequest(db, config, req, true);
      next();
    } catch (error) {
      next(error);
    }
  };
}

export function requireRole(...roles: Role[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.auth) return next(unauthorized());
    if (!roles.includes(req.auth.role)) {
      return next(forbidden('FORBIDDEN', `This action requires one of these roles: ${roles.join(', ')}.`));
    }
    return next();
  };
}

export function publicUser(auth: AuthContext) {
  return {
    id: auth.userId,
    role: auth.role,
    actor_id: auth.actorId,
    email: auth.email,
    name: auth.name,
  };
}

export function userRowByEmail(db: Db, email: string): UserRow | undefined {
  return db.prepare('SELECT id, email, password_hash, role, actor_id, name FROM users WHERE email = ?').get(email.toLowerCase()) as
    | UserRow
    | undefined;
}

export function assertRole(role: string): asserts role is Role {
  if (!ROLES.includes(role as Role)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Unknown role.');
  }
}
