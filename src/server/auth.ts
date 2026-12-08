import type { NextFunction, Request, Response, Router } from 'express';
import express from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { hashPassword, signSessionToken, verifyPassword, verifySessionToken } from './crypto.ts';
import { newId } from './db.ts';
import { ensureUserDefaults } from './seed.ts';
import type { UserProfile } from '../shared/types.ts';

export interface AuthenticatedRequest extends Request {
  user?: UserProfile;
}

const rateBuckets = new Map<string, { count: number; resetAt: number }>();

export function rateLimitMiddleware(maxPerMinute: number) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const ip = req.ip || 'unknown';
    const key = `${req.path}:${ip}`;
    const now = Date.now();
    const bucket = rateBuckets.get(key);

    if (!bucket || bucket.resetAt <= now) {
      rateBuckets.set(key, { count: 1, resetAt: now + 60_000 });
      next();
      return;
    }

    if (bucket.count >= maxPerMinute) {
      res.status(429).json({ error: 'Too many requests. Please wait a moment and try again.' });
      return;
    }

    bucket.count++;
    next();
  };
}

export function requireAuth(db: DatabaseSync) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    const authHeader = req.headers.authorization;
    const token =
      authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

    if (!token) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    const payload = verifySessionToken(token);
    if (!payload) {
      res.status(401).json({ error: 'Invalid or expired session token.' });
      return;
    }

    const row = db
      .prepare('SELECT id, email, name, role, created_at FROM users WHERE id = ?')
      .get(payload.uid) as
      | { id: string; email: string; name: string; role: 'admin' | 'member'; created_at: string }
      | undefined;

    if (!row) {
      res.status(401).json({ error: 'User account no longer exists.' });
      return;
    }

    req.user = {
      id: row.id,
      email: row.email,
      name: row.name,
      role: row.role,
      createdAt: row.created_at,
    };
    next();
  };
}

export function createAuthRouter(db: DatabaseSync): Router {
  const router = express.Router();

  router.get('/status', (_req, res) => {
    const row = db.prepare('SELECT COUNT(*) as cnt FROM users').get() as { cnt: number };
    res.json({
      hasUsers: row.cnt > 0,
      userCount: row.cnt,
    });
  });

  router.post('/workspace-session', (_req, res) => {
    let row = db
      .prepare('SELECT id, email, name, role, created_at FROM users ORDER BY created_at ASC LIMIT 1')
      .get() as
      | { id: string; email: string; name: string; role: 'admin' | 'member'; created_at: string }
      | undefined;

    if (!row) {
      const userId = 'usr_workspace';
      const now = new Date().toISOString();
      const passwordHash = hashPassword(`${now}-${Math.random()}`);
      db.prepare(
        'INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(userId, 'workspace@kaalz.local', 'Kaal Z Workspace', passwordHash, 'admin', now);
      row = {
        id: userId,
        email: 'workspace@kaalz.local',
        name: 'Kaal Z Workspace',
        role: 'admin',
        created_at: now,
      };
    }

    ensureUserDefaults(db, row.id);
    const token = signSessionToken({ uid: row.id, email: row.email, role: row.role });
    res.json({
      token,
      user: {
        id: row.id,
        email: row.email,
        name: row.name,
        role: row.role,
        createdAt: row.created_at,
      },
    });
  });

  router.post('/register', rateLimitMiddleware(20), (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    if (!email || !email.includes('@') || email.length > 160) {
      res.status(400).json({ error: 'Please enter a valid email address.' });
      return;
    }
    if (!name || name.length < 2 || name.length > 80) {
      res.status(400).json({ error: 'Please enter a display name (2-80 characters).' });
      return;
    }
    if (!password || password.length < 6 || password.length > 128) {
      res.status(400).json({ error: 'Password must be at least 6 characters long.' });
      return;
    }

    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (existing) {
      res.status(409).json({ error: 'An account with this email already exists.' });
      return;
    }

    const countRow = db.prepare('SELECT COUNT(*) as cnt FROM users').get() as { cnt: number };
    const role: 'admin' | 'member' = countRow.cnt === 0 ? 'admin' : 'member';
    const userId = newId('usr');
    const now = new Date().toISOString();
    const passwordHash = hashPassword(password);

    db.prepare(
      'INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(userId, email, name, passwordHash, role, now);

    ensureUserDefaults(db, userId);

    const token = signSessionToken({ uid: userId, email, role });
    res.status(201).json({
      token,
      user: { id: userId, email, name, role, createdAt: now },
    });
  });

  router.post('/login', rateLimitMiddleware(25), (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    if (!email || !password) {
      res.status(400).json({ error: 'Email and password are required.' });
      return;
    }

    const row = db
      .prepare('SELECT id, email, name, password_hash, role, created_at FROM users WHERE email = ?')
      .get(email) as
      | {
          id: string;
          email: string;
          name: string;
          password_hash: string;
          role: 'admin' | 'member';
          created_at: string;
        }
      | undefined;

    if (!row || !verifyPassword(password, row.password_hash)) {
      res.status(401).json({ error: 'Invalid email or password.' });
      return;
    }

    ensureUserDefaults(db, row.id);
    const token = signSessionToken({ uid: row.id, email: row.email, role: row.role });

    res.json({
      token,
      user: {
        id: row.id,
        email: row.email,
        name: row.name,
        role: row.role,
        createdAt: row.created_at,
      },
    });
  });

  router.get('/me', requireAuth(db), (req: AuthenticatedRequest, res) => {
    res.json({ user: req.user });
  });

  return router;
}
