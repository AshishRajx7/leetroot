import fs from 'fs';
import { config, validateProductionConfig } from './config/env';
import { initDb, closeDb } from './db/db';
import { initRedis } from './redis/client';
import { QueueManager } from './queues/queue-manager';
import { startScanWorker } from './queues/workers/scan-worker';
import { startVerifyWorker } from './queues/workers/verify-worker';
import { startSyncWorker } from './queues/workers/sync-worker';
import { runSeeds } from './seeds/seed-runner';
import { getStats } from './db/queries';
import { createServer } from './api/server';
import { WORKER_HEARTBEAT_PATH } from './scripts/healthcheck';

async function bootstrap() {
  console.log('====================================================');
  console.log('⚡ LeetRoot: Real-World DSA Pattern Finder Engine');
  console.log(`🚀 Mode: ${config.processMode.toUpperCase()} | Env: ${config.nodeEnv.toUpperCase()}`);
  console.log('====================================================');

  // 0. Production Configuration Validation (fail fast)
  if (config.nodeEnv === 'production') {
    const valResult = validateProductionConfig();
    for (const w of valResult.warnings) {
      console.warn(`[Config Warning] ${w}`);
    }
    if (!valResult.valid) {
      for (const e of valResult.errors) {
        console.error(`[Config Error] ${e}`);
      }
      throw new Error(`[Bootstrap Error] Invalid production configuration: ${valResult.errors.join('; ')}`);
    }
  }

  // 1. Initialize Postgres Database
  const dbOk = await initDb();

  // 2. Initialize Redis & Cache
  const redisOk = await initRedis();

  // 3. Initialize BullMQ Queues
  const queueManager = QueueManager.getInstance();

  // 4. Start BullMQ Workers & Health Heartbeat (in worker or all mode)
  let heartbeatTimer: NodeJS.Timeout | null = null;
  if (config.processMode === 'worker' || config.processMode === 'all') {
    if (redisOk) {
      startScanWorker();
      if (process.env.DISABLE_VERIFY_WORKER !== 'true') {
        startVerifyWorker();
        console.log('[Bootstrap] Started BullMQ background workers (scan, verify, sync)');
      } else {
        console.log('[Bootstrap] Verification worker disabled by DISABLE_VERIFY_WORKER=true (scan and sync active)');
      }
      startSyncWorker();

      // Establish filesystem heartbeat for container/process health checks
      const updateHeartbeat = () => {
        try {
          fs.writeFileSync(WORKER_HEARTBEAT_PATH, Date.now().toString(), 'utf8');
        } catch {}
      };
      updateHeartbeat();
      heartbeatTimer = setInterval(updateHeartbeat, 5000);
      heartbeatTimer.unref();
      console.log(`[Bootstrap] Initialized worker process heartbeat at ${WORKER_HEARTBEAT_PATH}`);
    } else {
      console.warn('[Bootstrap Warning] Redis unavailable; background workers not started.');
    }
  }

  // 5. Seed initial verified dataset if DB is empty (only in non-production or explicit AUTO_SEED)
  if (config.nodeEnv !== 'production' || process.env.AUTO_SEED === 'true') {
    try {
      const stats = await getStats();
      if (stats.totalExamples === 0) {
        console.log('[Bootstrap] No examples found in database. Seeding production examples...');
        await runSeeds();
      } else {
        console.log(`[Bootstrap] Database currently contains ${stats.totalExamples} verified production examples.`);
      }
    } catch (err: any) {
      console.warn('[Bootstrap] Auto-seed check failed, running default seed:', err.message);
      await runSeeds();
    }
  } else {
    console.log('[Bootstrap] Production mode: auto-seeding skipped. Use "npm run seed" or migration scripts for data initialization.');
  }

  // 6. Start HTTP Server (in api or all mode)
  let server: any = null;
  if (config.processMode === 'api' || config.processMode === 'all') {
    const app = createServer();
    server = app.listen(config.port, () => {
      console.log(`\n🚀 LeetRoot API Server running on http://localhost:${config.port}`);
      console.log(`📡 Ready to serve LeetCode Browser Extension (Phase 3)`);
      console.log(`🔍 Try: http://localhost:${config.port}/api/examples/by-tag?tags=heap-priority-queue\n`);
    });
  } else {
    console.log('\n⚙️ LeetRoot Worker Engine running. HTTP Server disabled in worker mode.\n');
  }

  // Graceful shutdown
  let isShuttingDown = false;

  const shutdown = async (signal: string) => {
    if (isShuttingDown) {
      console.warn(`[Shutdown] Received duplicate ${signal} signal. Shutdown already in progress.`);
      return;
    }
    isShuttingDown = true;
    console.log(`\n[Shutdown] Received ${signal}. Initiating graceful shutdown of workers, server, and connections...`);

    const SHUTDOWN_TIMEOUT_MS = 8000;
    let stopResult = { success: true, drainedCount: 0, timedOutWorkers: [] as string[] };

    try {
      stopResult = await queueManager.stopWorkers(SHUTDOWN_TIMEOUT_MS);
    } catch (err: any) {
      console.warn('[Shutdown] Error stopping BullMQ workers:', err.message);
      stopResult = { success: false, drainedCount: 0, timedOutWorkers: ['all'] };
    }

    if (!stopResult.success) {
      console.error(
        `[Shutdown Warning] Shutdown timeout (${SHUTDOWN_TIMEOUT_MS}ms) expired with active work still in flight ` +
        `in worker(s): ${stopResult.timedOutWorkers.join(', ')}. ` +
        `Preserving database and Redis connection pools to prevent abrupt termination of in-flight operations.`
      );
      if (server) {
        server.close(() => {
          console.error('[Shutdown Error] Process terminating with non-zero exit code due to worker drain timeout.');
          process.exit(1);
        });
      } else {
        process.exit(1);
      }
      setTimeout(() => process.exit(1), 2000).unref();
      return;
    }

    // Workers drained cleanly. Safe to close BullMQ queues and connections.
    try {
      await queueManager.closeQueues();
    } catch (err: any) {
      console.warn('[Shutdown] Note while closing BullMQ queues:', err.message);
    }

    // Clear worker health heartbeat
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    try {
      if (fs.existsSync(WORKER_HEARTBEAT_PATH)) {
        fs.unlinkSync(WORKER_HEARTBEAT_PATH);
      }
    } catch {}

    const finalizeCleanup = async () => {
      try {
        const { closeRedis } = await import('./redis/client');
        await closeRedis();
        await closeDb();
        console.log('[Shutdown] Cleanup complete. Exiting cleanly.');
      } catch (err: any) {
        console.warn('[Shutdown] Error during connection cleanup:', err.message);
      }
      process.exit(0);
    };

    if (server) {
      server.close(finalizeCleanup);
    } else {
      await finalizeCleanup();
    }
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

bootstrap().catch((err) => {
  console.error('[Fatal Error during bootstrap]:', err);
  process.exit(1);
});
