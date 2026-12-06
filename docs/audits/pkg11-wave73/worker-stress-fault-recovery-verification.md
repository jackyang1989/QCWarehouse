# PKG-11 Wave 73（TASK-238 · E592–E594）Worker全消费者压力与故障复验（§70 / §69 / §91 / §92 / PAGE-M15 / JOB-01 / JOB-02 / AI17）验收证据

- **任务编号**：`TASK-238`（`PKG-11 Wave 73 · E592–E594`）
- **开发与回退基线**：`e5fad5b5f0cf020144a8b9ba23f6bece4ea38bfb`（`main`）
- **独立只读审计**：`8505858c-5316-4078-9ba0-faad10b04e24`（Round-1 识别 `0 P0 / 3 P1 / 4 P2` 并逐项根因整改后，Round-2 正式签发 **`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**）
- **最终状态**：`待验收`（完整 5 阶段 `scripts/gate.sh` 全绿 **460/460 PASS**；历史 `001`–`077`、`docs/contracts/*`、`staffTabs`、`## L04` `PRODUCTION_NOT_READY` 与原有 `OperationsDesk` 面板保持零破坏）

---

## 1. Pre-078 隔离备份恢复演练与增量迁移 `078`

在写入 `078` 迁移前于基线 `e5fad5b5f0cf020144a8b9ba23f6bece4ea38bfb` 执行 `SOURCE_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_test" node scripts/pre-migration-backup-restore.mjs`：

| 指标 | 实测结果 |
|---|---|
| `git_sha` | `e5fad5b5f0cf020144a8b9ba23f6bece4ea38bfb` |
| `migrations_verified` | `77` |
| `immutable_triggers_verified` | `5` |
| `dump_bytes` | `2420565` |
| `dump_sha256` | `8e5b2911736ceee688ac1c343cdc9d046530a1a9d6f6440e8c928b65751c0084` |
| `manifest_sha256` | `dfffbd44f93a49da765a86a78747c598694ab79bf9258a6d923f249826aee706` |
| `corrupt_backup_rejected` | `true` |
| `rpo_seconds` | `1` |
| `rto_ms` | `3049` |
| `all_assertions_passed` | `true` |

增量迁移 [078_worker_pool_runtime_and_scheduler.sql](../../../packages/db/migrations/078_worker_pool_runtime_and_scheduler.sql)：
1. `outbox_events`（复用 `014` 新增的 `pool`、`lease_owner`、`lease_token`、`lease_expires_at`、`outcome_state`）：只追加运行态与治理字段 `heartbeat_at`、`started_at`、`finished_at`、`duration_ms`、`cancelled_at`、`cancelled_by`、`cancel_reason`、`reconciled_by`、`reconciled_at`、`reconcile_note`、`external_request_id` 及部分调度索引（`outbox_events_pool_sched_idx`、`outbox_events_lease_active_idx`）。
2. `worker_heartbeats`：多执行池多通道心跳表（按 `worker_id` 唯一键记录 `pool`、`status`、`pid`、`active_jobs`、`max_concurrency`、`rss_mb`、`heap_used_mb`、`event_loop_lag_ms`、`last_heartbeat_at`）。
3. `scheduled_job_checkpoints`：可靠定时调度检查点表，预置 `checkout_expiration`、`stripe_settlement`、`tracking_subscribe`、`tracking_sync`、`stale_media_cleanup`、`expired_upload_cleanup`、`expired_ocr_cleanup`、`ordinary_storage_cycle`、`golden_custody_sweep`、`scheduled_campaigns` 全部 10 类真实任务，包含单实例租约、周期时区、暂停原因、`missed_runs_detected` 与退避失败计数。
4. `worker_execution_audit_logs`：只追加执行生命周期轨迹表（`leased`、`lease_reclaimed`、`completed`、`retry_scheduled`、`dead_lettered`、`unknown_outcome_marked`、`unknown_outcome_reconciled`、`operator_retried`、`operator_cancelled`、`schedule_executed`、`schedule_catchup`、`schedule_paused`、`schedule_resumed`），配备 `55000` 触发器 `guard_worker_execution_audit_logs()`。

---

## 2. 核心架构与故障恢复交付

1. **5 级资源隔离池与事务外围栏执行**（[worker-runtime.ts](../../../packages/core/worker-runtime.ts) / [worker.ts](../../../packages/core/worker.ts) / [scripts/worker.ts](../../../scripts/worker.ts) / [ocr.ts](../../../packages/core/ocr.ts)）：
   - 实现 `POOL_PRIORITY_ORDER`：`payment_settlement (100)` → `delivery_notification (80)` → `report_render (60)` → `media_processing (40)` → `translation_batch (20)`。
   - `claimNextOutboxJobForPool` 在短事务中先取 `lock(db, 'pool-claim:' + poolName)` 串行化并发配额计数（其中 `media_processing` 同步并入 `ocr_jobs WHERE state = 'processing'` 配额上限），按权威事件映射匹配（兼容默认 `pool = 'delivery_notification'` 历史行）并通过 `FOR UPDATE SKIP LOCKED` 认领与回收过期租约（`lease_reclaimed`）。
   - 标准事务作业在同一事务内校验并消费 `lease_token`（失租或篡改统一抛 `STALE_QUEUE_LEASE` 安全回滚领域写入）；`ocr.extract`（`runOcrJobIsolated(..., { managedByOutboxWorker: true })`）、`ai.translate`、`report_render`、`privacy_export`、Email 与 WhatsApp 均在事务外执行长耗时 I/O 并由各自池独占完成围栏与审计。
   - `scripts/worker.ts` 为各池按 `Math.min(2, maxConcurrency)` 派生独立 `pid-${pid}:${pool}:lane-${lane}` 循环通道与独立调度循环，支持进程内存 RSS/Heap 心跳与优雅退出。
2. **永久错误直进死信、`unknown_outcome` 外部对账阻断与真实超时归一化**：
   - `classifyOutboxWorkerErrorCode` 将 Stripe/上游模糊网络超时（`StripeConnectionError`、`ETIMEDOUT`、`ECONNRESET`、`TimeoutError`、`AbortError` 等）精准归类为 `STRIPE_TIMEOUT` / `EMAIL_PROVIDER_TIMEOUT` / `UPSTREAM_AMBIGUOUS_TIMEOUT`，与 `IRREVERSIBLE_EXTERNAL_EVENT_TYPES` 联合置 `outcome_state = 'unknown_outcome'`，阻断自动重领、盲目 `/retry` 与盲目 `/cancel`（均返 `409 UNKNOWN_OUTCOME_REQUIRES_RECONCILE`），仅允许经 `POST /staff/admin/jobs/:id/reconcile-unknown`（`confirmed_applied` / `confirmed_not_sent` / 显式复核授权）恢复或结案。
   - 永久性错误立即按所在池 `maxAttempts` 进入死信，临时错误采用带 `[0.75, 1.25]` 抖动的有界指数退避；`failedJobs` 随每行透出该池真实 `max_attempts`（如 `ai.translate` 为 `5`）。
3. **10 类定时任务单实例检查点、漏跑补偿与运维控制台**（[worker-runtime.ts](../../../packages/core/worker-runtime.ts) / [global-config-inventory.ts](../../../packages/core/global-config-inventory.ts) / [http.ts](../../../packages/core/http.ts) / [app/operations-desk.tsx](../../../app/operations-desk.tsx) / [messages.ts](../../../packages/core/i18n/messages.ts)）：
   - `trackingTick` 与后台调度均收敛于 `runScheduledJobCheckpoints`（`FOR UPDATE SKIP LOCKED` + 单实例租约、事务外幂等执行、`missed_runs_detected` 累加及 `schedule_catchup` 审计）；支持单任务暂停/恢复/立即触发及由 Config Inventory 双人 SoD 治理的 `site.maintenance_mode` 全站维护暂停。
   - `sanitizeJobPayloadSummary` 严格剥离密钥、令牌、邮箱与收件地址，`scheduled_job_checkpoints` 读接口显式剔除内部 `lease_token`；新增 `/staff/admin/jobs/overview`、`/:id/cancel`、`/:id/reconcile-unknown`、`/schedules/:jobKey/{pause,resume,run-now}`（全部强制 `super_admin` + `requireStaffMfa`）与 `PAGE-M15` `<WorkerPoolRuntimePanel/>` 及 5 个双语错误码（`479` 固定键全量配对）。

---

## 3. 全量验证与独立审计结论

1. **Wave 73 专项套件 `T73-1`–`T73-5` & OCR Wave 34（[tests/pkg11-wave73-worker-stress-fault-recovery.test.mts](../../../tests/pkg11-wave73-worker-stress-fault-recovery.test.mts)）**：`13/13 PASS`（0 fail, 0 skip）。
2. **Round-2 独立只读审计（`8505858c-5316-4078-9ba0-faad10b04e24`）**：**`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**。
3. **完整 5 阶段 `scripts/gate.sh`（Round-2 修复后实测）**：
   - `python-contracts`：`264 tasks, E1–E654, 121 pages, 147 cases, 82 AT, 67 gates, 51 ops`, 16 negative regression tests OK (`5.730s`)
   - `node-checks`：`tsc --noEmit` 0 errors，`check:i18n` `479 fixed keys (16 SEO routes paired)`
   - `database`：空库 `qcw_gate_w73` 从 `001`–`078` 顺序迁移 + `docs/contracts/verify.sql` + 核心不可变触发器检查全过
   - `build`：`QCW_DEMO=0 npx next build`（Next.js 16.4.5 Turbopack）0 errors
   - `integration`：独立临时库 `qcw_test-gate-1796598330-69928` 全量 **460/460 PASS**（0 fail, 0 cancelled, 0 skipped）
