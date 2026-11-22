/**
 * ============================================================================
 * LeetRoot Stage 7: Catalog Coverage Expansion Test Suite
 * ============================================================================
 * Verifies safe, scalable expansion of the LeetCode problem catalog:
 * - Multi-page pagination (>50 problems, e.g. 250 problems across 3 pages)
 * - Idempotency across repeated syncs (zero duplicate problems, zero duplicate tag links)
 * - Provider failure resilience (transient errors, malformed payloads, mid-pagination failures)
 * - Genuine HTTP-level API coverage (200 empty results for unseeded problems, 404 for unknown slugs)
 * - Cache invalidation and verification gate preservation
 * ============================================================================
 */

// Step 1: Set NODE_ENV = 'test' before any application configuration evaluates
process.env.NODE_ENV = 'test';
delete process.env.DATABASE_URL;
delete process.env.REDIS_URL;

import { AddressInfo } from 'net';
import axios from 'axios';
import type { LeetCodeApiProblem, ILeetCodeFetcher } from '../src/leetcode/api-client';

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
 * Generates a deterministic list of N realistic LeetCode problems for testing
 */
function generateMockProblems(count: number): LeetCodeApiProblem[] {
  const problems: LeetCodeApiProblem[] = [];
  const tagPool = [
    { name: 'Array', slug: 'array' },
    { name: 'Hash Table', slug: 'hash-table' },
    { name: 'Linked List', slug: 'linked-list' },
    { name: 'Two Pointers', slug: 'two-pointers' },
    { name: 'Binary Search', slug: 'binary-search' },
    { name: 'Dynamic Programming', slug: 'dynamic-programming' },
    { name: 'Tree', slug: 'tree' },
    { name: 'Binary Tree', slug: 'binary-tree' },
    { name: 'Depth-First Search', slug: 'depth-first-search' },
    { name: 'Breadth-First Search', slug: 'breadth-first-search' },
    { name: 'Heap (Priority Queue)', slug: 'heap-priority-queue' },
    { name: 'Trie', slug: 'trie' },
    { name: 'Graph', slug: 'graph' },
    { name: 'Topological Sort', slug: 'topological-sort' },
    { name: 'Union Find', slug: 'union-find' },
    { name: 'Sliding Window', slug: 'sliding-window' },
  ];

  for (let i = 1; i <= count; i++) {
    const tag1 = tagPool[(i * 3) % tagPool.length];
    const tag2 = tagPool[(i * 7 + 1) % tagPool.length];
    const difficulty: 'Easy' | 'Medium' | 'Hard' =
      i % 3 === 0 ? 'Hard' : i % 2 === 0 ? 'Medium' : 'Easy';

    problems.push({
      frontendQuestionId: 1000 + i,
      title: `Mock Problem ${i}`,
      titleSlug: `mock-problem-${i}`,
      difficulty,
      isPaidOnly: i % 10 === 0,
      topicTags: i === 99 ? [{ name: 'Unseeded Topic', slug: 'unseeded-topic' }] : (tag1.slug === tag2.slug ? [tag1] : [tag1, tag2]),
    });
  }

  return problems;
}

/**
 * Mock fetcher simulating multi-page GraphQL pagination
 */
class MockPaginatedFetcher implements ILeetCodeFetcher {
  private allProblems: LeetCodeApiProblem[];
  public pagesRequested: number = 0;
  public skipsRequested: number[] = [];

  constructor(problems: LeetCodeApiProblem[]) {
    this.allProblems = problems;
  }

  async fetchPage(
    skip: number,
    limit: number
  ): Promise<{ total: number; questions: LeetCodeApiProblem[] }> {
    this.pagesRequested++;
    this.skipsRequested.push(skip);
    const questions = this.allProblems.slice(skip, skip + limit);
    return {
      total: this.allProblems.length,
      questions,
    };
  }
}

async function runStage7Tests() {
  console.log('\n======================================================');
  console.log('🚀 LeetRoot Stage 7: Catalog Coverage Expansion Test');
  console.log('======================================================\n');

  // Dynamic imports after NODE_ENV = 'test' is established
  const { config } = await import('../src/config/env');
  const { initDb, closeDb, query } = await import('../src/db/db');
  const { initRedis, closeRedis, cacheGet } = await import('../src/redis/client');
  const { invalidateProblemCache, invalidateExamplesCache, getCachedExamplesByProblem } = await import('../src/redis/cache');
  const { upsertRepo, insertCodeExample, linkExampleTag } = await import('../src/db/queries');
  const { syncLeetCodeCatalog } = await import('../src/leetcode/sync');
  const { createServer } = await import('../src/api/server');

  let testServer: any = null;
  let testCreatedRepoId: number | null = null;
  let testCreatedExampleId: number | null = null;

  try {
    // =========================================================================
    // PART A: ENVIRONMENT ISOLATION & BASELINE MEASUREMENT
    // =========================================================================
    console.log('--- PART A: Environment Isolation & Baseline Measurement ---');
    assert(process.env.NODE_ENV === 'test', "process.env.NODE_ENV is strictly 'test'");
    assert(config.database.url.includes('leetroot_test'), `Database URL points to 'leetroot_test' (got: ${config.database.url})`);
    assert(config.redis.url.endsWith('/1'), `Redis URL targets logical DB 1 (got: ${config.redis.url})`);

    await initDb();
    await initRedis();

    const dbNameRes = await query('SELECT current_database();');
    const liveDbName = dbNameRes.rows[0].current_database;
    assert(liveDbName === 'leetroot_test', `Live PostgreSQL database is 'leetroot_test' (actual: ${liveDbName})`);

    // Record baseline catalog counts
    const baseProbRes = await query('SELECT count(*)::int AS total, count(DISTINCT title_slug)::int AS distinct_slugs FROM leetcode_problems;');
    const baseTagRes = await query('SELECT count(*)::int AS total FROM leetcode_tags;');
    const baseLinkRes = await query('SELECT count(*)::int AS total FROM leetcode_problem_tags;');

    const baselineProblems = baseProbRes.rows[0].total;
    const baselineDistinctSlugs = baseProbRes.rows[0].distinct_slugs;
    const baselineTags = baseTagRes.rows[0].total;
    const baselineLinks = baseLinkRes.rows[0].total;

    console.log(`[Baseline Counts] Problems: ${baselineProblems}, Distinct Slugs: ${baselineDistinctSlugs}, Tags: ${baselineTags}, Links: ${baselineLinks}`);
    assert(baselineProblems >= 10, 'Baseline catalog contains existing prerequisite problems');

    // =========================================================================
    // PART B: MULTI-PAGE EXPANSION (>50 PROBLEMS)
    // =========================================================================
    console.log('\n--- PART B: Multi-Page Catalog Expansion (250 Problems) ---');

    // Generate 250 problems
    const mock250 = generateMockProblems(250);
    const paginatedFetcher = new MockPaginatedFetcher(mock250);

    // Synchronize catalog with page size 100
    const syncResult = await syncLeetCodeCatalog({ limit: 250, pageSize: 100 }, paginatedFetcher);

    assert(syncResult.success === true, 'Catalog synchronization returned success: true');
    assert(syncResult.fetched === 250, `Fetched exactly 250 problems from mock provider (got: ${syncResult.fetched})`);
    assert(syncResult.pagesProcessed === 3, `Processed exactly 3 pages for 250 problems with pageSize=100 (got: ${syncResult.pagesProcessed})`);
    assert(paginatedFetcher.pagesRequested === 3, 'Fetcher was invoked across all 3 pages');
    assert(paginatedFetcher.skipsRequested[0] === 0, 'Page 1 started at skip 0');
    assert(paginatedFetcher.skipsRequested[1] === 100, 'Page 2 started at skip 100');
    assert(paginatedFetcher.skipsRequested[2] === 200, 'Page 3 started at skip 200');
    assert(syncResult.inserted === 250, `Inserted 250 new problem records (got: ${syncResult.inserted})`);
    assert(syncResult.updated === 0, 'Initial expansion updated 0 records');
    assert(syncResult.syncedProblems === 250, `syncedProblems reports 250 (got: ${syncResult.syncedProblems})`);
    assert(syncResult.syncedTags > 10, `Synced multiple unique tags (${syncResult.syncedTags} tags)`);

    // Verify database counts in leetroot_test
    const postProbRes = await query('SELECT count(*)::int AS total, count(DISTINCT title_slug)::int AS distinct_slugs FROM leetcode_problems;');
    const currentTotalProblems = postProbRes.rows[0].total;
    const currentDistinctSlugs = postProbRes.rows[0].distinct_slugs;

    assert(currentTotalProblems === baselineProblems + 250, `Catalog expanded to ${currentTotalProblems} problems (baseline ${baselineProblems} + 250)`);
    assert(currentDistinctSlugs === currentTotalProblems, `Every problem slug is distinct (${currentDistinctSlugs} slugs)`);

    // Verify arbitrary problems from different pages are queryable
    const p1 = await query("SELECT id, title, title_slug, difficulty FROM leetcode_problems WHERE title_slug = 'mock-problem-1';");
    assert(p1.rows.length === 1, 'Problem from page 1 (mock-problem-1) persisted');
    const p105 = await query("SELECT id, title, title_slug, difficulty FROM leetcode_problems WHERE title_slug = 'mock-problem-105';");
    assert(p105.rows.length === 1, 'Problem from page 2 (mock-problem-105) persisted');
    const p240 = await query("SELECT id, title, title_slug, difficulty FROM leetcode_problems WHERE title_slug = 'mock-problem-240';");
    assert(p240.rows.length === 1, 'Problem from page 3 (mock-problem-240) persisted');

    // =========================================================================
    // PART C: IDEMPOTENCY & REPEATED SYNCHRONIZATION
    // =========================================================================
    console.log('\n--- PART C: Idempotency Across Repeated Synchronization ---');

    // Capture IDs before repeated run
    const p1IdBefore = p1.rows[0].id;
    const p105IdBefore = p105.rows[0].id;

    // Run identical sync again
    const repeatFetcher = new MockPaginatedFetcher(mock250);
    const repeatResult = await syncLeetCodeCatalog({ limit: 250, pageSize: 100 }, repeatFetcher);

    assert(repeatResult.success === true, 'Repeated sync returned success: true');
    assert(repeatResult.fetched === 250, 'Repeated sync fetched 250 problems');
    assert(repeatResult.inserted === 0, `Repeated sync inserted 0 duplicate records (got: ${repeatResult.inserted})`);
    assert(repeatResult.updated === 250, `Repeated sync updated 250 records idempotently (got: ${repeatResult.updated})`);
    assert(repeatResult.syncedProblems === 250, 'Repeated sync syncedProblems reports 250');

    // Assert total count in database is strictly unchanged
    const repeatProbRes = await query('SELECT count(*)::int AS total FROM leetcode_problems;');
    assert(repeatProbRes.rows[0].total === currentTotalProblems, `Total problem count unchanged after repeated sync (got: ${repeatProbRes.rows[0].total})`);

    // Assert problem IDs are stable
    const p1After = await query("SELECT id FROM leetcode_problems WHERE title_slug = 'mock-problem-1';");
    assert(p1After.rows[0].id === p1IdBefore, `Problem ID remains stable across syncs (ID: ${p1IdBefore})`);
    const p105After = await query("SELECT id FROM leetcode_problems WHERE title_slug = 'mock-problem-105';");
    assert(p105After.rows[0].id === p105IdBefore, `Problem ID remains stable across syncs (ID: ${p105IdBefore})`);

    // Assert problem-tag associations are not duplicated
    const tagLinkCheck = await query(`
      SELECT leetcode_problem_id, leetcode_tag_id, count(*)::int AS cnt
      FROM leetcode_problem_tags
      GROUP BY leetcode_problem_id, leetcode_tag_id
      HAVING count(*) > 1;
    `);
    assert(tagLinkCheck.rows.length === 0, 'Zero duplicate problem-tag links in leetcode_problem_tags');

    // =========================================================================
    // PART D: PROVIDER FAILURE RESILIENCE (NO INCOMPLETE REPLACEMENT)
    // =========================================================================
    console.log('\n--- PART D: Provider Failure Resilience ---');

    const countBeforeFailures = currentTotalProblems;

    // Failure Scenario 1: Transient 503 Provider Outage
    class FailingFetcher implements ILeetCodeFetcher {
      async fetchPage(): Promise<{ total: number; questions: LeetCodeApiProblem[] }> {
        throw new Error('503 Service Unavailable: LeetCode upstream gateway timeout');
      }
    }

    const failResult1 = await syncLeetCodeCatalog({ limit: 250 }, new FailingFetcher());
    assert(failResult1.success === false, 'Sync reports success: false on provider outage');
    assert(failResult1.fetched === 0, 'Fetched 0 problems on provider outage');
    assert(typeof failResult1.error === 'string' && failResult1.error.includes('503'), 'Error message contains 503 details');

    const countAfterFail1 = (await query('SELECT count(*)::int AS total FROM leetcode_problems;')).rows[0].total;
    assert(countAfterFail1 === countBeforeFailures, 'Database catalog preserved completely intact after provider outage');

    // Failure Scenario 2: Malformed Provider Response
    class MalformedFetcher implements ILeetCodeFetcher {
      async fetchPage(): Promise<any> {
        return { total: 100, questions: null };
      }
    }

    const failResult2 = await syncLeetCodeCatalog({ limit: 100 }, new MalformedFetcher());
    assert(failResult2.success === false, 'Sync reports success: false on malformed provider payload');
    const countAfterFail2 = (await query('SELECT count(*)::int AS total FROM leetcode_problems;')).rows[0].total;
    assert(countAfterFail2 === countBeforeFailures, 'Database catalog preserved completely intact after malformed response');

    // Failure Scenario 3: Mid-Pagination Failure (Page 1 succeeds, Page 2 fails)
    class MidFailingFetcher implements ILeetCodeFetcher {
      private callCount = 0;
      async fetchPage(skip: number, limit: number): Promise<{ total: number; questions: LeetCodeApiProblem[] }> {
        this.callCount++;
        if (this.callCount === 1) {
          return {
            total: 300,
            questions: generateMockProblems(100),
          };
        }
        throw new Error('Connection reset by peer mid-pagination at skip=' + skip);
      }
    }

    const failResult3 = await syncLeetCodeCatalog({ limit: 200, pageSize: 100 }, new MidFailingFetcher());
    assert(failResult3.success === false, 'Sync reports success: false on mid-pagination crash');
    const countAfterFail3 = (await query('SELECT count(*)::int AS total FROM leetcode_problems;')).rows[0].total;
    assert(countAfterFail3 === countBeforeFailures, 'Database was NOT partially replaced or corrupted when provider failed mid-pagination');

    // =========================================================================
    // PART E: GENUINE HTTP API BEHAVIOR (GET /api/v1/problems/:slug/examples)
    // =========================================================================
    console.log('\n--- PART E: Genuine HTTP API Verification ---');

    const app = createServer();
    testServer = app.listen(0);
    const port = (testServer.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}/api/v1`;

    // Case 1: Newly catalogued problem with NO verified examples
    const emptyRes = await axios.get(`${baseUrl}/problems/mock-problem-99/examples?limit=5`);
    assert(emptyRes.status === 200, 'GET /problems/mock-problem-99/examples returns 200 OK');
    assert(emptyRes.data.problem.slug === 'mock-problem-99', "API problem.slug is 'mock-problem-99'");
    assert(emptyRes.data.problem.title === 'Mock Problem 99', "API problem.title is 'Mock Problem 99'");
    assert(emptyRes.data.count === 0, 'API returns count: 0 for problem without verified examples');
    assert(Array.isArray(emptyRes.data.examples) && emptyRes.data.examples.length === 0, 'API returns empty examples array');

    // Case 2: Unknown slug returns 404
    try {
      await axios.get(`${baseUrl}/problems/non-existent-problem-slug-9999/examples`);
      assert(false, 'Expected 404 for unknown problem slug');
    } catch (err: any) {
      assert(err.response?.status === 404, 'Unknown slug strictly returns HTTP 404 Not Found');
      assert(err.response?.data?.error?.includes('Problem not found'), '404 response body has clear error message');
      assert(err.response?.data?.slug === 'non-existent-problem-slug-9999', '404 response echoes requested slug');
    }

    // Case 3: Newly catalogued problem WITH a verified example
    // Create an isolated test example associated with mock-problem-1's tag
    const p1TagsRes = await query(`
      SELECT lt.id, lt.slug FROM leetcode_tags lt
      JOIN leetcode_problem_tags lpt ON lpt.leetcode_tag_id = lt.id
      JOIN leetcode_problems lp ON lp.id = lpt.leetcode_problem_id
      WHERE lp.title_slug = 'mock-problem-1';
    `);
    assert(p1TagsRes.rows.length >= 1, 'mock-problem-1 has at least 1 associated tag');
    const targetTag = p1TagsRes.rows[0];

    testCreatedRepoId = await upsertRepo({
      name: 'test-repo',
      fullName: 'test-org/test-repo',
      url: 'https://github.com/test-org/test-repo',
      stars: 1200,
    });

    testCreatedExampleId = await insertCodeExample({
      repoId: testCreatedRepoId,
      filePath: 'src/mock_algo.ts',
      functionName: 'mockVerifiedAlgo',
      language: 'TypeScript',
      codeSnippet: 'function mockVerifiedAlgo() { return 42; }',
      startLine: 1,
      endLine: 5,
      sourceUrl: 'https://github.com/test-org/test-repo/blob/abc1234567890abcdef1234567890abcdef1234/src/mock_algo.ts#L1-L5',
      rationale: 'High efficiency production implementation of target algorithm',
      productionContext: 'Test production routing layer',
      confidenceScore: 0.95,
    });

    await linkExampleTag(testCreatedExampleId, targetTag.id);
    await invalidateExamplesCache(targetTag.slug);

    const matchRes = await axios.get(`${baseUrl}/problems/mock-problem-1/examples?limit=5`);
    assert(matchRes.status === 200, 'GET /problems/mock-problem-99/examples returns 200 OK');
    assert(matchRes.data.count >= 1, `API now returns matching verified example (count: ${matchRes.data.count})`);
    assert(matchRes.data.examples.some((e: any) => e.functionName === 'mockVerifiedAlgo'), "Verified example 'mockVerifiedAlgo' is returned");

    // Case 4: Cache correctness & invalidation upon tag updates
    await invalidateProblemCache('mock-problem-1');
    const cachedProb = await getCachedExamplesByProblem('mock-problem-1', 5);
    assert(cachedProb.problem !== null, 'Problem cache populated');
    const cacheKey = 'examples:problem:mock-problem-1';
    const redisValBefore = await cacheGet(cacheKey);
    assert(redisValBefore !== null, 'Redis cache key exists for mock-problem-1');

    await invalidateProblemCache('mock-problem-1');
    const redisValAfter = await cacheGet(cacheKey);
    assert(redisValAfter === null, 'invalidateProblemCache cleanly removed the problem cache entry');

    // =========================================================================
    // PART F: POST-IMPLEMENTATION MEASUREMENT
    // =========================================================================
    console.log('\n--- PART F: Post-Implementation Catalog Measurement ---');

    const finalProbRes = await query('SELECT count(*)::int AS total, count(DISTINCT title_slug)::int AS distinct_slugs FROM leetcode_problems;');
    const finalTagRes = await query('SELECT count(*)::int AS total FROM leetcode_tags;');
    const finalLinkRes = await query('SELECT count(*)::int AS total FROM leetcode_problem_tags;');

    const finalProblems = finalProbRes.rows[0].total;
    const finalDistinctSlugs = finalProbRes.rows[0].distinct_slugs;
    const finalTags = finalTagRes.rows[0].total;
    const finalLinks = finalLinkRes.rows[0].total;

    console.log(`Final Test Database Catalog Counts:`);
    console.log(`  - Total Problems: ${finalProblems} (expanded from baseline ${baselineProblems}, +${finalProblems - baselineProblems})`);
    console.log(`  - Distinct Slugs: ${finalDistinctSlugs}`);
    console.log(`  - Total Tags: ${finalTags} (expanded from baseline ${baselineTags})`);
    console.log(`  - Total Problem-Tag Associations: ${finalLinks} (expanded from baseline ${baselineLinks})`);

    assert(finalProblems >= 250, `Catalog successfully expanded to substantially more than 50 problems (${finalProblems} problems)`);
    assert(finalDistinctSlugs === finalProblems, 'Zero duplicate slugs in final catalog');

    console.log(`\n🎉 STAGE 7 TEST SUITE: ALL ${passedTests}/${totalTests} ASSERTIONS PASSED PERFECTLY!\n`);
  } finally {
    // Deterministic Cleanup
    console.log('--- Cleaning Up Stage 7 Test Resources ---');

    if (testServer) {
      try {
        testServer.close();
      } catch {}
    }

    if (testCreatedExampleId) {
      try {
        await query('DELETE FROM code_example_tags WHERE code_example_id = $1;', [testCreatedExampleId]);
        await query('DELETE FROM code_examples WHERE id = $1;', [testCreatedExampleId]);
      } catch {}
    }

    if (testCreatedRepoId) {
      try {
        await query('DELETE FROM repos WHERE id = $1;', [testCreatedRepoId]);
      } catch {}
    }

    // Clean up test-created mock problems (frontendQuestionId > 1000)
    try {
      await query('DELETE FROM leetcode_problems WHERE frontend_question_id > 1000;');
    } catch {}

    try {
      await closeRedis();
      await closeDb();
    } catch {}
    console.log('[Cleanup] Closed server, Redis, and database connections cleanly.\n');
  }
}

runStage7Tests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Stage 7 Test failed:', err);
    process.exit(1);
  });
