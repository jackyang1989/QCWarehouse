import { pool, transaction, type DB } from "../db";
import { guard, uuid } from "./common";

export async function claimReportRenderLease(db: DB, jobId: string, workerId: string, leaseSeconds: number) {
  const job = (await db.query<Record<string, unknown>>(
    `UPDATE report_render_jobs
     SET status = 'claimed', worker_id = $2, claimed_at = clock_timestamp(),
         lease_expires_at = clock_timestamp() + make_interval(secs => $3), updated_at = now()
     WHERE id = $1 AND (status = 'queued' OR (status = 'claimed' AND lease_expires_at <= clock_timestamp()))
     RETURNING *`,
    [jobId, workerId, leaseSeconds],
  )).rows[0];
  guard(job, "REPORT_RENDER_JOB_ACTIVE", "The report job is already leased by an active renderer.", 409);

  const token = uuid();
  await db.query(
    `INSERT INTO report_render_job_leases (job_id, token) VALUES ($1, $2)
     ON CONFLICT (job_id) DO UPDATE SET token = excluded.token`,
    [jobId, token],
  );
  return { job, token };
}

export async function hasCurrentReportRenderLease(jobId: string, token: string, db?: DB): Promise<boolean> {
  // Result writers lock the job first so reclaims cannot race their transaction.
  if (db) await db.query("SELECT id FROM report_render_jobs WHERE id = $1 FOR UPDATE", [jobId]);
  return Boolean((await (db ?? pool).query(
    `SELECT 1 FROM report_render_jobs j JOIN report_render_job_leases l ON l.job_id = j.id
     WHERE j.id = $1 AND l.token = $2 AND j.status = 'claimed' AND j.lease_expires_at > clock_timestamp()`,
    [jobId, token],
  )).rowCount);
}

export async function renewReportRenderLease(jobId: string, token: string, leaseSeconds: number): Promise<boolean> {
  return transaction(async (db) => {
    if (!await hasCurrentReportRenderLease(jobId, token, db)) return false;
    return Boolean((await db.query(
      `UPDATE report_render_jobs
       SET lease_expires_at = clock_timestamp() + make_interval(secs => $2), updated_at = now()
       WHERE id = $1 AND lease_expires_at > clock_timestamp()`,
      [jobId, leaseSeconds],
    )).rowCount);
  });
}
