/**
 * ============================================================================
 * LeetRoot Stage 9: Production Readiness & Deployment Test Suite
 * ============================================================================
 * Audits and verifies production readiness across:
 * 1. Production Configuration Validation (fail-fast on missing/default secrets)
 * 2. Process Architecture & Modes (MODE=api, MODE=worker, MODE=all)
 * 3. Health & Readiness Probes (/health/live, /health/ready)
 * 4. Security Headers, Request Size Limits & Rate Limiting
 * 5. Distributed Database Migration Engine & Advisory Locking
 * 6. Secret Masking & Sensitive Data Protection
 * ============================================================================
 */

// Step 1: Enforce NODE_ENV = 'test' before any application modules evaluate
process.env.NODE_ENV = 'test';
delete process.env.DATABASE_URL;
delete process.env.REDIS_URL;

import { AddressInfo } from 'net';
import axios from 'axios';

let totalTests = 0;
let passedTests = 0;

function assert(condition: boolean, message: string) {
  totalTests++;
  if (!condition) {
    console.error(`❌ FAILED: ${message}`);
    throw new Error(`Assertion failed: ${message}`);
  }
  passedTests++;
  console.log(`✅ PASSED: ${message}`);
}

async function runStage9Tests() {
  console.log('\n======================================================');
  console.log('🚀 LeetRoot Stage 9: Production Readiness Test Suite');
  console.log('======================================================\n');

  // Dynamic imports after NODE_ENV = 'test'
  const { config, validateProductionConfig } = await import('../src/config/env');
  const { initDb, closeDb, query } = await import('../src/db/db');
  const { initRedis, closeRedis, getRedisClient } = await import('../src/redis/client');
  const { createServer } = await import('../src/api/server');
  const { runMigrations, MIGRATION_LOCK_ID } = await import('../src/db/migrator');

  let testServer: any = null;

  try {
    // =========================================================================
    // PART A: TEST ENVIRONMENT SAFETY & ISOLATION GATES
    // =========================================================================
    console.log('--- PART A: Test Environment Isolation & Safety Gates ---');
    assert(process.env.NODE_ENV === 'test', "process.env.NODE_ENV is strictly 'test'");
    assert(config.database.url.includes('leetroot_test'), `Database URL points to 'leetroot_test' (got: ${config.database.url})`);
    assert(config.redis.url.endsWith('/1'), `Redis URL targets logical DB 1 (got: ${config.redis.url})`);

    await initDb();
    await initRedis();

    const dbNameRes = await query('SELECT current_database();');
    const liveDbName = dbNameRes.rows[0].current_database;
    assert(liveDbName === 'leetroot_test', `Live database is strictly 'leetroot_test' (actual: ${liveDbName})`);

    const redis = getRedisClient();
    assert(redis !== null, 'Redis client is connected');
    const pong = await redis!.ping();
    assert(pong === 'PONG', 'Redis responded with PONG');

    // =========================================================================
    // PART B: PRODUCTION ENVIRONMENT & SECRET VALIDATION
    // =========================================================================
    console.log('\n--- PART B: Production Environment & Secret Validation ---');

    // 1. Rejects missing DATABASE_URL in production
    const missingDbConfig: any = {
      ...config,
      nodeEnv: 'production',
      database: { ...config.database, url: '' },
      adminApiKey: 'valid-32-char-random-secret-key-1234',
      redis: { ...config.redis, url: 'redis://redis:6379' },
    };
    const resMissingDb = validateProductionConfig(missingDbConfig, 'production');
    assert(resMissingDb.valid === false, 'Rejects empty DATABASE_URL in production');
    assert(resMissingDb.errors.some((e) => e.includes('DATABASE_URL is required')), 'Includes DATABASE_URL error message');

    // 2. Rejects default development password (leetroot_secret) in production
    const defaultPasswordConfig: any = {
      ...config,
      nodeEnv: 'production',
      database: { ...config.database, url: 'postgresql://leetroot:leetroot_secret@prod-db:5432/leetroot' },
      adminApiKey: 'valid-32-char-random-secret-key-1234',
      redis: { ...config.redis, url: 'redis://redis:6379' },
    };
    const resDefaultPass = validateProductionConfig(defaultPasswordConfig, 'production');
    assert(resDefaultPass.valid === false, 'Rejects default password (leetroot_secret) in production');
    assert(resDefaultPass.errors.some((e) => e.includes('default development password')), 'Includes default password error message');

    // 3. Rejects missing or short ADMIN_API_KEY (< 16 chars) in production
    const shortAdminKeyConfig: any = {
      ...config,
      nodeEnv: 'production',
      database: { ...config.database, url: 'postgresql://leetroot:strong_pass@prod-db:5432/leetroot' },
      adminApiKey: 'short_key',
      redis: { ...config.redis, url: 'redis://redis:6379' },
    };
    const resShortKey = validateProductionConfig(shortAdminKeyConfig, 'production');
    assert(resShortKey.valid === false, 'Rejects short ADMIN_API_KEY in production');
    assert(resShortKey.errors.some((e) => e.includes('at least 16 characters')), 'Includes admin key length error message');

    // 4. Rejects missing REDIS_URL in production
    const missingRedisConfig: any = {
      ...config,
      nodeEnv: 'production',
      database: { ...config.database, url: 'postgresql://leetroot:strong_pass@prod-db:5432/leetroot' },
      adminApiKey: 'valid-32-char-random-secret-key-1234',
      redis: { ...config.redis, url: '' },
    };
    const resMissingRedis = validateProductionConfig(missingRedisConfig, 'production');
    assert(resMissingRedis.valid === false, 'Rejects empty REDIS_URL in production');
    assert(resMissingRedis.errors.some((e) => e.includes('REDIS_URL is required')), 'Includes REDIS_URL error message');

    // 5. Passes when all required production configurations are valid
    const validProdConfig: any = {
      ...config,
      nodeEnv: 'production',
      database: { ...config.database, url: 'postgresql://leetroot:strong_pass@prod-db:5432/leetroot' },
      adminApiKey: 'valid-32-char-random-secret-key-1234',
      redis: { ...config.redis, url: 'redis://redis:6379' },
      github: { token: 'ghp_sample_token' },
      nim: { ...config.nim, apiKey: 'nvapi-sample-key' },
    };
    const resValidProd = validateProductionConfig(validProdConfig, 'production');
    assert(resValidProd.valid === true, 'Accepts valid production configuration');
    assert(resValidProd.errors.length === 0, 'Zero errors on valid production configuration');

    // =========================================================================
    // PART C: PROCESS ARCHITECTURE & MODES
    // =========================================================================
    console.log('\n--- PART C: Process Architecture & Mode Verification ---');
    assert(['all', 'api', 'worker'].includes(config.processMode), `Process mode is recognized: ${config.processMode}`);

    // Verify pool sizing defaults (20 for test, 10 for production)
    assert(config.database.maxPool === 20, `Database pool max configured correctly for test mode: ${config.database.maxPool}`);

    // =========================================================================
    // PART D: HEALTH & READINESS PROBES
    // =========================================================================
    console.log('\n--- PART D: Health & Readiness Probes ---');

    const app = createServer();
    testServer = app.listen(0);
    const port = (testServer.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Liveness probe (/health/live)
    const liveRes = await axios.get(`${baseUrl}/health/live`);
    assert(liveRes.status === 200, 'GET /health/live returns 200 OK');
    assert(liveRes.data.status === 'ok', "Liveness status reports 'ok'");
    assert(typeof liveRes.data.uptimeSeconds === 'number', 'Liveness payload includes uptimeSeconds');
    assert(typeof liveRes.data.timestamp === 'string', 'Liveness payload includes timestamp');

    // 2. Readiness probe (/health/ready) when dependencies are healthy
    const readyRes = await axios.get(`${baseUrl}/health/ready`);
    assert(readyRes.status === 200, 'GET /health/ready returns 200 OK when healthy');
    assert(readyRes.data.status === 'ready', "Readiness status reports 'ready'");
    assert(readyRes.data.dependencies?.postgres === 'connected', 'PostgreSQL dependency is connected');
    assert(readyRes.data.dependencies?.redis === 'connected', 'Redis dependency is connected');

    // 3. Legacy / Extension Health (/api/health)
    const apiHealthRes = await axios.get(`${baseUrl}/api/health`);
    assert(apiHealthRes.status === 200, 'GET /api/health returns 200 OK');
    assert(apiHealthRes.data.postgresConnected === true, 'api/health reports postgresConnected: true');
    assert(apiHealthRes.data.redisConnected === true, 'api/health reports redisConnected: true');

    // =========================================================================
    // PART E: SECURITY HEADERS, BODY LIMITS & RATE LIMITING
    // =========================================================================
    console.log('\n--- PART E: Security Headers, Body Limits & Rate Limiting ---');

    // 1. Security Headers
    assert(readyRes.headers['x-content-type-options'] === 'nosniff', 'X-Content-Type-Options is nosniff');
    assert(readyRes.headers['x-frame-options'] === 'DENY', 'X-Frame-Options is DENY');
    assert(readyRes.headers['x-xss-protection'] === '1; mode=block', 'X-XSS-Protection is enabled');
    assert(readyRes.headers['referrer-policy'] === 'strict-origin-when-cross-origin', 'Referrer-Policy is strict-origin');

    // 2. Rate Limiting Middleware
    const { createRateLimiter } = await import('../src/api/middleware/rate-limiter');
    const customLimiter = createRateLimiter({
      windowMs: 5000,
      maxRequests: 3,
      skipInTest: false,
    });

    const mockReq: any = { ip: '192.168.1.100', headers: {} };
    let rateLimitBlocked = false;
    let lastStatusCode = 200;

    for (let i = 0; i < 5; i++) {
      const mockRes: any = {
        statusCode: 200,
        headers: {} as Record<string, any>,
        setHeader: (k: string, v: any) => { mockRes.headers[k] = v; },
        status: (code: number) => {
          lastStatusCode = code;
          return {
            json: (payload: any) => {
              if (code === 429) rateLimitBlocked = true;
            },
          };
        },
      };
      customLimiter(mockReq, mockRes, () => {});
    }

    assert(rateLimitBlocked === true, 'Rate limiter blocks requests exceeding maxRequests with 429');
    assert(lastStatusCode === 429, 'Rate limiter returns HTTP 429 status code');

    // =========================================================================
    // PART F: DISTRIBUTED DATABASE MIGRATION ENGINE & ADVISORY LOCKS
    // =========================================================================
    console.log('\n--- PART F: Database Migration Engine & Advisory Locking ---');

    // Verify advisory lock constant
    assert(MIGRATION_LOCK_ID === 74213904, `Migration advisory lock ID is 74213904 (got: ${MIGRATION_LOCK_ID})`);

    // Run migrations
    const migResult = await runMigrations();
    assert(Array.isArray(migResult.applied), 'runMigrations returns applied array');
    assert(Array.isArray(migResult.skipped), 'runMigrations returns skipped array');

    // Verify schema_migrations table exists and records applied versions
    const migRows = await query('SELECT version, name FROM schema_migrations;');
    assert(migRows.rows.length >= 1, `schema_migrations table has at least 1 record (found: ${migRows.rows.length})`);
    assert(migRows.rows.some((r) => r.version === '001'), "schema_migrations contains version '001'");

    // Second run must be completely idempotent (skips already applied migrations)
    const secondMigResult = await runMigrations();
    assert(secondMigResult.applied.length === 0, 'Subsequent migration run applied 0 migrations (idempotent)');
    assert(secondMigResult.skipped.includes('001'), "Subsequent run skipped version '001'");

    // =========================================================================
    // PART G: SECRETS LEAKAGE PROTECTION
    // =========================================================================
    console.log('\n--- PART G: Secret Leakage & Payload Protection ---');

    // Verify /api/metrics does not leak database connection strings or passwords
    const { config: liveConfig } = await import('../src/config/env');
    liveConfig.adminApiKey = 'test-stage9-secret-token-key-1234';

    const metricsRes = await axios.get(`${baseUrl}/api/metrics`, {
      headers: { 'x-admin-token': 'test-stage9-secret-token-key-1234' },
    });
    assert(metricsRes.status === 200, 'GET /api/metrics authenticated returns 200');

    const metricsPayload = JSON.stringify(metricsRes.data);
    assert(!metricsPayload.includes('leetroot_secret'), 'Database password is never exposed in metrics payload');
    assert(!metricsPayload.includes('test-stage9-secret'), 'Admin token is never echoed in metrics payload');
    assert(!metricsPayload.includes('nvapi-'), 'NVIDIA API key is never exposed in metrics payload');

    liveConfig.adminApiKey = '';

    console.log(`\n🎉 STAGE 9 TEST SUITE: ALL ${passedTests}/${totalTests} ASSERTIONS PASSED PERFECTLY!\n`);
  } finally {
    console.log('--- Cleaning Up Stage 9 Test Resources ---');

    if (testServer) {
      try {
        testServer.close();
      } catch {}
    }

    try {
      await closeRedis();
      await closeDb();
    } catch {}

    console.log('[Cleanup] Test server, Redis, and database connections closed cleanly.\n');
  }
}

runStage9Tests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Stage 9 Readiness Tests failed:', err);
    process.exit(1);
  });
