import { fetchLeetCodeProblems, LeetCodeApiProblem, ILeetCodeFetcher } from './api-client';
import { upsertProblemWithStatus, upsertTag, linkProblemTag } from '../db/queries';
import { invalidateProblemCache } from '../redis/cache';
import { getDbPool, getIsPostgresConnected } from '../db/db';

export interface CatalogSyncOptions {
  limit?: number;
  fetcher?: ILeetCodeFetcher;
  pageSize?: number;
  delayMs?: number;
}

export interface CatalogSyncResult {
  success: boolean;
  fetched: number;
  inserted: number;
  updated: number;
  skipped: number;
  failed: number;
  syncedProblems: number;
  syncedTags: number;
  pagesProcessed: number;
  error?: string;
}

/**
 * Synchronizes real LeetCode problem catalog into PostgreSQL.
 *
 * Guarantees:
 * - Multi-page pagination support bypassing LeetCode's 100-problem clamp.
 * - Staged fetch: provider errors are caught BEFORE database changes occur.
 * - Transactional persistence: writes execute within a single transaction in PostgreSQL.
 * - Idempotency: repeated runs safely update existing problems without creating duplicates.
 * - Preserves existing associations and does not delete records on partial or failed runs.
 */
export async function syncLeetCodeCatalog(
  optionsOrLimit: number | CatalogSyncOptions = 250,
  fetcherOverride?: ILeetCodeFetcher
): Promise<CatalogSyncResult> {
  const options: CatalogSyncOptions =
    typeof optionsOrLimit === 'number'
      ? { limit: optionsOrLimit, fetcher: fetcherOverride }
      : { ...optionsOrLimit, fetcher: fetcherOverride || optionsOrLimit.fetcher };

  const targetLimit = options.limit !== undefined ? options.limit : 250;
  console.log(`[LeetCode Sync] Synchronizing LeetCode catalog (target: ${targetLimit} problems)...`);

  // =========================================================================
  // Phase 1: Staged Fetch (Provider Failures caught before DB changes)
  // =========================================================================
  let problems: LeetCodeApiProblem[] = [];
  try {
    problems = await fetchLeetCodeProblems({
      limit: targetLimit,
      pageSize: options.pageSize || 100,
      delayMs: options.delayMs || 0,
      fetcher: options.fetcher,
    });
  } catch (err: any) {
    console.error('[LeetCode Sync] Provider synchronization aborted:', err.message);
    // Treat provider failures as failures; preserve existing catalog untouched
    return {
      success: false,
      fetched: 0,
      inserted: 0,
      updated: 0,
      skipped: 0,
      failed: 0,
      syncedProblems: 0,
      syncedTags: 0,
      pagesProcessed: 0,
      error: err.message,
    };
  }

  console.log(`[LeetCode Sync] Fetched ${problems.length} problems. Applying transactional persistence...`);

  // =========================================================================
  // Phase 2: Transactional Persistence
  // =========================================================================
  let inserted = 0;
  let updated = 0;
  let skipped = 0;
  let failed = 0;
  const tagCache = new Map<string, number>();

  const isPg = getIsPostgresConnected();
  const pool = isPg ? getDbPool() : null;
  const client = pool ? await pool.connect() : null;

  try {
    if (client) {
      await client.query('BEGIN;');
    }

    for (const prob of problems) {
      if (!prob.frontendQuestionId || !prob.title || !prob.titleSlug) {
        skipped++;
        continue;
      }

      try {
        const probResult = await upsertProblemWithStatus(
          {
            frontendQuestionId: prob.frontendQuestionId,
            title: prob.title,
            titleSlug: prob.titleSlug,
            difficulty: prob.difficulty,
            isPaidOnly: prob.isPaidOnly,
            url: `https://leetcode.com/problems/${prob.titleSlug}/`,
          },
          client
        );

        if (probResult.isInserted) {
          inserted++;
        } else {
          updated++;
        }

        for (const tag of prob.topicTags || []) {
          const cleanSlug = String(tag.slug || '').toLowerCase().trim();
          if (!cleanSlug) continue;

          let tagId = tagCache.get(cleanSlug);
          if (!tagId) {
            tagId = await upsertTag(
              {
                name: tag.name,
                slug: cleanSlug,
                category: 'LeetCode Topic',
                description: `LeetCode topic tag for ${tag.name}`,
              },
              client
            );
            tagCache.set(cleanSlug, tagId);
          }

          await linkProblemTag(probResult.id, tagId, client);
        }

        // Invalidate cached problem entry so new/updated tags and examples are served immediately
        await invalidateProblemCache(prob.titleSlug);
      } catch (err: any) {
        console.warn(`[LeetCode Sync] Error processing problem ${prob.titleSlug}: ${err.message}`);
        failed++;
      }
    }

    if (client) {
      await client.query('COMMIT;');
    }
  } catch (dbErr: any) {
    if (client) {
      await client.query('ROLLBACK;');
    }
    console.error('[LeetCode Sync] Database transaction failed, rolled back:', dbErr.message);
    throw dbErr;
  } finally {
    if (client) {
      client.release();
    }
  }

  const pagesProcessed = Math.ceil(problems.length / (options.pageSize || 100));
  console.log(
    `[LeetCode Sync] Complete: ${inserted} inserted, ${updated} updated, ${skipped} skipped, ${failed} failed across ${tagCache.size} unique tags (${pagesProcessed} pages).`
  );

  return {
    success: true,
    fetched: problems.length,
    inserted,
    updated,
    skipped,
    failed,
    syncedProblems: inserted + updated,
    syncedTags: tagCache.size,
    pagesProcessed,
  };
}
