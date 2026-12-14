import { setTimeout as sleep } from "node:timers/promises";
import { trackingTick, workPoolOnce } from "../packages/core/worker";
import { POOL_PRIORITY_ORDER, recordWorkerHeartbeat } from "../packages/core/worker-runtime";
import { QUEUE_EXECUTION_POOLS, type QueuePoolName } from "../packages/core/queue-contract";
import { pool } from "../packages/db";

const IDLE_SLEEP_MS_BY_POOL: Record<QueuePoolName, number> = {
  payment_settlement: 400,
  delivery_notification: 750,
  report_render: 1500,
  media_processing: 1500,
  translation_batch: 2000,
};

async function runPoolLoop(poolName: QueuePoolName, laneIndex: number, isRunning: () => boolean): Promise<void> {
  const workerId = `pid-${process.pid}:${poolName}:lane-${laneIndex}`;
  await recordWorkerHeartbeat(poolName, workerId, { status: "running", activeJobs: 0 });
  while (isRunning()) {
    try {
      const worked = await workPoolOnce(poolName, { workerId });
      if (!worked) {
        await sleep(IDLE_SLEEP_MS_BY_POOL[poolName]);
      }
    } catch {
      await recordWorkerHeartbeat(poolName, workerId, { status: "degraded", activeJobs: 0 });
      console.error(`Worker pool ${poolName} job failed. Check the retry record.`);
      await sleep(2000);
    }
  }
  await recordWorkerHeartbeat(poolName, workerId, { status: "stopped", activeJobs: 0 });
}

async function runSchedulerLoop(isRunning: () => boolean): Promise<void> {
  const workerId = `pid-${process.pid}:scheduler`;
  await recordWorkerHeartbeat("scheduler", workerId, { status: "running", activeJobs: 0 });
  const backupExecutor = process.env.QCW_BACKUP_EXECUTOR_ENABLED === "1"
    ? async () => {
        const { runDueBackup } = await import("./execute-backup-schedule");
        await runDueBackup();
        return { executed: true };
      }
    : undefined;
  while (isRunning()) {
    try {
      await trackingTick({ workerId, forceDue: false, backupExecutor });
    } catch {
      await recordWorkerHeartbeat("scheduler", workerId, { status: "degraded", activeJobs: 0 });
      console.error("Scheduler tick failed. Check scheduled_job_checkpoints.");
    }
    if (isRunning()) {
      await sleep(15_000);
    }
  }
  await recordWorkerHeartbeat("scheduler", workerId, { status: "stopped", activeJobs: 0 });
}

async function main() {
  let running = true;
  process.on("SIGINT", () => {
    running = false;
  });
  process.on("SIGTERM", () => {
    running = false;
  });

  const poolLoops = POOL_PRIORITY_ORDER.map((poolName) => {
    const laneCount = Math.min(2, QUEUE_EXECUTION_POOLS[poolName].maxConcurrency);
    return Array.from({ length: laneCount }, (_, idx) => runPoolLoop(poolName, idx + 1, () => running));
  }).flat();

  await Promise.all([...poolLoops, runSchedulerLoop(() => running)]);
  await pool.end();
}

void main();
