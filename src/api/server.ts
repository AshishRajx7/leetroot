import express, { Express, Request, Response, NextFunction } from 'express';
import cors from 'cors';
import { apiRouter, apiV1Router } from './routes';
import { createRateLimiter } from './middleware/rate-limiter';
import { config } from '../config/env';

export function createServer(): Express {
  const app = express();

  // 1. HTTP Security Headers
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-XSS-Protection', '1; mode=block');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (process.env.NODE_ENV === 'production') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  // 2. CORS: allow extension content scripts and configurable origins
  const corsOrigin = config.corsOrigin || '*';
  app.use(
    cors({
      origin: corsOrigin === '*' ? '*' : corsOrigin.split(',').map((s) => s.trim()),
      methods: ['GET', 'POST', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'x-admin-token'],
    })
  );

  // 3. Request body parsing with strict size bounds (1 MB limit)
  app.use(express.json({ limit: '1mb' }));

  // 4. Lightweight sliding-window rate limiter
  app.use(createRateLimiter({ windowMs: 60000, maxRequests: 120 }));

  // 5. Request logger (structured JSON in production, human-readable in development)
  app.use((req: Request, res: Response, next: NextFunction) => {
    const start = Date.now();
    res.on('finish', () => {
      const duration = Date.now() - start;
      if (req.path === '/health/live' || req.path === '/api/health') return;

      if (process.env.NODE_ENV === 'production') {
        const logEntry = {
          timestamp: new Date().toISOString(),
          level: res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
          service: 'api',
          method: req.method,
          path: req.originalUrl.split('?')[0],
          statusCode: res.statusCode,
          durationMs: duration,
        };
        console.log(JSON.stringify(logEntry));
      } else {
        console.log(`[HTTP] ${req.method} ${req.originalUrl} ${res.statusCode} (${duration}ms)`);
      }
    });
    next();
  });

  // =============================================================
  // PRODUCTION HEALTH & READINESS PROBES
  // =============================================================

  /**
   * GET /health/live (Liveness probe)
   * Lightweight process availability probe. Does not query external dependencies.
   */
  app.get('/health/live', (_req: Request, res: Response) => {
    res.status(200).json({
      status: 'ok',
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  });

  /**
   * GET /health/ready (Readiness probe)
   * Verifies critical dependencies (PostgreSQL & Redis) before accepting traffic.
   */
  app.get('/health/ready', async (_req: Request, res: Response) => {
    let pgOk = false;
    let redisOk = false;

    try {
      const { query, getIsPostgresConnected } = await import('../db/db');
      if (getIsPostgresConnected()) {
        const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 2000));
        await Promise.race([query('SELECT 1;'), timeoutPromise]);
        pgOk = true;
      }
    } catch {
      pgOk = false;
    }

    try {
      const { getRedisClient, getIsRedisConnected } = await import('../redis/client');
      if (getIsRedisConnected()) {
        const redis = getRedisClient();
        if (redis) {
          const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 2000));
          const pong = await Promise.race([redis.ping(), timeoutPromise]);
          redisOk = pong === 'PONG';
        }
      }
    } catch {
      redisOk = false;
    }

    const isReady = pgOk && redisOk;
    const statusCode = isReady ? 200 : 503;
    res.status(statusCode).json({
      status: isReady ? 'ready' : 'unhealthy',
      dependencies: {
        postgres: pgOk ? 'connected' : 'disconnected',
        redis: redisOk ? 'connected' : 'disconnected',
      },
      timestamp: new Date().toISOString(),
    });
  });

  // API routers: canonical v1 router and general router
  app.use('/api/v1', apiV1Router);
  app.use('/api', apiRouter);

  // Root welcome / inspection page
  app.get('/', (req: Request, res: Response) => {
    res.send(`
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8">
        <title>LeetRoot — Real-World DSA Pattern Finder API</title>
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0b0f19; color: #f3f4f6; margin: 0; padding: 40px; }
          .container { max-width: 860px; margin: 0 auto; background: #111827; padding: 32px; border-radius: 12px; border: 1px solid #1f2937; box-shadow: 0 10px 25px rgba(0,0,0,0.5); }
          h1 { color: #f59e0b; margin-top: 0; font-size: 28px; display: flex; align-items: center; gap: 10px; }
          .badge { background: #374151; font-size: 13px; color: #10b981; padding: 4px 10px; border-radius: 999px; }
          p { color: #9ca3af; line-height: 1.6; }
          .endpoint { background: #1f2937; padding: 12px 16px; border-radius: 8px; margin: 10px 0; font-family: monospace; display: flex; justify-content: space-between; align-items: center; }
          .method { color: #3b82f6; font-weight: bold; }
          a { color: #60a5fa; text-decoration: none; }
          a:hover { text-decoration: underline; }
          .btn { display: inline-block; background: #f59e0b; color: #000; font-weight: 600; padding: 8px 16px; border-radius: 6px; margin-top: 10px; text-decoration: none; }
        </style>
      </head>
      <body>
        <div class="container">
          <h1>⚡ LeetRoot API <span class="badge">Canonical v1 Live</span></h1>
          <p>Real-World DSA Pattern Finder Engine & Public Dataset API. Bridges the gap between grinding LeetCode and writing production engineering code.</p>
          
          <h3>Canonical Endpoint</h3>
          <div class="endpoint">
            <span><span class="method">GET</span> /api/v1/problems/:slug/examples?limit=5</span>
            <a href="/api/v1/problems/merge-k-sorted-lists/examples?limit=5" target="_blank">Try it &rarr;</a>
          </div>

          <h3>Legacy / Utility Endpoints</h3>
          <div class="endpoint">
            <span><span class="method">GET</span> /api/examples/by-tag?tags=heap-priority-queue</span>
            <a href="/api/examples/by-tag?tags=heap-priority-queue" target="_blank">Try it &rarr;</a>
          </div>
          <div class="endpoint">
            <span><span class="method">GET</span> /api/examples/by-problem?slug=merge-k-sorted-lists</span>
            <a href="/api/examples/by-problem?slug=merge-k-sorted-lists" target="_blank">Try it &rarr;</a>
          </div>
          <div class="endpoint">
            <span><span class="method">GET</span> /api/tags</span>
            <a href="/api/tags" target="_blank">Try it &rarr;</a>
          </div>
          <div class="endpoint">
            <span><span class="method">GET</span> /api/stats</span>
            <a href="/api/stats" target="_blank">Try it &rarr;</a>
          </div>
          <div class="endpoint">
            <span><span class="method">GET</span> /api/health</span>
            <a href="/api/health" target="_blank">Try it &rarr;</a>
          </div>
        </div>
      </body>
      </html>
    `);
  });

  return app;
}
