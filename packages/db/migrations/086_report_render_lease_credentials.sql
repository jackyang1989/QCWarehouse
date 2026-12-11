CREATE TABLE report_render_job_leases (
  job_id uuid PRIMARY KEY REFERENCES report_render_jobs(id),
  token uuid NOT NULL
);
