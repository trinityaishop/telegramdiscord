import type { Job } from "../domain/types";
import { escapeHtml } from "../lib/security";
import { alertAdmins, type JobHandler, type WorkerDeps } from "./common";
import { handlers as defaultHandlers } from "./registry";

export interface WorkerOptions {
  batchSize?: number;
  leaseSeconds?: number;
  deadlineMs?: number; // stop claiming new work before the serverless timeout
  handlers?: Record<string, JobHandler>;
}

export interface WorkerStats {
  processed: number;
  failed: number;
  dead: number;
}

/**
 * Drains the job queue until it is empty or the deadline passes. Safe to run
 * many instances at once (claim_jobs uses SKIP LOCKED), which is how it is
 * used: kicked inline right after a purchase for low latency, and by cron as
 * the safety net.
 */
export async function runWorker(deps: WorkerDeps, opts: WorkerOptions = {}): Promise<WorkerStats> {
  const { batchSize = 20, leaseSeconds = 60, deadlineMs = 25_000, handlers = defaultHandlers } = opts;
  const stopAt = Date.now() + deadlineMs;
  const stats: WorkerStats = { processed: 0, failed: 0, dead: 0 };

  while (Date.now() < stopAt) {
    const jobs = await deps.db.query<Job>("select * from claim_jobs($1, $2)", [batchSize, leaseSeconds]);
    if (jobs.length === 0) break;

    await Promise.all(
      jobs.map(async (job) => {
        const log = deps.log.child({ jobId: job.id, kind: job.kind, attempt: job.attempts });
        const start = performance.now();
        try {
          const handler = handlers[job.kind];
          if (!handler) throw new Error(`no handler for job kind "${job.kind}"`);
          await handler(job.payload, { ...deps, log });
          await deps.db.query("select complete_job($1)", [job.id]);
          stats.processed++;
          log.info("job.done", { durationMs: Math.round(performance.now() - start) });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const [{ fail_job: status }] = await deps.db.query<{ fail_job: string }>("select fail_job($1, $2)", [job.id, message]);
          stats.failed++;
          log.error("job.failed", { err, status, durationMs: Math.round(performance.now() - start) });
          if (status === "dead") {
            stats.dead++;
            await alertAdmins(deps, `Job <b>${escapeHtml(job.kind)}</b> #${job.id} failed permanently after ${job.attempts} attempts:\n<code>${escapeHtml(message.slice(0, 500))}</code>`);
          }
        }
      }),
    );
  }
  return stats;
}
