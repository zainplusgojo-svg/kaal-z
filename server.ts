import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createAuthRouter } from './src/server/auth.ts';
import { getDb } from './src/server/db.ts';
import { createApiRouter } from './src/server/routes.ts';
import { seedSystemCatalog } from './src/server/seed.ts';
import { wsHub } from './src/server/wsHub.ts';

async function startServer() {
  const app = express();
  const port = Number(process.env.PORT) || 3000;

  app.set('trust proxy', 1);
  app.use(express.json({ limit: '4mb' }));

  const db = getDb();
  seedSystemCatalog(db);

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'kaal-z', timestamp: new Date().toISOString() });
  });

  app.use('/api/auth', createAuthRouter(db));
  app.use('/api', createApiRouter(db));

  const server = http.createServer(app);
  wsHub.attach(server);

  const isProd = process.env.NODE_ENV === 'production';
  const distDir = path.resolve(process.cwd(), 'dist');

  if (isProd && fs.existsSync(path.join(distDir, 'index.html'))) {
    app.use(express.static(distDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/') || req.path === '/ws') {
        next();
        return;
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  server.listen(port, '0.0.0.0', () => {
    console.log(`Kaal Z server listening on http://0.0.0.0:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start Kaal Z server:', err);
  process.exit(1);
});
