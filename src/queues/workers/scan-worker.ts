import { Worker, Job } from 'bullmq';
import { config } from '../../config/env';
import { getIsRedisConnected } from '../../redis/client';
import { QUEUE_NAMES, RepoScanJobData, QueueManager } from '../queue-manager';
import { RepoDiscoveryService, IGitHubFetcher, isTransientError } from '../../scanner/repo-discovery';
import { scanFileContentAsync, scanFileContent } from '../../parser/tree-sitter';
import {
  upsertRepo,
  insertScan,
  updateScan,
  getRecentScan,
} from '../../db/queries';
import { metricsCollector } from '../../metrics/metrics-collector';

export async function processScanJob(
  data: RepoScanJobData,
  customFetcher?: IGitHubFetcher,
  job?: Job<RepoScanJobData>
): Promise<{
  candidatesCount: number;
  commitSha: string;
  scanId: number;
}> {
  const startTime = Date.now();
  metricsCollector.increment('scansStarted');

  const discoveryService = new RepoDiscoveryService(customFetcher);
  const repoMeta = discoveryService.getCuratedRepo(data.repoFullName);

  const repoId = await upsertRepo({
    name: repoMeta.name,
    fullName: repoMeta.fullName,
    url: repoMeta.url,
    defaultBranch: repoMeta.defaultBranch,
    language: repoMeta.language,
    stars: repoMeta.stars,
    description: repoMeta.description,
  });

  // Resolve immutable commit SHA
  let commitSha = data.commitSha || 'main';
  try {
    if (!data.commitSha) {
      commitSha = await discoveryService.resolveCommitSha(repoMeta.fullName, repoMeta.defaultBranch);
    }
  } catch (err: any) {
    if (isTransientError(err)) {
      const failedScanId = data.scanId || (await insertScan({
        repoId,
        status: 'failed',
        commitHash: commitSha,
      }));
      await updateScan(failedScanId, { errorMessage: err.message, status: 'failed' });
      metricsCollector.increment('scansFailed');
      if (job) {
        await job.updateData({ ...job.data, scanId: failedScanId }).catch(() => {});
      }
      throw err;
    }
    console.warn(`[Scan Worker] Note: Could not resolve commit SHA for ${repoMeta.fullName} (${err.message}). Using branch ref.`);
  }

  // Reuse existing scanId if provided in job data or recent failed/running scan, preventing duplicate rows on retries
  let scanId = data.scanId;
  if (!scanId) {
    const existingScan = await getRecentScan(repoId, commitSha);
    if (existingScan && (existingScan.status === 'failed' || existingScan.status === 'running')) {
      scanId = existingScan.id;
      await updateScan(scanId, {
        status: 'running',
        clearError: true,
      });
    } else {
      scanId = await insertScan({
        repoId,
        status: 'running',
        commitHash: commitSha,
      });
    }
  } else {
    await updateScan(scanId, {
      status: 'running',
      commitHash: commitSha,
      clearError: true,
    });
  }

  if (job) {
    await job.updateData({ ...job.data, scanId, commitSha }).catch(() => {});
  }

  console.log(`[Scan Worker] Starting scan for ${repoMeta.fullName}@${commitSha.slice(0, 7)} (Scan ID: ${scanId})`);

  let totalCandidates = 0;
  const queueManager = QueueManager.getInstance();

  try {
    // Perform bounded file discovery
    let filesToScan: Array<{ path: string }> = [];
    try {
      filesToScan = await discoveryService.discoverFiles(repoMeta.fullName, commitSha, {
        maxFiles: 50,
      });
    } catch (discoverErr: any) {
      if (isTransientError(discoverErr)) {
        throw discoverErr;
      }
      // Fallback to samplePaths if git tree fails with non-transient error
      filesToScan = repoMeta.samplePaths.map((p) => ({ path: p }));
    }

    console.log(`[Scan Worker] Discovered ${filesToScan.length} eligible source files in ${repoMeta.fullName}`);

    for (const file of filesToScan) {
      try {
        metricsCollector.increment('filesInspected');
        const fileContent = await discoveryService.fetchFile(repoMeta.fullName, commitSha, file.path);
        if (typeof fileContent === 'string' && fileContent.length > 0) {
          // Parse using real Tree-sitter AST
          const candidates = await scanFileContentAsync(
            file.path,
            fileContent,
            repoMeta.url,
            commitSha
          );

          // If async found none or grammar wasn't loaded, try sync parser
          const effectiveCandidates = candidates.length > 0
            ? candidates
            : scanFileContent(file.path, fileContent, repoMeta.url, commitSha);

          totalCandidates += effectiveCandidates.length;
          metricsCollector.increment('candidatesDiscovered', effectiveCandidates.length);

          for (const cand of effectiveCandidates) {
            await queueManager.addLLMVerifyJob({
              repoFullName: repoMeta.fullName,
              repoId,
              scanId,
              commitSha,
              candidate: cand,
            });
          }
        }
      } catch (err: any) {
        if (isTransientError(err)) {
          // Transient network or upstream failure: abort scan so BullMQ can retry.
          // Never mark scan complete with incomplete results due to transient errors!
          throw err;
        }
        // Permanently unavailable (404/410) or unsupported file: skip safely
        console.warn(`[Scan Worker] Skipping permanently unavailable/invalid file ${file.path} (${err.message})`);
      }
    }

    const durationMs = Date.now() - startTime;
    metricsCollector.recordDuration('scan', durationMs);
    metricsCollector.increment('scansCompleted');

    await updateScan(scanId, {
      status: 'completed',
      candidatesFound: totalCandidates,
      clearError: true,
    });

    console.log(`[Scan Worker] Completed scan for ${repoMeta.fullName} in ${durationMs}ms. Found ${totalCandidates} candidates queued for verification.`);
    return { candidatesCount: totalCandidates, commitSha, scanId };
  } catch (err: any) {
    const durationMs = Date.now() - startTime;
    metricsCollector.recordDuration('scan', durationMs);
    metricsCollector.increment('scansFailed');

    console.error(`[Scan Worker] Failed scan for ${repoMeta.fullName}:`, err.message);
    await updateScan(scanId, {
      status: 'failed',
      errorMessage: err.message,
    });
    // Rethrow so BullMQ records job failure and retries according to queue options
    throw err;
  }
}

export function startScanWorker(): Worker | null {
  if (!getIsRedisConnected()) return null;

  const worker = new Worker<RepoScanJobData>(
    QUEUE_NAMES.REPO_SCAN,
    async (job: Job<RepoScanJobData>) => {
      return await processScanJob(job.data, undefined, job);
    },
    {
      connection: { url: config.redis.url },
      concurrency: 2,
    }
  );

  QueueManager.getInstance().registerWorker(QUEUE_NAMES.REPO_SCAN, worker);
  console.log('[BullMQ] Started repo-scan worker');
  return worker;
}
