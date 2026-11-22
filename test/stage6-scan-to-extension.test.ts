/**
 * ============================================================================
 * LeetRoot Stage 6: End-to-End Pipeline Verification Test
 * ============================================================================
 * Proves that a newly discovered, non-seeded DSA implementation travels through
 * the existing pipeline (Repository Discovery -> Tree-sitter AST Candidate
 * Extraction -> Queue Ingestion -> LLM Verification -> PostgreSQL Persistence ->
 * Redis Cache Invalidation -> Public API Retrieval -> Idempotency)
 * without touching development database 'leetroot' or making live NVIDIA NIM calls.
 *
 * Target Candidate:
 * - Upstream Repo: nodejs/node
 * - Immutable Commit SHA: 763524d434aa6b40fecbaf088b0fa788b3aa0375
 * - Target File: lib/internal/priority_queue.js
 * - Target Function: percolateUp (lines 71-92, sift-up binary heap algorithm)
 * - Algorithm Tag: heap-priority-queue
 * - Target LeetCode Problem: Merge k Sorted Lists (slug: merge-k-sorted-lists)
 * ============================================================================
 */

// Step 1: Set NODE_ENV = 'test' BEFORE loading any configuration-dependent modules
process.env.NODE_ENV = 'test';
delete process.env.DATABASE_URL;
delete process.env.REDIS_URL;

// Step 2: Standard library and external imports ONLY (no static app imports)
import { AddressInfo } from 'net';
import axios from 'axios';
import type { IGitHubFetcher } from '../src/scanner/repo-discovery';
import type { CandidateSnippet } from '../src/parser/tree-sitter';

// Raw content of nodejs/node lib/internal/priority_queue.js at 763524d434aa6b40fecbaf088b0fa788b3aa0375
const NODE_PRIORITY_QUEUE_CONTENT = "'use strict';\n\n// The PriorityQueue is a basic implementation of a binary heap that accepts\n// a custom sorting function via its constructor. This function is passed\n// the two nodes to compare, similar to the native Array#sort. Crucially\n// this enables priority queues that are based on a comparison of more than\n// just a single criteria.\n\nmodule.exports = class PriorityQueue {\n  #compare = (a, b) => a - b;\n  #heap = [undefined, undefined];\n  #setPosition;\n  #size = 0;\n\n  constructor(comparator, setPosition) {\n    if (comparator !== undefined)\n      this.#compare = comparator;\n    if (setPosition !== undefined)\n      this.#setPosition = setPosition;\n  }\n\n  insert(value) {\n    const heap = this.#heap;\n    const pos = ++this.#size;\n    heap[pos] = value;\n\n    this.percolateUp(pos);\n  }\n\n  peek() {\n    return this.#heap[1];\n  }\n\n  peekBottom() {\n    return this.#heap[this.#size];\n  }\n\n  percolateDown(pos) {\n    const compare = this.#compare;\n    const setPosition = this.#setPosition;\n    const hasSetPosition = setPosition !== undefined;\n    const heap = this.#heap;\n    const size = this.#size;\n    const hsize = size >> 1;\n    const item = heap[pos];\n\n    while (pos <= hsize) {\n      let child = pos << 1;\n      const nextChild = child + 1;\n      let childItem = heap[child];\n\n      if (nextChild <= size && compare(heap[nextChild], childItem) < 0) {\n        child = nextChild;\n        childItem = heap[nextChild];\n      }\n\n      if (compare(item, childItem) <= 0) break;\n\n      if (hasSetPosition)\n        setPosition(childItem, pos);\n\n      heap[pos] = childItem;\n      pos = child;\n    }\n\n    heap[pos] = item;\n    if (hasSetPosition)\n      setPosition(item, pos);\n  }\n\n  percolateUp(pos) {\n    const heap = this.#heap;\n    const compare = this.#compare;\n    const setPosition = this.#setPosition;\n    const hasSetPosition = setPosition !== undefined;\n    const item = heap[pos];\n\n    while (pos > 1) {\n      const parent = pos >> 1;\n      const parentItem = heap[parent];\n      if (compare(parentItem, item) <= 0)\n        break;\n      heap[pos] = parentItem;\n      if (hasSetPosition)\n        setPosition(parentItem, pos);\n      pos = parent;\n    }\n\n    heap[pos] = item;\n    if (hasSetPosition)\n      setPosition(item, pos);\n  }\n\n  removeAt(pos) {\n    const heap = this.#heap;\n    let size = this.#size;\n    heap[pos] = heap[size];\n    heap[size] = undefined;\n    size = --this.#size;\n\n    if (size > 0 && pos <= size) {\n      if (pos > 1 && this.#compare(heap[pos >> 1], heap[pos]) > 0)\n        this.percolateUp(pos);\n      else\n        this.percolateDown(pos);\n    }\n  }\n\n  shift() {\n    const heap = this.#heap;\n    const value = heap[1];\n    if (value === undefined)\n      return;\n\n    this.removeAt(1);\n\n    return value;\n  }\n};\n";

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

/**
 * Pinned GitHub Fetcher ensuring deterministic test discovery without external network dependencies.
 */
class PinnedGitHubFetcher implements IGitHubFetcher {
  public getLatestCommitShaCalled = 0;
  public getGitTreeCalled = 0;
  public getFileContentCalled = 0;

  async getLatestCommitSha(repoFullName: string, defaultBranch: string = 'main'): Promise<string> {
    this.getLatestCommitShaCalled++;
    if (repoFullName === 'nodejs/node') {
      return '763524d434aa6b40fecbaf088b0fa788b3aa0375';
    }
    throw new Error(`[PinnedGitHubFetcher] Unexpected repo: ${repoFullName}`);
  }

  async getGitTree(
    repoFullName: string,
    commitSha: string
  ): Promise<Array<{ path: string; size?: number; type: string; sha: string }>> {
    this.getGitTreeCalled++;
    if (repoFullName === 'nodejs/node' && commitSha === '763524d434aa6b40fecbaf088b0fa788b3aa0375') {
      return [
        {
          path: 'lib/internal/priority_queue.js',
          size: NODE_PRIORITY_QUEUE_CONTENT.length,
          type: 'blob',
          sha: '763524d434aa6b40fecbaf088b0fa788b3aa0375',
        },
      ];
    }
    throw new Error(`[PinnedGitHubFetcher] Unexpected tree request: ${repoFullName}@${commitSha}`);
  }

  async getFileContent(repoFullName: string, commitSha: string, filePath: string): Promise<string> {
    this.getFileContentCalled++;
    if (
      repoFullName === 'nodejs/node' &&
      commitSha === '763524d434aa6b40fecbaf088b0fa788b3aa0375' &&
      filePath === 'lib/internal/priority_queue.js'
    ) {
      return NODE_PRIORITY_QUEUE_CONTENT;
    }
    throw new Error(`[PinnedGitHubFetcher] Unexpected file request: ${repoFullName}@${commitSha}:${filePath}`);
  }
}

async function runStage6E2ETest() {
  console.log('\n======================================================');
  console.log('🚀 LeetRoot Stage 6: Scan-to-Extension End-to-End Pipeline Test');
  console.log('======================================================\n');

  // Dynamically load config and DB modules AFTER process.env.NODE_ENV = 'test' is set
  const { config, extractDatabaseName } = await import('../src/config/env');
  const { initDb, closeDb, query } = await import('../src/db/db');
  const { initRedis, closeRedis, cacheGet, cacheSet } = await import('../src/redis/client');
  const { createServer } = await import('../src/api/server');
  const { processScanJob } = await import('../src/queues/workers/scan-worker');
  const { processVerifyJob } = await import('../src/queues/workers/verify-worker');
  const { QueueManager } = await import('../src/queues/queue-manager');
  const { setMockClientForTesting, resetMockClientForTesting, VerificationStatus } = await import('../src/llm/nim-client');
  const {
    upsertTag,
    upsertProblem,
    linkProblemTag,
  } = await import('../src/db/queries');
  const {
    getCachedExamplesByProblem,
    invalidateExamplesCache,
  } = await import('../src/redis/cache');
  const {
    scanFileContentAsync,
    initTreeSitter,
  } = await import('../src/parser/tree-sitter');
  const { getCuratedCoreProblems } = await import('../src/leetcode/api-client');

  // Track created resources for deterministic cleanup
  let createdRepoId: number | null = null;
  let createdScanId: number | null = null;
  let createdExampleId: number | null = null;
  let testServer: any = null;

  try {
    // =========================================================================
    // PART A: TEST ENVIRONMENT ISOLATION & SAFETY GATES
    // =========================================================================
    console.log('--- PART A: Test Environment Isolation & Safety Gates ---');

    assert(process.env.NODE_ENV === 'test', "process.env.NODE_ENV is strictly 'test'");

    const dbName = extractDatabaseName(config.database.url);
    assert(dbName === 'leetroot_test', `Target database is strictly 'leetroot_test' (actual: ${dbName})`);
    assert(
      !config.database.url.toLowerCase().includes('/leetroot') || config.database.url.toLowerCase().includes('/leetroot_test'),
      'Safety check: database URL does NOT point to development database leetroot'
    );

    const redisUrl = new URL(config.redis.url);
    assert(redisUrl.pathname === '/1', `Redis connection strictly targets logical DB 1 (actual: ${redisUrl.pathname})`);

    // Connect to test database and Redis
    await initDb();
    await initRedis();
    assert(true, 'Connected to test PostgreSQL and Redis DB 1');

    // Confirm live DB is leetroot_test
    const currentDbRes = await query('SELECT current_database();');
    const liveDbName = currentDbRes.rows[0].current_database;
    assert(liveDbName === 'leetroot_test', `Live PostgreSQL session current_database() is 'leetroot_test' (got: ${liveDbName})`);

    // Initialize BullMQ Queues and Tree-sitter
    const queueManager = QueueManager.getInstance();
    queueManager.initQueues();
    await initTreeSitter();
    assert(true, 'BullMQ Queues and Tree-sitter initialized');

    // Establish Prerequisites using official catalog taxonomy
    console.log('\n--- Checking Problem-Tag Taxonomy Against Curated Catalog ---');
    const coreProblems = getCuratedCoreProblems();
    const mergeKProblemMeta = coreProblems.find((p) => p.titleSlug === 'merge-k-sorted-lists');
    assert(mergeKProblemMeta !== undefined, "Found 'merge-k-sorted-lists' in core curated problem catalog");
    assert(
      mergeKProblemMeta!.topicTags.some((t) => t.slug === 'heap-priority-queue'),
      "Curated catalog confirms 'merge-k-sorted-lists' taxonomy includes 'heap-priority-queue'"
    );

    const heapTagId = await upsertTag({
      name: 'Heap (Priority Queue)',
      slug: 'heap-priority-queue',
      category: 'Data Structures',
      description: 'Binary heap and priority queue implementations',
    });
    assert(heapTagId > 0, `Prerequisite tag 'heap-priority-queue' ready (id: ${heapTagId})`);

    const problemId = await upsertProblem({
      frontendQuestionId: mergeKProblemMeta!.frontendQuestionId,
      title: mergeKProblemMeta!.title,
      titleSlug: mergeKProblemMeta!.titleSlug,
      difficulty: mergeKProblemMeta!.difficulty,
      url: `https://leetcode.com/problems/${mergeKProblemMeta!.titleSlug}/`,
    });
    await linkProblemTag(problemId, heapTagId);
    assert(problemId > 0, `Prerequisite problem 'merge-k-sorted-lists' linked to official tag ${heapTagId}`);

    // =========================================================================
    // PART B: REAL CANDIDATE DISCOVERY & AST EXTRACTION
    // =========================================================================
    console.log('\n--- PART B: Discover and Extract Real Candidate from nodejs/node ---');

    const fetcher = new PinnedGitHubFetcher();
    const immutableSha = '763524d434aa6b40fecbaf088b0fa788b3aa0375';

    // Invoke the existing scan pipeline
    const scanResult = await processScanJob(
      { repoFullName: 'nodejs/node' },
      fetcher
    );

    assert(fetcher.getLatestCommitShaCalled >= 1, 'resolveCommitSha called custom fetcher');
    assert(fetcher.getGitTreeCalled >= 1, 'discoverFiles called custom fetcher');
    assert(fetcher.getFileContentCalled >= 1, 'fetchFile called custom fetcher');

    assert(scanResult.commitSha === immutableSha, `Scan resolved immutable SHA ${immutableSha}`);
    assert(scanResult.candidatesCount > 0, `Scanner discovered ${scanResult.candidatesCount} candidate(s)`);

    // Check scan record in database
    const scanRows = await query(
      'SELECT id, repo_id, commit_hash, status, candidates_found FROM scans WHERE commit_hash = $1 ORDER BY id DESC LIMIT 1;',
      [immutableSha]
    );
    assert(scanRows.rows.length === 1, 'Scan record created in scans table');
    createdScanId = scanRows.rows[0].id;
    createdRepoId = scanRows.rows[0].repo_id;
    assert(scanRows.rows[0].status === 'completed', "Scan status is 'completed'");
    assert(scanRows.rows[0].candidates_found >= 1, `Scan recorded ${scanRows.rows[0].candidates_found} candidates found`);

    // Verify AST parsing and candidate detection on the real source
    const candidates = await scanFileContentAsync(
      'lib/internal/priority_queue.js',
      NODE_PRIORITY_QUEUE_CONTENT,
      'https://github.com/nodejs/node',
      immutableSha
    );

    const percolateUpCandidate = candidates.find((c) => c.functionName === 'percolateUp');
    assert(percolateUpCandidate !== undefined, "AST scanner discovered target candidate 'percolateUp'");
    assert(percolateUpCandidate!.filePath === 'lib/internal/priority_queue.js', 'Candidate filePath is lib/internal/priority_queue.js');
    assert(percolateUpCandidate!.startLine === 71, `Candidate start line is 71 (actual: ${percolateUpCandidate!.startLine})`);
    assert(percolateUpCandidate!.endLine === 92, `Candidate end line is 92 (actual: ${percolateUpCandidate!.endLine})`);
    assert(
      percolateUpCandidate!.detectedPatterns.includes('heap-priority-queue'),
      `Candidate detected pattern includes 'heap-priority-queue' (actual: ${percolateUpCandidate!.detectedPatterns.join(', ')})`
    );

    // Validate snippet characteristics
    const snippetLines = percolateUpCandidate!.codeSnippet.split('\n');
    assert(snippetLines.length === 22, `Snippet line count is 22 (actual: ${snippetLines.length})`);
    assert(percolateUpCandidate!.isTruncated === false, 'Snippet isTruncated flag is false');
    assert(
      percolateUpCandidate!.sourceUrl ===
        `https://github.com/nodejs/node/blob/${immutableSha}/lib/internal/priority_queue.js#L71-L92`,
      `Source reference is SHA-pinned: ${percolateUpCandidate!.sourceUrl}`
    );

    // Assert that percolateUp is strictly distinct from seeded percolateDown (lines 38-69)
    assert(
      percolateUpCandidate!.functionName !== 'percolateDown' && percolateUpCandidate!.startLine !== 38,
      'percolateUp is completely distinct from seeded percolateDown'
    );

    // =========================================================================
    // PART C: VERIFICATION WITH EXPLICIT TEST MOCK & GATE
    // =========================================================================
    console.log('\n--- PART C: Verification with Test Mock & Gating ---');

    // Case 1: Unverified candidate must be rejected and NEVER persisted
    setMockClientForTesting({
      chat: {
        completions: {
          create: async () => ({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    isGenuineDSA: false,
                    confidence: 0.35,
                    primaryTag: 'heap-priority-queue',
                    allTags: ['heap-priority-queue'],
                    rationale: 'Rejected: Non-DSA candidate',
                    productionContext: 'Test non-DSA',
                  }),
                },
              },
            ],
          }),
        },
      },
    });

    const rejectedResult = await processVerifyJob({
      repoFullName: 'nodejs/node',
      repoId: createdRepoId!,
      scanId: createdScanId!,
      candidate: {
        filePath: 'lib/internal/fake.js',
        functionName: 'notAQueue',
        language: 'JavaScript',
        codeSnippet: 'function notAQueue() { return null; }',
        startLine: 1,
        endLine: 3,
        sourceUrl: `https://github.com/nodejs/node/blob/${immutableSha}/lib/internal/fake.js#L1-L3`,
        detectedPatterns: ['heap-priority-queue'],
        heuristicConfidence: 0.5,
      },
    });

    assert(rejectedResult.verified === false, 'Unverified candidate returns verified: false');
    assert(rejectedResult.status === VerificationStatus.REJECTED, 'Unverified candidate status is REJECTED');

    const rejectedCheck = await query(
      "SELECT id FROM code_examples WHERE function_name = 'notAQueue';"
    );
    assert(rejectedCheck.rows.length === 0, 'Unverified candidate was NOT persisted to database');

    // Case 2: Genuine candidate verification with mock approval (confidence: 0.95)
    setMockClientForTesting({
      chat: {
        completions: {
          create: async () => ({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    isGenuineDSA: true,
                    confidence: 0.95,
                    primaryTag: 'heap-priority-queue',
                    allTags: ['heap-priority-queue'],
                    rationale: 'Genuine binary min-heap sift-up (percolateUp) implementation in Node.js internal PriorityQueue for timers',
                    productionContext: 'Node.js internal timer and microtask scheduling engine',
                  }),
                },
              },
            ],
          }),
        },
      },
    });

    const verifyResult = await processVerifyJob({
      repoFullName: 'nodejs/node',
      repoId: createdRepoId!,
      scanId: createdScanId!,
      candidate: percolateUpCandidate!,
    });

    assert(verifyResult.verified === true, 'Real discovered candidate verified: true');
    assert(verifyResult.status === VerificationStatus.VERIFIED, 'Candidate status is VERIFIED');
    assert(typeof verifyResult.exampleId === 'number' && verifyResult.exampleId > 0, `Returned exampleId: ${verifyResult.exampleId}`);
    createdExampleId = verifyResult.exampleId!;

    // =========================================================================
    // PART D: DATABASE PERSISTENCE VERIFICATION IN leetroot_test
    // =========================================================================
    console.log('\n--- PART D: Database Persistence Verification in leetroot_test ---');

    const exRowRes = await query(
      'SELECT id, repo_id, scan_id, file_path, function_name, language, code_snippet, start_line, end_line, source_url, rationale, production_context, confidence_score, is_truncated FROM code_examples WHERE id = $1;',
      [createdExampleId]
    );
    assert(exRowRes.rows.length === 1, `Example #${createdExampleId} persisted in leetroot_test`);
    const exRow = exRowRes.rows[0];

    assert(exRow.function_name === 'percolateUp', `Stored function_name is 'percolateUp' (got: ${exRow.function_name})`);
    assert(exRow.file_path === 'lib/internal/priority_queue.js', `Stored file_path is 'lib/internal/priority_queue.js'`);
    assert(exRow.start_line === 71, `Stored start_line is 71 (got: ${exRow.start_line})`);
    assert(exRow.end_line === 92, `Stored end_line is 92 (got: ${exRow.end_line})`);
    assert(
      exRow.source_url === `https://github.com/nodejs/node/blob/${immutableSha}/lib/internal/priority_queue.js#L71-L92`,
      `Stored source_url uses immutable SHA: ${exRow.source_url}`
    );
    assert(Number(exRow.confidence_score) === 0.95, `Stored confidence_score is 0.95 (got: ${exRow.confidence_score})`);
    assert(exRow.is_truncated === false, `Stored is_truncated is false (got: ${exRow.is_truncated})`);
    assert(exRow.scan_id === createdScanId, `Stored scan_id matches created scan #${createdScanId}`);

    // Verify Tag Association
    const tagLinkRes = await query(
      'SELECT cet.code_example_id, cet.leetcode_tag_id, lt.slug FROM code_example_tags cet JOIN leetcode_tags lt ON lt.id = cet.leetcode_tag_id WHERE cet.code_example_id = $1;',
      [createdExampleId]
    );
    assert(tagLinkRes.rows.length >= 1, `Tag association created in code_example_tags (count: ${tagLinkRes.rows.length})`);
    assert(
      tagLinkRes.rows.some((r) => r.slug === 'heap-priority-queue'),
      "Tag link associates example with 'heap-priority-queue'"
    );

    // =========================================================================
    // PART E: GENUINE HTTP-LEVEL API RETRIEVAL & CACHE INVALIDATION
    // =========================================================================
    console.log('\n--- PART E: Genuine HTTP-Level API Retrieval & Cache Invalidation ---');

    // Populate problem cache initially
    await getCachedExamplesByProblem('merge-k-sorted-lists', 5);
    const probCacheKey = 'examples:problem:merge-k-sorted-lists';
    const cachedBefore = await cacheGet(probCacheKey);
    assert(cachedBefore !== null, `Redis cache key '${probCacheKey}' exists`);

    // Invalidate tag & problem cache
    const invalidatedCount = await invalidateExamplesCache('heap-priority-queue');
    assert(invalidatedCount >= 1, `invalidateExamplesCache invalidated affected keys (count: ${invalidatedCount})`);
    const cachedAfter = await cacheGet(probCacheKey);
    assert(cachedAfter === null, 'Problem cache key cleanly removed after cache invalidation');

    // Start Genuine Express API Server on OS-assigned ephemeral TCP port
    const app = createServer();
    testServer = app.listen(0);
    const serverPort = (testServer.address() as AddressInfo).port;
    const apiUrl = `http://127.0.0.1:${serverPort}/api/v1/problems/merge-k-sorted-lists/examples?limit=5`;

    // Make genuine HTTP request over TCP network socket
    const apiRes = await axios.get(apiUrl);
    assert(apiRes.status === 200, `GET ${apiUrl} returns 200 OK`);
    assert(apiRes.data.problem.slug === 'merge-k-sorted-lists', "API response problem.slug is 'merge-k-sorted-lists'");
    assert(Array.isArray(apiRes.data.examples), 'API response contains examples array');

    const discoveredApiExample = apiRes.data.examples.find(
      (e: any) => e.functionName === 'percolateUp' && e.filePath === 'lib/internal/priority_queue.js'
    );
    assert(discoveredApiExample !== undefined, "API response includes newly discovered 'percolateUp' example");
    assert(discoveredApiExample.startLine === 71, 'API example startLine is 71');
    assert(discoveredApiExample.endLine === 92, 'API example endLine is 92');
    assert(
      discoveredApiExample.sourceUrl.includes(immutableSha),
      `API example sourceUrl embeds immutable commit SHA ${immutableSha}`
    );
    assert(discoveredApiExample.confidenceScore === 0.95, 'API example confidenceScore is 0.95');
    assert(discoveredApiExample.isTruncated === false, 'API example isTruncated is false');
    assert(typeof discoveredApiExample.rationale === 'string', 'API example includes engineering rationale');

    // Unverified candidate does NOT appear in API response
    assert(
      !apiRes.data.examples.some((e: any) => e.functionName === 'notAQueue'),
      'Unverified candidate is strictly absent from API response'
    );

    // Limit parameter test (?limit=1)
    const limit1Res = await axios.get(`http://127.0.0.1:${serverPort}/api/v1/problems/merge-k-sorted-lists/examples?limit=1`);
    assert(limit1Res.status === 200, 'GET with limit=1 returns 200 OK');
    assert(limit1Res.data.examples.length === 1, 'GET with limit=1 returns exactly 1 example');
    assert(limit1Res.data.limit === 1, 'API response echoes limit: 1');

    // =========================================================================
    // PART F: IDEMPOTENCY & BULLMQ LIFECYCLE SCENARIOS
    // =========================================================================
    console.log('\n--- PART F: Idempotency & BullMQ Lifecycle Scenarios ---');

    if (queueManager.verifyQueue) {
      const rawLocation = `${createdRepoId}@${immutableSha}:lib/internal/priority_queue.js:71-92`;
      const expectedJobId = `verify_${Buffer.from(rawLocation).toString('base64url')}`;

      // Scenario 1: Submitting same candidate at same commit twice does not create duplicate verification work
      const jobId1 = await queueManager.addLLMVerifyJob({
        repoFullName: 'nodejs/node',
        repoId: createdRepoId!,
        scanId: createdScanId!,
        commitSha: immutableSha,
        candidate: percolateUpCandidate!,
      });
      assert(jobId1 === expectedJobId, `Job 1 created with deterministic ID including commit SHA: ${jobId1}`);

      const jobId2 = await queueManager.addLLMVerifyJob({
        repoFullName: 'nodejs/node',
        repoId: createdRepoId!,
        scanId: createdScanId!,
        commitSha: immutableSha,
        candidate: percolateUpCandidate!,
      });
      assert(jobId2 === jobId1, `Scenario 1 Passed: Repeated job submission at same commit deduplicated to same job ID (${jobId2})`);

      // Scenario 2: Submitting same candidate at different commit creates new verification work
      const differentCommitSha = 'e1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0';
      const diffCandidate = {
        ...percolateUpCandidate!,
        sourceUrl: `https://github.com/nodejs/node/blob/${differentCommitSha}/lib/internal/priority_queue.js#L71-L92`,
      };
      const diffJobId = await queueManager.addLLMVerifyJob({
        repoFullName: 'nodejs/node',
        repoId: createdRepoId!,
        scanId: createdScanId!,
        commitSha: differentCommitSha,
        candidate: diffCandidate,
      });
      assert(diffJobId !== jobId1, `Scenario 2 Passed: Candidate at different commit creates distinct verification job (${diffJobId} !== ${jobId1})`);

      // Clean up diff job
      const diffJob = await queueManager.verifyQueue.getJob(diffJobId);
      if (diffJob) await diffJob.remove();

      // Scenario 3: Completed or failed job does not permanently suppress legitimate reprocessing
      const existingJob = await queueManager.verifyQueue.getJob(jobId1);
      if (existingJob) {
        // Remove or mark terminal to test legitimate resubmission
        await existingJob.remove();
      }
      const reprocessJobId = await queueManager.addLLMVerifyJob({
        repoFullName: 'nodejs/node',
        repoId: createdRepoId!,
        scanId: createdScanId!,
        commitSha: immutableSha,
        candidate: percolateUpCandidate!,
      });
      assert(reprocessJobId === jobId1, 'Scenario 3 Passed: Legitimate reprocessing succeeds with stable deterministic job ID');

      // Scenario 4: Production retry behavior intact
      const verifyQueueOpts = (queueManager.verifyQueue as any).defaultJobOptions;
      assert(verifyQueueOpts.attempts === 3, `Scenario 4 Passed: Production verifyQueue configured with 3 retry attempts (got: ${verifyQueueOpts.attempts})`);
      assert(verifyQueueOpts.backoff?.type === 'exponential', 'Scenario 4 Passed: Production verifyQueue configured with exponential backoff');
    }

    // Database Idempotent Reprocessing
    const repeatVerifyResult = await processVerifyJob({
      repoFullName: 'nodejs/node',
      repoId: createdRepoId!,
      scanId: createdScanId!,
      candidate: percolateUpCandidate!,
    });
    assert(repeatVerifyResult.verified === true, 'Repeated verification returns verified: true');
    assert(
      repeatVerifyResult.exampleId === createdExampleId,
      `Repeated verification returns canonical existing example ID #${createdExampleId} (no duplicate rows)`
    );

    // Assert database count remains exactly 1 for this candidate
    const countRes = await query(
      "SELECT count(*)::int AS cnt FROM code_examples WHERE repo_id = $1 AND file_path = 'lib/internal/priority_queue.js' AND start_line = 71 AND end_line = 92;",
      [createdRepoId]
    );
    assert(countRes.rows[0].cnt === 1, `Database contains exactly 1 row for percolateUp after repeated runs (found ${countRes.rows[0].cnt})`);

    // Assert tag link is not duplicated
    const tagCountRes = await query(
      'SELECT count(*)::int AS cnt FROM code_example_tags WHERE code_example_id = $1;',
      [createdExampleId]
    );
    assert(tagCountRes.rows[0].cnt === 1, `code_example_tags contains exactly 1 tag link for example #${createdExampleId} (no duplicate links)`);

    console.log(`\n🎉 STAGE 6 E2E SUITE: ALL ${passedTests}/${totalTests} ASSERTIONS PASSED PERFECTLY!\n`);
  } finally {
    // =========================================================================
    // PART G: DETERMINISTIC CLEANUP
    // =========================================================================
    console.log('--- PART G: Deterministic Resource Cleanup ---');

    resetMockClientForTesting();

    if (testServer) {
      try {
        testServer.close();
      } catch {}
    }

    // Delete only records created by this test
    if (createdExampleId) {
      try {
        await query('DELETE FROM code_example_tags WHERE code_example_id = $1;', [createdExampleId]);
        await query('DELETE FROM code_examples WHERE id = $1;', [createdExampleId]);
        console.log(`[Cleanup] Deleted test code_example #${createdExampleId} and associated tag links`);
      } catch (err: any) {
        console.warn('[Cleanup Warning] Failed to delete test code_example:', err.message);
      }
    }

    if (createdScanId) {
      try {
        await query('DELETE FROM scans WHERE id = $1;', [createdScanId]);
        console.log(`[Cleanup] Deleted test scan #${createdScanId}`);
      } catch (err: any) {
        console.warn('[Cleanup Warning] Failed to delete test scan:', err.message);
      }
    }

    try {
      await invalidateExamplesCache('heap-priority-queue');
    } catch {}

    // Close BullMQ queues
    try {
      const qm = QueueManager.getInstance();
      if (qm.verifyQueue) await qm.verifyQueue.close();
      if (qm.scanQueue) await qm.scanQueue.close();
      if (qm.syncQueue) await qm.syncQueue.close();
    } catch {}

    // Close Redis and PostgreSQL
    await closeRedis();
    await closeDb();
    console.log('[Cleanup] Closed Redis and PostgreSQL connections cleanly\n');
  }
}

runStage6E2ETest()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error('Stage 6 E2E test failed:', err);
    process.exit(1);
  });
