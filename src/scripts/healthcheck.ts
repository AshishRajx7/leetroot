import http from 'http';
import fs from 'fs';
import path from 'path';
import os from 'os';

/**
 * LeetRoot Mode-Aware Container Healthcheck Script
 * Executed by Docker HEALTHCHECK and orchestrator probes (Kubernetes / ECS).
 * Supports:
 * - MODE=api: verifies HTTP server responsiveness via GET /health/live
 * - MODE=worker: verifies worker process health via filesystem heartbeat
 * - MODE=all: verifies both HTTP server and worker heartbeat
 */

export const WORKER_HEARTBEAT_PATH = path.join(os.tmpdir(), 'leetroot-worker-heartbeat');
export const HEARTBEAT_MAX_AGE_MS = 30000; // 30 seconds max allowable staleness

async function checkApiHealth(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(
      {
        host: '127.0.0.1',
        port,
        path: '/health/live',
        timeout: 3000,
      },
      (res) => {
        resolve(res.statusCode === 200);
      }
    );

    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

function checkWorkerHealth(): boolean {
  try {
    if (!fs.existsSync(WORKER_HEARTBEAT_PATH)) {
      return false;
    }
    const stat = fs.statSync(WORKER_HEARTBEAT_PATH);
    const ageMs = Date.now() - stat.mtimeMs;
    return ageMs < HEARTBEAT_MAX_AGE_MS;
  } catch {
    return false;
  }
}

export async function runHealthcheck(): Promise<boolean> {
  const mode = (process.env.MODE || process.env.PROCESS_MODE || 'all').toLowerCase();
  const port = parseInt(process.env.PORT || '4000', 10);

  if (mode === 'api') {
    return await checkApiHealth(port);
  }

  if (mode === 'worker') {
    return checkWorkerHealth();
  }

  // mode === 'all'
  const apiOk = await checkApiHealth(port);
  const workerOk = checkWorkerHealth();
  return apiOk && workerOk;
}

if (require.main === module || process.argv[1]?.endsWith('healthcheck.ts') || process.argv[1]?.endsWith('healthcheck.js')) {
  runHealthcheck()
    .then((healthy) => {
      if (healthy) {
        process.exit(0);
      } else {
        process.exit(1);
      }
    })
    .catch(() => {
      process.exit(1);
    });
}
