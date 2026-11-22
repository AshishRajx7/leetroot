import { Queue, Worker, Job } from "bullmq";
import { config } from "../config/env";
import { getIsRedisConnected } from "../redis/client";
import { CandidateSnippet } from "../parser/tree-sitter";
import { metricsCollector } from "../metrics/metrics-collector";

export const QUEUE_NAMES = {
  REPO_SCAN: "repo-scan",
  LLM_VERIFY: "llm-verify",
  PROBLEM_SYNC: "problem-sync",
} as const;

export interface RepoScanJobData {
  repoFullName: string;
  forceRescan?: boolean;
  commitSha?: string;
  scanId?: number;
}

export interface LLMVerifyJobData {
  repoFullName: string;
  repoId: number;
  scanId: number;
  commitSha?: string;
  candidate: CandidateSnippet;
}

export interface ProblemSyncJobData {
  limit?: number;
}

export interface QueueJobCounts {
  waiting: number;
  active: number;
  completed: number;
  failed: number;
  delayed: number;
  paused: number;
}

export interface StopWorkersResult {
  success: boolean;
  drainedCount: number;
  timedOutWorkers: string[];
}

export class QueueManager {
  private static instance: QueueManager;
  public scanQueue: Queue | null = null;
  public verifyQueue: Queue | null = null;
  public syncQueue: Queue | null = null;
  private workers: Map<string, Worker> = new Map();

  private constructor() {
    this.initQueues();
  }

  public static getInstance(): QueueManager {
    if (!QueueManager.instance) {
      QueueManager.instance = new QueueManager();
    }
    return QueueManager.instance;
  }

  public initQueues(): void {
    if (getIsRedisConnected()) {
      const redisConnection = {
        url: config.redis.url,
      };

      this.scanQueue = new Queue(QUEUE_NAMES.REPO_SCAN, {
        connection: redisConnection,
        defaultJobOptions: {
          attempts: 2,
          backoff: { type: "exponential", delay: 5000 },
          removeOnComplete: 100,
        },
      });

      this.verifyQueue = new Queue(QUEUE_NAMES.LLM_VERIFY, {
        connection: redisConnection,
        defaultJobOptions: {
          attempts: 3,
          backoff: { type: "exponential", delay: 3000 },
          removeOnComplete: 500,
        },
      });

      this.syncQueue = new Queue(QUEUE_NAMES.PROBLEM_SYNC, {
        connection: redisConnection,
        defaultJobOptions: {
          attempts: 2,
          backoff: { type: "fixed", delay: 10000 },
          removeOnComplete: 50,
        },
      });

      console.log("[BullMQ] Initialized all 3 queues with Redis backend");
    } else {
      console.log(
        "[BullMQ] Running in Direct Mode (Redis disconnected, tasks dispatch asynchronously in-process)",
      );
    }
  }

  /**
   * Registers a running BullMQ Worker instance for lifecycle tracking and graceful shutdown.
   */
  public registerWorker(name: string, worker: Worker): void {
    this.workers.set(name, worker);

    worker.on("failed", (job: Job | undefined, err: Error) => {
      metricsCollector.increment("jobRetries");
      console.warn(
        `[BullMQ Worker: ${name}] Job ${job?.id} failed (attempt ${job?.attemptsMade}/${job?.opts.attempts}): ${err.message}`,
      );
    });
  }

  public getActiveWorkers(): Worker[] {
    return Array.from(this.workers.values());
  }

  /**
   * Gracefully shuts down all active BullMQ workers.
   * Drains in-flight jobs bounded by timeout.
   * Returns a structured result indicating success and any workers that timed out.
   */
  public async stopWorkers(
    timeoutMs: number = 10000,
  ): Promise<StopWorkersResult> {
    if (this.workers.size === 0) {
      return { success: true, drainedCount: 0, timedOutWorkers: [] };
    }

    console.log(
      `[BullMQ] Gracefully stopping ${this.workers.size} active worker(s)...`,
    );
    const timedOutWorkers: string[] = [];
    let drainedCount = 0;

    const closePromises = Array.from(this.workers.entries()).map(
      async ([name, worker]) => {
        let timer: any;
        try {
          const timeoutPromise = new Promise((_, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  new Error(`Timeout (${timeoutMs}ms) closing worker ${name}`),
                ),
              timeoutMs,
            );
          });
          await Promise.race([worker.close(), timeoutPromise]);
          clearTimeout(timer);
          drainedCount++;
          this.workers.delete(name);
          console.log(`[BullMQ] Worker ${name} closed cleanly.`);
        } catch (err: any) {
          clearTimeout(timer);
          timedOutWorkers.push(name);
          console.warn(
            `[BullMQ] Warning during worker ${name} shutdown: ${err.message}`,
          );
        }
      },
    );

    await Promise.all(closePromises);
    const success = timedOutWorkers.length === 0;
    return { success, drainedCount, timedOutWorkers };
  }

  /**
   * Closes all BullMQ Queue Redis connections cleanly.
   */
  public async closeQueues(): Promise<void> {
    const queuePromises: Promise<void>[] = [];
    if (this.scanQueue) queuePromises.push(this.scanQueue.close());
    if (this.verifyQueue) queuePromises.push(this.verifyQueue.close());
    if (this.syncQueue) queuePromises.push(this.syncQueue.close());

    await Promise.all(queuePromises);
    this.scanQueue = null;
    this.verifyQueue = null;
    this.syncQueue = null;
    console.log("[BullMQ] All queues closed cleanly.");
  }

  /**
   * Enqueues a repository scan job with deterministic job ID.
   * Prevents duplicate in-flight work while allowing completed/failed jobs to be re-enqueued.
   */
  public async addRepoScanJob(data: RepoScanJobData): Promise<string> {
    if (this.scanQueue) {
      const commitPart = data.commitSha ? `@${data.commitSha}` : "";
      const rawScanKey = `${data.repoFullName.toLowerCase()}${commitPart}`;
      const jobId = `scan_${Buffer.from(rawScanKey).toString("base64url")}`;

      // Prevent finished jobs from permanently blocking legitimate re-scanning,
      // while preserving in-flight deduplication for active/waiting/delayed jobs.
      const existingJob = await this.scanQueue.getJob(jobId);
      if (existingJob) {
        const state = await existingJob.getState();
        if (state === "completed" || state === "failed") {
          await existingJob.remove();
        }
      }

      const job = await this.scanQueue.add("scan", data, { jobId });
      return job.id || jobId;
    }

    // Fallback direct dispatch
    setTimeout(async () => {
      const { processScanJob } = await import("./workers/scan-worker");
      await processScanJob(data);
    }, 100);
    return `local-scan-${Date.now()}`;
  }

  /**
   * Enqueues an LLM verification job with deterministic collision-resistant job ID.
   * Prevents duplicate in-flight work while allowing completed/failed jobs to be re-enqueued.
   */
  public async addLLMVerifyJob(data: LLMVerifyJobData): Promise<string> {
    if (this.verifyQueue) {
      // Deterministic collision-resistant job ID based on repo, commit SHA, file path, and candidate location
      const commitSha =
        data.commitSha ||
        data.candidate.sourceUrl.match(/\/blob\/([^/]+)\//)?.[1] ||
        "main";
      const rawLocation = `${data.repoId}@${commitSha}:${data.candidate.filePath}:${data.candidate.startLine}-${data.candidate.endLine}`;
      const jobId = `verify_${Buffer.from(rawLocation).toString("base64url")}`;

      // Prevent finished (completed or failed) jobs from permanently blocking legitimate reprocessing,
      // while preserving in-flight deduplication for active/waiting/delayed jobs.
      const existingJob = await this.verifyQueue.getJob(jobId);
      if (existingJob) {
        const state = await existingJob.getState();
        if (state === "completed" || state === "failed") {
          await existingJob.remove();
        }
      }

      const job = await this.verifyQueue.add("verify", data, { jobId });
      metricsCollector.increment("candidatesSubmitted");
      return job.id || jobId;
    }

    // Fallback direct dispatch
    setTimeout(async () => {
      const { processVerifyJob } = await import("./workers/verify-worker");
      await processVerifyJob(data);
    }, 50);
    return `local-verify-${Date.now()}`;
  }

  /**
   * Enqueues a problem sync job with deterministic job ID.
   */
  public async addProblemSyncJob(
    data: ProblemSyncJobData = {},
  ): Promise<string> {
    if (this.syncQueue) {
      const jobId = `sync_catalog_${data.limit || 250}`;

      const existingJob = await this.syncQueue.getJob(jobId);
      if (existingJob) {
        const state = await existingJob.getState();
        if (state === "completed" || state === "failed") {
          await existingJob.remove();
        }
      }

      const job = await this.syncQueue.add("sync", data, { jobId });
      return job.id || jobId;
    }

    // Fallback direct dispatch
    setTimeout(async () => {
      const { processSyncJob } = await import("./workers/sync-worker");
      await processSyncJob(data);
    }, 100);
    return `local-sync-${Date.now()}`;
  }

  /**
   * Retrieves aggregate job status counts across all queues for operational observability.
   */
  public async getQueueMetrics(): Promise<Record<string, QueueJobCounts>> {
    const metrics: Record<string, QueueJobCounts> = {};

    const queues = [
      { name: QUEUE_NAMES.REPO_SCAN, queue: this.scanQueue },
      { name: QUEUE_NAMES.LLM_VERIFY, queue: this.verifyQueue },
      { name: QUEUE_NAMES.PROBLEM_SYNC, queue: this.syncQueue },
    ];

    for (const { name, queue } of queues) {
      if (queue) {
        try {
          const counts = await queue.getJobCounts(
            "waiting",
            "active",
            "completed",
            "failed",
            "delayed",
          );
          const isPaused = await queue.isPaused().catch(() => false);
          metrics[name] = {
            waiting: counts.waiting || 0,
            active: counts.active || 0,
            completed: counts.completed || 0,
            failed: counts.failed || 0,
            delayed: counts.delayed || 0,
            paused: isPaused ? 1 : 0,
          };
        } catch {
          metrics[name] = {
            waiting: 0,
            active: 0,
            completed: 0,
            failed: 0,
            delayed: 0,
            paused: 0,
          };
        }
      } else {
        metrics[name] = {
          waiting: 0,
          active: 0,
          completed: 0,
          failed: 0,
          delayed: 0,
          paused: 0,
        };
      }
    }

    return metrics;
  }
}
