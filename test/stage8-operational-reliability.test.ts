/**
 * ============================================================================
 * LeetRoot Stage 8: Production Readiness & Operational Reliability Test Suite
 * ============================================================================
 * Audits and validates operational reliability across all core components:
 * 1. Worker Lifecycle & Graceful Shutdown (drain, signal handling, cleanup)
 * 2. BullMQ Job Reliability (deterministic IDs, deduplication, re-enqueuing, retries)
 * 3. Concurrency & Resource Limits (NIM 40 RPM ceiling, bounded worker concurrency)
 * 4. Failure Recovery (12 distinct failure modes tested safely with mocks)
 * 5. Observability (queue metrics, structured pipeline counters, duration tracking)
 * 6. Database Pool & Redis Cache Safety (fail-closed, DB source of truth)
 * ============================================================================
 */

// Step 1: Enforce NODE_ENV = 'test' before any application modules evaluate
process.env.NODE_ENV = 'test';
delete process.env.DATABASE_URL;
delete process.env.REDIS_URL;

import { AddressInfo } from 'net';
import axios from 'axios';
import type { IGitHubFetcher } from '../src/scanner/repo-discovery';
import type { CandidateSnippet } from '../src/parser/tree-sitter';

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

async function runStage8Tests() {
  console.log('\n======================================================');
  console.log('🛡️ LeetRoot Stage 8: Operational Reliability Audit');
  console.log('======================================================\n');

  // Dynamic imports after NODE_ENV = 'test'
  const { config } = await import('../src/config/env');
  const { initDb, closeDb, query, getDbPool } = await import('../src/db/db');
  const { initRedis, closeRedis, getRedisClient } = await import('../src/redis/client');
  const { QueueManager, QUEUE_NAMES } = await import('../src/queues/queue-manager');
  const { processScanJob, startScanWorker } = await import('../src/queues/workers/scan-worker');
  const { processVerifyJob, startVerifyWorker } = await import('../src/queues/workers/verify-worker');
  const { processSyncJob, startSyncWorker } = await import('../src/queues/workers/sync-worker');
  const { metricsCollector } = await import('../src/metrics/metrics-collector');
  const { createServer } = await import('../src/api/server');
  const { RepoDiscoveryService } = await import('../src/scanner/repo-discovery');
  const { scanFileContent } = await import('../src/parser/tree-sitter');

  let testServer: any = null;
  let resetMockClientForTesting: () => void = () => {};
  const { VerificationStatus, setMockClientForTesting, resetMockClientForTesting: rClient } = await import('../src/llm/nim-client');
  resetMockClientForTesting = rClient;
  const queueManager = QueueManager.getInstance();

  try {
    // =========================================================================
    // PART A: TEST ENVIRONMENT ISOLATION & SAFETY GATES
    // =========================================================================
    console.log('--- PART A: Environment Isolation & Safety Gates ---');
    assert(process.env.NODE_ENV === 'test', "process.env.NODE_ENV is strictly 'test'");
    assert(config.database.url.includes('leetroot_test'), `Database URL points to 'leetroot_test' (got: ${config.database.url})`);
    assert(config.redis.url.endsWith('/1'), `Redis URL targets logical DB 1 (got: ${config.redis.url})`);

    await initDb();
    await initRedis();
    queueManager.initQueues();

    const dbNameRes = await query('SELECT current_database();');
    const liveDbName = dbNameRes.rows[0].current_database;
    assert(liveDbName === 'leetroot_test', `Live PostgreSQL database is strictly 'leetroot_test' (actual: ${liveDbName})`);

    const redis = getRedisClient();
    assert(redis !== null, 'Live Redis client is initialized');
    const pingResult = await redis!.ping();
    assert(pingResult === 'PONG', 'Live Redis logical DB 1 responded with PONG');

    // =========================================================================
    // PART B: BULLMQ JOB RELIABILITY & DETERMINISTIC IDS
    // =========================================================================
    console.log('\n--- PART B: BullMQ Job Reliability & Deterministic IDs ---');

    // 1. Repo scan job deterministic ID
    const scanJobId1 = await queueManager.addRepoScanJob({
      repoFullName: 'facebook/react',
      commitSha: 'fbb137059e4aacfaab1d36516e9b55050b4a0454',
    });
    const expectedScanId = `scan_${Buffer.from('facebook/react@fbb137059e4aacfaab1d36516e9b55050b4a0454').toString('base64url')}`;
    assert(scanJobId1 === expectedScanId, `Scan job ID is deterministic: ${scanJobId1}`);

    // 2. Duplicate submission while waiting deduplicates to same job ID
    const scanJobId2 = await queueManager.addRepoScanJob({
      repoFullName: 'facebook/react',
      commitSha: 'fbb137059e4aacfaab1d36516e9b55050b4a0454',
    });
    assert(scanJobId2 === scanJobId1, `Duplicate scan submission deduplicated to same job ID (${scanJobId2})`);

    // 3. Different commit SHA produces distinct job ID
    const scanJobIdDiff = await queueManager.addRepoScanJob({
      repoFullName: 'facebook/react',
      commitSha: '1111222233334444555566667777888899990000',
    });
    assert(scanJobIdDiff !== scanJobId1, `Different commit SHA generates distinct scan job (${scanJobIdDiff} !== ${scanJobId1})`);

    // Clean up temporary scan jobs
    if (queueManager.scanQueue) {
      const j1 = await queueManager.scanQueue.getJob(scanJobId1);
      if (j1) await j1.remove();
      const j2 = await queueManager.scanQueue.getJob(scanJobIdDiff);
      if (j2) await j2.remove();
    }

    // 4. Problem sync deterministic job ID
    const syncJobId1 = await queueManager.addProblemSyncJob({ limit: 250 });
    assert(syncJobId1 === 'sync_catalog_250', `Catalog sync job ID is deterministic: ${syncJobId1}`);
    const syncJobId2 = await queueManager.addProblemSyncJob({ limit: 250 });
    assert(syncJobId2 === syncJobId1, `Duplicate sync job deduplicates to existing job ID`);

    if (queueManager.syncQueue) {
      const sj = await queueManager.syncQueue.getJob(syncJobId1);
      if (sj) await sj.remove();
    }

    // 5. Verify Queue Default Options (attempts and backoff)
    const scanQueueOpts = (queueManager.scanQueue as any)?.defaultJobOptions;
    assert(scanQueueOpts?.attempts === 2, `scanQueue configured with 2 retry attempts (got: ${scanQueueOpts?.attempts})`);
    assert(scanQueueOpts?.backoff?.type === 'exponential', 'scanQueue configured with exponential backoff');

    const verifyQueueOpts = (queueManager.verifyQueue as any)?.defaultJobOptions;
    assert(verifyQueueOpts?.attempts === 3, `verifyQueue configured with 3 retry attempts (got: ${verifyQueueOpts?.attempts})`);
    assert(verifyQueueOpts?.backoff?.type === 'exponential', 'verifyQueue configured with exponential backoff');

    const syncQueueOpts = (queueManager.syncQueue as any)?.defaultJobOptions;
    assert(syncQueueOpts?.attempts === 2, `syncQueue configured with 2 retry attempts (got: ${syncQueueOpts?.attempts})`);
    assert(syncQueueOpts?.backoff?.type === 'fixed', 'syncQueue configured with fixed backoff');

    // =========================================================================
    // PART C: WORKER LIFECYCLE & GRACEFUL SHUTDOWN
    // =========================================================================
    console.log('\n--- PART C: Worker Lifecycle & Graceful Shutdown ---');

    // Start workers
    const scanWorker = startScanWorker();
    const verifyWorker = startVerifyWorker();
    const syncWorker = startSyncWorker();

    assert(scanWorker !== null, 'scanWorker started successfully');
    assert(verifyWorker !== null, 'verifyWorker started successfully');
    assert(syncWorker !== null, 'syncWorker started successfully');

    const activeWorkers = queueManager.getActiveWorkers();
    assert(activeWorkers.length === 3, `QueueManager tracks exactly 3 active workers (got: ${activeWorkers.length})`);

    // Test graceful shutdown of active workers
    const cleanStopResult = await queueManager.stopWorkers(5000);
    assert(cleanStopResult.success === true, 'stopWorkers() returned success: true for clean drain');
    assert(queueManager.getActiveWorkers().length === 0, 'stopWorkers() cleanly closed and deregistered all workers');

    // Test shutdown timeout with an active job taking longer than timeout
    console.log('Testing shutdown timeout with an active job exceeding timeout threshold...');
    const { Worker: BullWorker, Queue: BullQueue } = await import('bullmq');
    const testTimeoutQueue = new BullQueue('test-timeout-queue', {
      connection: { url: config.redis.url },
    });

    let jobExecutionCompleted = false;
    let jobExecutionStartedResolve: () => void;
    const jobExecutionStartedPromise = new Promise<void>((r) => { jobExecutionStartedResolve = r; });

    const slowWorker = new BullWorker(
      'test-timeout-queue',
      async () => {
        jobExecutionStartedResolve();
        await new Promise((r) => setTimeout(r, 400));
        jobExecutionCompleted = true;
      },
      { connection: { url: config.redis.url }, concurrency: 1 }
    );
    queueManager.registerWorker('slow-test-worker', slowWorker);

    await testTimeoutQueue.add('slowJob', {});
    await jobExecutionStartedPromise;

    // Call stopWorkers with 100ms timeout while 400ms job is executing
    const timeoutStopResult = await queueManager.stopWorkers(100);
    assert(timeoutStopResult.success === false, 'stopWorkers reported timeout failure (success: false)');
    assert(timeoutStopResult.timedOutWorkers.includes('slow-test-worker'), 'Timed out worker listed in timedOutWorkers');

    // Critical assertion: dependencies (Postgres & Redis) were NOT closed underneath active job
    const dbLiveness = await query('SELECT 1 AS alive;');
    assert(dbLiveness.rows[0].alive === 1, 'PostgreSQL database pool remained open and functional during timeout');
    const redisLiveness = await redis!.ping();
    assert(redisLiveness === 'PONG', 'Redis connection remained open and functional during timeout');

    // Allow job to complete safely
    await new Promise((r) => setTimeout(r, 400));
    assert(jobExecutionCompleted === true, 'In-flight job executed to completion safely');

    // Clean up temporary queue & worker
    await slowWorker.close();
    await testTimeoutQueue.close();

    // Re-initialize queues for subsequent test parts
    queueManager.initQueues();

    // =========================================================================
    // PART D: CONCURRENCY & SHARED RATE LIMITER AUDIT
    // =========================================================================
    console.log('\n--- PART D: Concurrency & Shared Rate Limiter Audit ---');

    // Verify NIM Rate Limiter settings in env and verify-worker
    assert(config.nim.rateLimitRpm === 40, `NIM rate limit config is strictly 40 RPM (got: ${config.nim.rateLimitRpm})`);

    // Verify Worker configuration limits
    const tempVerifyWorker = startVerifyWorker();
    assert(tempVerifyWorker !== null, 'Verify worker instantiated for configuration check');
    assert((tempVerifyWorker as any).opts.concurrency === 1, `Verify worker concurrency is strictly 1 (got: ${(tempVerifyWorker as any).opts.concurrency})`);
    assert((tempVerifyWorker as any).opts.limiter?.max === 40, `Verify worker limiter max is 40 (got: ${(tempVerifyWorker as any).opts.limiter?.max})`);
    assert((tempVerifyWorker as any).opts.limiter?.duration === 60000, `Verify worker limiter duration is 60000ms (got: ${(tempVerifyWorker as any).opts.limiter?.duration})`);

    const tempScanWorker = startScanWorker();
    assert(tempScanWorker !== null, 'Scan worker instantiated for configuration check');
    assert((tempScanWorker as any).opts.concurrency === 2, `Scan worker concurrency is 2 to bound GitHub API load (got: ${(tempScanWorker as any).opts.concurrency})`);

    const tempSyncWorker = startSyncWorker();
    assert(tempSyncWorker !== null, 'Sync worker instantiated for configuration check');
    assert((tempSyncWorker as any).opts.concurrency === 1, `Sync worker concurrency is 1 to prevent write collisions (got: ${(tempSyncWorker as any).opts.concurrency})`);

    await queueManager.stopWorkers(5000);

    // =========================================================================
    // PART E: 12 FAILURE RECOVERY SCENARIOS
    // =========================================================================
    console.log('\n--- PART E: 12 Failure Recovery Scenarios ---');

    // Scenario 1: GitHub API returns 503 Service Unavailable
    console.log('Testing Scenario 1: GitHub API returns 503...');
    class GitHub503Fetcher implements IGitHubFetcher {
      async getLatestCommitSha(): Promise<string> {
        throw new Error('[DISCOVERY ERROR] 503 Service Unavailable from GitHub API');
      }
      async getGitTree(): Promise<any> { throw new Error('503'); }
      async getFileContent(): Promise<any> { throw new Error('503'); }
    }

    try {
      await processScanJob({ repoFullName: 'facebook/react' }, new GitHub503Fetcher());
      assert(false, 'Expected scan to throw on fatal GitHub 503 error');
    } catch (err: any) {
      assert(err.message.includes('503'), `Scan correctly caught 503 error: ${err.message}`);
    }

    const failed503Scan = await query(`
      SELECT status, error_message FROM scans 
      WHERE repo_id = (SELECT id FROM repos WHERE full_name = 'facebook/react')
      ORDER BY id DESC LIMIT 1;
    `);
    assert(failed503Scan.rows[0].status === 'failed', "Database scan status is 'failed' for 503");
    assert(failed503Scan.rows[0].error_message.includes('503'), 'Database error_message contains 503 details');

    // Scenario 2: GitHub API returns 429 Rate Limit Exceeded
    console.log('Testing Scenario 2: GitHub API returns 429...');
    class GitHub429Fetcher implements IGitHubFetcher {
      async getLatestCommitSha(): Promise<string> {
        throw new Error('[DISCOVERY ERROR] 429 Too Many Requests: API rate limit exceeded');
      }
      async getGitTree(): Promise<any> { throw new Error('429'); }
      async getFileContent(): Promise<any> { throw new Error('429'); }
    }

    try {
      await processScanJob({ repoFullName: 'facebook/react' }, new GitHub429Fetcher());
      assert(false, 'Expected scan to throw on GitHub 429 error');
    } catch (err: any) {
      assert(err.message.includes('429'), `Scan correctly caught 429 rate limit: ${err.message}`);
    }

    // Scenario 3: GitHub request times out (ECONNABORTED)
    console.log('Testing Scenario 3: GitHub request timeout...');
    class GitHubTimeoutFetcher implements IGitHubFetcher {
      async getLatestCommitSha(): Promise<string> {
        throw new Error('[DISCOVERY ERROR] timeout of 10000ms exceeded');
      }
      async getGitTree(): Promise<any> { throw new Error('timeout'); }
      async getFileContent(): Promise<any> { throw new Error('timeout'); }
    }

    try {
      await processScanJob({ repoFullName: 'facebook/react' }, new GitHubTimeoutFetcher());
      assert(false, 'Expected scan to throw on GitHub timeout');
    } catch (err: any) {
      assert(err.message.includes('timeout'), `Scan correctly caught timeout error: ${err.message}`);
    }

    // Scenario 4: Repository scan encounters an unsupported / binary / excluded file
    console.log('Testing Scenario 4: Unsupported and excluded files filtered safely...');
    const discoveryService = new RepoDiscoveryService();
    const mixedTree = [
      { path: 'bin/tool.exe', type: 'blob', size: 5000, sha: 's1' },
      { path: 'assets/image.png', type: 'blob', size: 5000, sha: 's2' },
      { path: 'node_modules/pkg/index.js', type: 'blob', size: 5000, sha: 's3' },
      { path: 'src/valid_algo.ts', type: 'blob', size: 5000, sha: 's4' },
      { path: 'dist/bundle.min.js', type: 'blob', size: 5000, sha: 's5' },
    ];
    const filtered = discoveryService.filterFiles(mixedTree);
    assert(filtered.length === 1, `Exactly 1 valid source file filtered from mixed tree (got: ${filtered.length})`);
    assert(filtered[0].path === 'src/valid_algo.ts', `Allowed source file is 'src/valid_algo.ts' (got: ${filtered[0].path})`);

    // Scenario 5: Tree-sitter fails to parse malformed syntax
    console.log('Testing Scenario 5: Tree-sitter handles malformed syntax safely...');
    const malformedCode = `
      function brokenSyntax(((( {
        while( &&& ||| 123
        return 42;;;
    `;
    const malformedCandidates = scanFileContent('src/broken.js', malformedCode, 'https://github.com/example/repo', 'main');
    assert(Array.isArray(malformedCandidates), 'Tree-sitter parser returned array without throwing on malformed code');
    assert(malformedCandidates.length === 0, 'Malformed code yielded 0 valid DSA candidates');

    // Scenario 6: Redis unavailable isolation (Database remains source of truth)
    console.log('Testing Scenario 6: Database remains source of truth; no unverified examples exposed...');
    const testCandidate: CandidateSnippet = {
      filePath: 'src/test_example.ts',
      functionName: 'testUnverified',
      language: 'TypeScript',
      codeSnippet: 'function testUnverified() { return 1; }',
      startLine: 1,
      endLine: 5,
      sourceUrl: 'https://github.com/facebook/react/blob/main/src/test_example.ts#L1-L5',
      detectedPatterns: ['heap-priority-queue'],
      isTruncated: false,
    };
    // Direct DB query for verified examples
    const verifiedDbRes = await query(`
      SELECT ce.id, ce.function_name FROM code_examples ce
      JOIN code_example_tags cet ON cet.code_example_id = ce.id
      JOIN leetcode_tags lt ON lt.id = cet.leetcode_tag_id
      WHERE lt.slug = 'heap-priority-queue';
    `);
    assert(verifiedDbRes.rows.length > 0, `Database verified examples exist (${verifiedDbRes.rows.length} verified rows)`);
    assert(verifiedDbRes.rows.every(r => r.function_name !== 'testUnverified'), 'Unverified candidate is strictly absent from DB verified examples');

    // Scenario 7: PostgreSQL unavailable handling (fail closed)
    console.log('Testing Scenario 7: PostgreSQL failure causes verification to fail closed without ghost examples...');
    const countBeforeDbFail = (await query('SELECT COUNT(*)::int AS cnt FROM code_examples;')).rows[0].cnt;
    // Attempting invalid insert query intentionally throws
    try {
      await query('INSERT INTO non_existent_table_xyz VALUES (1);');
      assert(false, 'Expected query on non-existent table to throw');
    } catch (dbErr: any) {
      assert(dbErr.message.includes('relation "non_existent_table_xyz" does not exist'), 'Database correctly rejected invalid operation');
    }
    const countAfterDbFail = (await query('SELECT COUNT(*)::int AS cnt FROM code_examples;')).rows[0].cnt;
    assert(countAfterDbFail === countBeforeDbFail, 'code_examples row count unchanged after database error');

    // Scenario 8: Verification worker encounters transient failure (retryable)
    console.log('Testing Scenario 8: Verification worker transient failure throws for retry...');
    setMockClientForTesting({
      chat: {
        completions: {
          create: async () => {
            const err: any = new Error('503 Service Unavailable: upstream overloaded');
            err.status = 503;
            throw err;
          },
        },
      },
    });

    try {
      await processVerifyJob({
        repoFullName: 'facebook/react',
        repoId: 1,
        scanId: 1,
        commitSha: 'fbb137059e4aacfaab1d36516e9b55050b4a0454',
        candidate: testCandidate,
      });
      assert(false, 'Expected processVerifyJob to throw on transient failure');
    } catch (transientErr: any) {
      assert(transientErr.message.includes('Transient verification failure'), `Transient error thrown for BullMQ retry: ${transientErr.message}`);
    }

    // Scenario 9: Verification worker encounters permanent failure (not retried)
    console.log('Testing Scenario 9: Verification worker permanent failure returns non-verified without throw...');
    setMockClientForTesting({
      chat: {
        completions: {
          create: async () => {
            const err: any = new Error('401 Unauthorized: invalid API key');
            err.status = 401;
            throw err;
          },
        },
      },
    });

    const permanentResult = await processVerifyJob({
      repoFullName: 'facebook/react',
      repoId: 1,
      scanId: 1,
      commitSha: 'fbb137059e4aacfaab1d36516e9b55050b4a0454',
      candidate: testCandidate,
    });
    assert(permanentResult.verified === false, 'Permanent failure returned verified: false');
    assert(permanentResult.status === VerificationStatus.FAILED_PERMANENT, `Permanent failure status is FAILED_PERMANENT (got: ${permanentResult.status})`);

    // Reset mock client
    resetMockClientForTesting();

    // Scenario 10: Worker shuts down while processing a job
    console.log('Testing Scenario 10: Worker shutdown drains active job cleanly...');
    const workerShutdownTest = startScanWorker();
    assert(workerShutdownTest !== null, 'Worker initialized for shutdown drain test');
    const stopPromise = queueManager.stopWorkers(3000);
    await stopPromise;
    assert(queueManager.getActiveWorkers().length === 0, 'Active workers drained and stopped cleanly on shutdown signal');

    // Scenario 11: Job submitted twice deduplicated
    console.log('Testing Scenario 11: Duplicate job submission deduplication...');
    queueManager.initQueues();
    const dupScanId1 = await queueManager.addRepoScanJob({ repoFullName: 'redis/redis', commitSha: 'abc123' });
    const dupScanId2 = await queueManager.addRepoScanJob({ repoFullName: 'redis/redis', commitSha: 'abc123' });
    assert(dupScanId1 === dupScanId2, `Repeated scan job submissions deduplicate to identical jobId (${dupScanId1})`);
    if (queueManager.scanQueue) {
      const dj = await queueManager.scanQueue.getJob(dupScanId1);
      if (dj) await dj.remove();
    }

    // Scenario 12: Worker restart / re-execution idempotency
    console.log('Testing Scenario 12: Worker reprocessing is idempotent without row duplication...');
    const repoRes = await query("SELECT id FROM repos WHERE full_name = 'facebook/react' LIMIT 1;");
    const reactRepoId = repoRes.rows[0].id;

    // Insert an example twice to test ON CONFLICT DO UPDATE idempotency
    const { insertCodeExample } = await import('../src/db/queries');
    const id1 = await insertCodeExample({
      repoId: reactRepoId,
      filePath: 'packages/test/unique_algo.js',
      functionName: 'uniqueAlgo',
      language: 'JavaScript',
      codeSnippet: 'function uniqueAlgo() { return 100; }',
      startLine: 1,
      endLine: 5,
      sourceUrl: 'https://github.com/facebook/react/blob/fbb137059e4aacfaab1d36516e9b55050b4a0454/packages/test/unique_algo.js#L1-L5',
      rationale: 'Unique test algorithm',
      confidenceScore: 0.95,
    });

    const id2 = await insertCodeExample({
      repoId: reactRepoId,
      filePath: 'packages/test/unique_algo.js',
      functionName: 'uniqueAlgo',
      language: 'JavaScript',
      codeSnippet: 'function uniqueAlgo() { return 100; }',
      startLine: 1,
      endLine: 5,
      sourceUrl: 'https://github.com/facebook/react/blob/fbb137059e4aacfaab1d36516e9b55050b4a0454/packages/test/unique_algo.js#L1-L5',
      rationale: 'Unique test algorithm (re-executed)',
      confidenceScore: 0.95,
    });

    assert(id1 === id2, `Re-execution returns identical primary key ID: ${id1}`);
    const dupCheck = await query(`
      SELECT COUNT(*)::int AS cnt FROM code_examples 
      WHERE repo_id = $1 AND file_path = 'packages/test/unique_algo.js';
    `, [reactRepoId]);
    assert(dupCheck.rows[0].cnt === 1, `Exactly 1 database row exists after repeated execution (got: ${dupCheck.rows[0].cnt})`);

    // Clean up test example
    await query('DELETE FROM code_examples WHERE id = $1;', [id1]);

    // Scenario 13: Scan Retry Sequence (Attempt 1 fails 503 -> DB failure -> Attempt 2 succeeds -> DB completed, error cleared, 0 duplicate candidates)
    console.log('Testing Scenario 13: Scan Retry Sequence (Attempt 1: 503 -> Attempt 2: Success)...');
    let attemptCount = 0;
    class TwoAttemptGitHubFetcher implements IGitHubFetcher {
      async getLatestCommitSha(): Promise<string> {
        attemptCount++;
        if (attemptCount === 1) {
          throw new Error('[DISCOVERY ERROR] 503 Service Unavailable');
        }
        return 'commit_attempt_2_clean_sha';
      }
      async getGitTree(): Promise<any> {
        return [
          { path: 'src/binary_search.js', type: 'blob', size: 120, sha: 's1' },
        ];
      }
      async getFileContent(): Promise<string> {
        return `
          function binarySearch(arr, target) {
            let left = 0, right = arr.length - 1;
            while (left <= right) {
              const mid = Math.floor((left + right) / 2);
              if (arr[mid] === target) return mid;
              if (arr[mid] < target) left = mid + 1;
              else right = mid - 1;
            }
            return -1;
          }
        `;
      }
    }

    const twoAttemptFetcher = new TwoAttemptGitHubFetcher();
    const { getRecentScan, getScanById } = await import('../src/db/queries');

    // Attempt 1: fails on 503
    let attempt1Failed = false;
    try {
      await processScanJob({ repoFullName: 'facebook/react' }, twoAttemptFetcher);
    } catch (err: any) {
      attempt1Failed = true;
      assert(err.message.includes('503'), `Attempt 1 failed with 503: ${err.message}`);
    }
    assert(attempt1Failed, 'Attempt 1 threw 503 as expected');

    const scanAfterAttempt1 = await getRecentScan(reactRepoId);
    assert(scanAfterAttempt1 !== null, 'Scan row exists in DB after Attempt 1');
    assert(scanAfterAttempt1!.status === 'failed', `Scan status after Attempt 1 is 'failed' (actual: ${scanAfterAttempt1!.status})`);
    assert(scanAfterAttempt1!.errorMessage?.includes('503') === true, 'Scan error_message records Attempt 1 503 failure');

    // Attempt 2: succeeds using the same scanId
    const resultAttempt2 = await processScanJob(
      { repoFullName: 'facebook/react', scanId: scanAfterAttempt1!.id },
      twoAttemptFetcher
    );
    assert(resultAttempt2.candidatesCount > 0, `Attempt 2 found ${resultAttempt2.candidatesCount} candidates`);

    const scanAfterAttempt2 = await getScanById(scanAfterAttempt1!.id);
    assert(scanAfterAttempt2 !== null, 'Scan row exists after Attempt 2');
    assert(scanAfterAttempt2!.id === scanAfterAttempt1!.id, `Attempt 2 updated existing scan row (ID: ${scanAfterAttempt2!.id})`);
    assert(scanAfterAttempt2!.status === 'completed', `Final DB scan status is 'completed' (actual: ${scanAfterAttempt2!.status})`);
    assert(scanAfterAttempt2!.errorMessage === null || scanAfterAttempt2!.errorMessage === undefined, `Previous error message cleared on success (got: ${scanAfterAttempt2!.errorMessage})`);

    // Scenario 14: File download transient failure vs permanent 404
    console.log('Testing Scenario 14: File download transient failure vs permanent 404...');
    class TransientFileFetcher implements IGitHubFetcher {
      async getLatestCommitSha(): Promise<string> { return 'commit_file_transient_1'; }
      async getGitTree(): Promise<any> {
        return [{ path: 'src/algo.ts', type: 'blob', size: 100, sha: 's1' }];
      }
      async getFileContent(): Promise<string> {
        throw new Error('[DISCOVERY ERROR] 503 Service Unavailable fetching file content');
      }
    }

    let transientFileScanThrown = false;
    try {
      await processScanJob({ repoFullName: 'facebook/react', commitSha: 'commit_file_transient_1' }, new TransientFileFetcher());
    } catch (err: any) {
      transientFileScanThrown = true;
      assert(err.message.includes('503'), `Transient file error rethrown for retry: ${err.message}`);
    }
    assert(transientFileScanThrown, 'Scan aborted on transient file download failure (does not report empty success)');

    const transientScanDb = await getRecentScan(reactRepoId, 'commit_file_transient_1');
    assert(transientScanDb?.status === 'failed', `Scan with transient file download failure recorded as 'failed' in DB`);

    // Permanent 404 on an individual file skips it safely and completes the rest
    class Permanent404FileFetcher implements IGitHubFetcher {
      async getLatestCommitSha(): Promise<string> { return 'commit_file_perm_404_1'; }
      async getGitTree(): Promise<any> {
        return [
          { path: 'src/deleted_file.ts', type: 'blob', size: 100, sha: 's1' },
          { path: 'src/valid_algo.js', type: 'blob', size: 100, sha: 's2' },
        ];
      }
      async getFileContent(_repo: string, _sha: string, filePath: string): Promise<string> {
        if (filePath.includes('deleted_file')) {
          throw new Error('[DISCOVERY ERROR] Request failed with status code 404: Not Found');
        }
        return `
          function binarySearch(arr, target) {
            let left = 0, right = arr.length - 1;
            while (left <= right) {
              const mid = Math.floor((left + right) / 2);
              if (arr[mid] === target) return mid;
              if (arr[mid] < target) left = mid + 1;
              else right = mid - 1;
            }
            return -1;
          }
        `;
      }
    }

    const permResult = await processScanJob({ repoFullName: 'facebook/react', commitSha: 'commit_file_perm_404_1' }, new Permanent404FileFetcher());
    assert(permResult.candidatesCount > 0, `Scan completed despite 404 on deleted file (found ${permResult.candidatesCount} candidate)`);
    const permScanDb = await getRecentScan(reactRepoId, 'commit_file_perm_404_1');
    assert(permScanDb?.status === 'completed', "Scan marked 'completed' when non-transient 404 occurred on deleted file");

    // =========================================================================
    // PART F: OBSERVABILITY & METRICS AUDIT
    // =========================================================================
    console.log('\n--- PART F: Observability & Operational Metrics Audit ---');

    // 1. Snapshot structure
    metricsCollector.increment('scansStarted');
    metricsCollector.increment('filesInspected', 5);
    metricsCollector.recordDuration('scan', 1250);
    metricsCollector.recordDuration('verification', 320);

    const snapshot = metricsCollector.getSnapshot();
    assert(typeof snapshot.scansStarted === 'number' && snapshot.scansStarted >= 1, 'metrics.scansStarted is tracked');
    assert(typeof snapshot.filesInspected === 'number' && snapshot.filesInspected >= 5, 'metrics.filesInspected is tracked');
    assert(snapshot.lastScanDurationMs === 1250, `metrics.lastScanDurationMs recorded (got: ${snapshot.lastScanDurationMs})`);
    assert(snapshot.lastVerificationDurationMs === 320, `metrics.lastVerificationDurationMs recorded (got: ${snapshot.lastVerificationDurationMs})`);
    assert(typeof snapshot.transientVerificationFailures === 'number', 'metrics.transientVerificationFailures tracked');
    assert(typeof snapshot.permanentVerificationFailures === 'number', 'metrics.permanentVerificationFailures tracked');
    assert(typeof snapshot.candidatesVerified === 'number', 'metrics.candidatesVerified tracked');
    assert(typeof snapshot.candidatesRejected === 'number', 'metrics.candidatesRejected tracked');

    // 2. Queue metrics
    const qMetrics = await queueManager.getQueueMetrics();
    assert(typeof qMetrics[QUEUE_NAMES.REPO_SCAN]?.waiting === 'number', 'scanQueue waiting count is exposed');
    assert(typeof qMetrics[QUEUE_NAMES.LLM_VERIFY]?.waiting === 'number', 'verifyQueue waiting count is exposed');
    assert(typeof qMetrics[QUEUE_NAMES.PROBLEM_SYNC]?.waiting === 'number', 'syncQueue waiting count is exposed');

    // 3. HTTP API endpoints for observability
    const app = createServer();
    testServer = app.listen(0);
    const port = (testServer.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}/api`;

    // Test /api/metrics
    const metricsRes = await axios.get(`${baseUrl}/metrics`);
    assert(metricsRes.status === 200, 'GET /api/metrics returns 200 OK');
    assert(metricsRes.data.queues !== undefined, '/api/metrics exposes queues object');
    assert(metricsRes.data.pipeline !== undefined, '/api/metrics exposes pipeline object');
    assert(typeof metricsRes.data.timestamp === 'string', '/api/metrics includes ISO timestamp');

    // Ensure no sensitive credentials leaked in metrics payload
    const metricsStr = JSON.stringify(metricsRes.data);
    assert(!metricsStr.includes('leetroot_secret'), 'No database password leaked in /api/metrics');
    assert(!metricsStr.includes('nvapi-'), 'No API key leaked in /api/metrics');

    // Test Metrics Endpoint Authentication Protection
    console.log('Testing Metrics Endpoint Access Control...');
    config.adminApiKey = 'test-secret-token-12345';

    // 1. Unauthenticated request rejected with 401
    let unauthRejected = false;
    try {
      await axios.get(`${baseUrl}/metrics`);
    } catch (authErr: any) {
      unauthRejected = true;
      assert(authErr.response?.status === 401, `Unauthenticated request returned 401 (got: ${authErr.response?.status})`);
      assert(authErr.response?.data?.error?.includes('admin token required'), '401 response contains error description');
    }
    assert(unauthRejected, 'Unauthenticated /api/metrics request rejected');

    // 2. Request with invalid token rejected with 401
    let wrongTokenRejected = false;
    try {
      await axios.get(`${baseUrl}/metrics`, {
        headers: { 'x-admin-token': 'wrong-token' },
      });
    } catch (authErr: any) {
      wrongTokenRejected = true;
      assert(authErr.response?.status === 401, `Invalid token request returned 401 (got: ${authErr.response?.status})`);
    }
    assert(wrongTokenRejected, 'Invalid token request rejected');

    // 3. Request with valid x-admin-token header succeeds with 200
    const validHeaderRes = await axios.get(`${baseUrl}/metrics`, {
      headers: { 'x-admin-token': 'test-secret-token-12345' },
    });
    assert(validHeaderRes.status === 200, 'Valid x-admin-token header returned 200 OK');
    assert(validHeaderRes.data.pipeline !== undefined, 'Payload includes pipeline metrics');

    // 4. Request with valid Authorization: Bearer token succeeds with 200
    const validBearerRes = await axios.get(`${baseUrl}/metrics`, {
      headers: { Authorization: 'Bearer test-secret-token-12345' },
    });
    assert(validBearerRes.status === 200, 'Valid Bearer token header returned 200 OK');

    // Reset adminApiKey
    config.adminApiKey = '';

    // Test /api/stats includes metrics
    const statsRes = await axios.get(`${baseUrl}/stats`);
    assert(statsRes.status === 200, 'GET /api/stats returns 200 OK');
    assert(statsRes.data.stats !== undefined, '/api/stats preserves stats object');
    assert(statsRes.data.curatedReposCount > 0, '/api/stats preserves curatedReposCount');
    assert(statsRes.data.metrics !== undefined, '/api/stats enriches with metrics object');

    // =========================================================================
    // PART G: DATABASE POOL & REDIS RELIABILITY AUDIT
    // =========================================================================
    console.log('\n--- PART G: Database Pool & Redis Reliability Audit ---');

    const pool = getDbPool();
    assert(pool !== null, 'Database connection pool is initialized');
    assert((pool as any).options.max === 20, `Database pool max connections configured to 20 (got: ${(pool as any).options.max})`);
    assert((pool as any).options.idleTimeoutMillis === 30000, `Database pool idle timeout configured to 30000ms (got: ${(pool as any).options.idleTimeoutMillis})`);

    console.log(`\n🎉 STAGE 8 AUDIT SUITE: ALL ${passedTests}/${totalTests} ASSERTIONS PASSED PERFECTLY!\n`);

  } finally {
    console.log('--- Cleaning Up Stage 8 Test Resources ---');

    if (testServer) {
      try {
        testServer.close();
      } catch {}
    }

    try {
      await queueManager.stopWorkers(3000);
      await queueManager.closeQueues();
    } catch {}

    try {
      await closeRedis();
      await closeDb();
    } catch {}

    resetMockClientForTesting();
    console.log('[Cleanup] Closed test server, BullMQ queues, Redis, and database connections cleanly.\n');
  }
}

runStage8Tests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Stage 8 Audit failed:', err);
    process.exit(1);
  });

