/**
 * LeetRoot Lightweight Operational Metrics Collector
 *
 * Provides thread-safe, structured operational metrics for:
 * - Scans started, completed, and failed
 * - Files inspected and AST candidates detected
 * - Verification submission, verification success, and rejections
 * - Transient vs. permanent verification failures
 * - Job retries and execution durations
 *
 * Design & Persistence Architecture:
 * Metrics are tracked in-memory using lightweight thread-safe atomic counters.
 * In accordance with 12-factor application architecture and cloud-native observability standards,
 * in-memory metrics reset upon process restart by design. For persistent historical trends across
 * process restarts, metrics are scraped by external telemetry collectors (e.g., Prometheus /
 * OpenTelemetry / Datadog) via the authenticated GET /api/metrics endpoint.
 *
 * Avoids logging API keys, tokens, credentials, or sensitive connection parameters.
 */

export interface PipelineMetrics {
  scansStarted: number;
  scansCompleted: number;
  scansFailed: number;
  filesInspected: number;
  candidatesDiscovered: number;
  candidatesSubmitted: number;
  candidatesVerified: number;
  candidatesRejected: number;
  transientVerificationFailures: number;
  permanentVerificationFailures: number;
  jobRetries: number;
  lastScanDurationMs: number;
  lastVerificationDurationMs: number;
}

class MetricsCollector {
  private static instance: MetricsCollector;

  private metrics: PipelineMetrics = {
    scansStarted: 0,
    scansCompleted: 0,
    scansFailed: 0,
    filesInspected: 0,
    candidatesDiscovered: 0,
    candidatesSubmitted: 0,
    candidatesVerified: 0,
    candidatesRejected: 0,
    transientVerificationFailures: 0,
    permanentVerificationFailures: 0,
    jobRetries: 0,
    lastScanDurationMs: 0,
    lastVerificationDurationMs: 0,
  };

  private constructor() {}

  public static getInstance(): MetricsCollector {
    if (!MetricsCollector.instance) {
      MetricsCollector.instance = new MetricsCollector();
    }
    return MetricsCollector.instance;
  }

  public increment(
    key: keyof Omit<PipelineMetrics, 'lastScanDurationMs' | 'lastVerificationDurationMs'>,
    by: number = 1
  ): void {
    if (typeof this.metrics[key] === 'number') {
      (this.metrics[key] as number) += by;
    }
  }

  public recordDuration(type: 'scan' | 'verification', durationMs: number): void {
    if (type === 'scan') {
      this.metrics.lastScanDurationMs = Math.max(0, Math.round(durationMs));
    } else if (type === 'verification') {
      this.metrics.lastVerificationDurationMs = Math.max(0, Math.round(durationMs));
    }
  }

  public getSnapshot(): Readonly<PipelineMetrics> {
    return { ...this.metrics };
  }

  public resetForTesting(): void {
    this.metrics = {
      scansStarted: 0,
      scansCompleted: 0,
      scansFailed: 0,
      filesInspected: 0,
      candidatesDiscovered: 0,
      candidatesSubmitted: 0,
      candidatesVerified: 0,
      candidatesRejected: 0,
      transientVerificationFailures: 0,
      permanentVerificationFailures: 0,
      jobRetries: 0,
      lastScanDurationMs: 0,
      lastVerificationDurationMs: 0,
    };
  }
}

export const metricsCollector = MetricsCollector.getInstance();
