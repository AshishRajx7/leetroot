import { config } from './config/env';
import { initDb, closeDb } from './db/db';
import { initRedis } from './redis/client';
import { QueueManager } from './queues/queue-manager';
import { startScanWorker } from './queues/workers/scan-worker';
import { startVerifyWorker } from './queues/workers/verify-worker';
import { startSyncWorker } from './queues/workers/sync-worker';
import { runSeeds } from './seeds/seed-runner';
import { getStats } from './db/queries';
import { createServer } from './api/server';

async function bootstrap() {
  console.log('====================================================');
  console.log('⚡ LeetRoot: Real-World DSA Pattern Finder Engine');
  console.log('====================================================');

  // 1. Initialize Postgres Database
  const dbOk = await initDb();

  // 2. Initialize Redis & Cache
  const redisOk = await initRedis();

  // 3. Initialize BullMQ Queues
  const queueManager = QueueManager.getInstance();

  // 4. Start BullMQ Workers
  if (redisOk) {
    startScanWorker();
    startVerifyWorker();
    startSyncWorker();
  }

  // 5. Seed initial verified dataset if DB is empty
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

  // 6. Start HTTP Server for Browser Extension
  const app = createServer();
  const server = app.listen(config.port, () => {
    console.log(`\n🚀 LeetRoot API Server running on http://localhost:${config.port}`);
    console.log(`📡 Ready to serve LeetCode Browser Extension (Phase 3)`);
    console.log(`🔍 Try: http://localhost:${config.port}/api/examples/by-tag?tags=heap-priority-queue\n`);
  });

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
      // Close HTTP server to stop accepting new requests, then exit non-zero
      server.close(() => {
        console.error('[Shutdown Error] Process terminating with non-zero exit code due to worker drain timeout.');
        process.exit(1);
      });
      setTimeout(() => process.exit(1), 2000).unref();
      return;
    }

    // Workers drained cleanly. Safe to close BullMQ queues and connections.
    try {
      await queueManager.closeQueues();
    } catch (err: any) {
      console.warn('[Shutdown] Note while closing BullMQ queues:', err.message);
    }

    server.close(async () => {
      try {
        const { closeRedis } = await import('./redis/client');
        await closeRedis();
        await closeDb();
        console.log('[Shutdown] Cleanup complete. Exiting cleanly.');
      } catch (err: any) {
        console.warn('[Shutdown] Error during connection cleanup:', err.message);
      }
      process.exit(0);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

bootstrap().catch((err) => {
  console.error('[Fatal Error during bootstrap]:', err);
  process.exit(1);
});
