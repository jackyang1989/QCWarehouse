# PKG-11 Wave 75（TASK-237 · E632–E634）监控、运维及真实状态（§69 / §92 / §111 / PAGE-M29 / OPS-03）验收证据

- **任务编号**：`TASK-237`（`PKG-11 Wave 75 · E632–E634`）
- **开发与回退基线**：`cf97770cb13baa1db9aade7163abc8857f09250d`（`main`）
- **独立只读审计**：`54474a58-059a-4d23-acd4-47180d7ddd60`（Round-1 识别 `0 P0 / 2 P1 / 3 P2` 并逐项根因整改后，Round-2 正式签发 **`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**；随后因品牌连写规范将外发 `User-Agent` 调整为 `QC-Warehouse-Monitoring/1.0` 并重跑全量构建与 470 项集成门禁）
- **最终状态**：`待验收`（完整 5 阶段 `scripts/gate.sh` 全绿 **470/470 PASS**；历史 `001`–`079`、`docs/contracts/*`、`staffTabs("admin", ["finance"|"support"|"template_admin"])`、`scheduled_job_checkpoints` 10 行及 `## L04` `PRODUCTION_NOT_READY` 保持零破坏）

---

## 1. Pre-080 隔离备份恢复演练与增量迁移 `080`

在写入 `080` 迁移前于基线 `cf97770cb13baa1db9aade7163abc8857f09250d` 执行 `SOURCE_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_test" node scripts/pre-migration-backup-restore.mjs`：

| 指标 | 实测结果 |
|---|---|
| `git_sha` | `cf97770cb13baa1db9aade7163abc8857f09250d` |
| `migrations_verified` | `79` |
| `immutable_triggers_verified` | `5` |
| `dump_bytes` | `4232066` |
| `dump_sha256` | `bac7f5e897bc8dab069e4ca692f50112a5343b9a90d14b5b045f570df08c9bbf` |
| `manifest_sha256` | `7eff669f1b507c1e28810e436d8338bf20f6410067e49420ffc6351f4027c70f` |
| `corrupt_backup_rejected` | `true` |
| `rpo_seconds` | `1` |
| `rto_ms` | `3321` |
| `all_assertions_passed` | `true` |

增量迁移 [080_monitoring_health_alerts_and_inspections.sql](../../../packages/db/migrations/080_monitoring_health_alerts_and_inspections.sql)：
1. `monitoring_probe_snapshots`：全 13 域（`database` / `object_storage` / `payments` / `email` / `whatsapp` / `ai_translation` / `ocr` / `logistics_tracking` / `capture_devices` / `worker_pools` / `pdf_rendering` / `temp_disk_runtime` / `backup_recovery`）只追加探针样本快照，含 `freshness_ttl_seconds` 与 `55000` 只追加不可变触发器 `guard_monitoring_probe_snapshots_immutable`。
2. `monitoring_alerts`：按 `dedup_key WHERE status IN ('open', 'acknowledged')` 去重聚类告警表，`occurrence_count`、`runbook_hint`、`resolution_source` 与全行 `55000` 冻结触发器 `guard_monitoring_alerts_no_delete`（进入 `'resolved'` 即整行冻结，严禁删改）。
3. `monitoring_alert_channels`：外部故障通知通道配置表（预置 `primary_ops_webhook`），真实地址密文存放于 `endpoint_ciphertext bytea`（AES-256-GCM 封装），界面仅透出脱敏 `endpoint_masked` 与 `has_endpoint_secret`。
4. `ops_periodic_check_runs`：日（`daily`）/ 周（`weekly`）/ 月（`monthly`）定期运维巡检不可变留痕表，配 `55000` 触发器 `guard_ops_periodic_check_runs_immutable`。

---

## 2. 核心架构与真实状态门禁交付

1. **13 域真实探针、严格非绿语义与分层公开健康探针**（[monitoring-center.ts](../../../packages/core/monitoring-center.ts) / [route.ts](../../../app/api/health/%5Bprobe%5D/route.ts)）：
   - `getPublicLiveness` 与 `getPublicReadiness` 分别为 `/api/health/live` 及 `/api/health/ready`（同步暴露 `/api/v1/health/{live,ready}`）提供零泄漏检测；就绪探针强核验 DB 连通与 `qc_migrations >= 80`（未迁完即返回 `503 unavailable`）。
   - `runMonitoringProbeSweep` 顺序探查全部 13 域：未启用邮件通道时 `email` 诚实报 `unknown`（绝不伪装绿色）、未启用可选 OCR/WhatsApp/AI 报 `disabled` 且不拖拽整站就绪态；停止 Worker 心跳立即触发 `worker_pools` `unavailable`（`WORKER_HEARTBEAT_STALE`）并使 `overall_status = 'unavailable'`；超 `freshness_ttl_seconds` 陈旧指标自动降级为 `stale_unknown`（非绿）。
   - `acknowledgeMonitoringAlert` 仅记受理而不清故障；`resolveMonitoringAlert` 先重跑目标域实时探针，仍未恢复则拒收（`409 MONITORING_ALERT_FAULT_STILL_ACTIVE`）；仅当探针实际恢复才自动关闭或核销。
2. **外部通道 SSRF 防护、真实队列异步推送、定期巡检与 `PAGE-M29` 工作台**（[monitoring-center.ts](../../../packages/core/monitoring-center.ts) / [http.ts](../../../packages/core/http.ts) / [authz-contract.ts](../../../packages/core/authz-contract.ts) / [portal-routes.ts](../../../packages/core/portal-routes.ts) / [messages.ts](../../../packages/core/i18n/messages.ts) / [admin-monitoring.tsx](../../../app/admin-monitoring.tsx) / [portal.tsx](../../../app/portal.tsx)）：
   - `validateAndMaskExternalWebhookUrl` 复用 `assertSafeStorageEndpoint` + `assertSafeStorageEndpointDns`（拦截 HTTP、localhost、私网 RFC1918、CGNAT `100.64/10`、`::`、云元数据与 `::ffff:` IPv6 映射环回/内网地址，且不误杀 `fc-*` 公网域名），剥离查询令牌入 `endpoint_masked` 并用 `seal`/`unseal` 加密存储真实目标 URL；探针扫面只落 `'queued'` 并按 `min_severity` 过滤，经 `POST /staff/admin/monitoring/alerts/dispatch` 真实发起 `QC-Warehouse-Monitoring/1.0` HTTPS 请求后依实际响应落 `'delivered'` 或 `'failed'`。
   - `/staff/admin/monitoring/jobs/:id/safe-retry` 复用 `retryFailedJob`（阻断 `unknown_outcome` 盲目重放并返回 `409 UNKNOWN_OUTCOME_REQUIRES_RECONCILE`）；`runPeriodicOpsCheck` 覆盖 `daily`/`weekly`/`monthly` 三级全面检查；挂载 `PAGE-M29 /admin/monitoring` 至 `["super_admin"]`（严密保留 `staffTabs("admin", ["finance"|"support"|"template_admin"])`）及 5 项新双语错误码（`492` 固定键全量配对）。

---

## 3. 全量验证与独立审计结论

1. **Wave 75 专项套件 `T75-1`–`T75-5` + 品牌规范校验（[tests/pkg11-wave75-monitoring-real-health-alerts.test.mts](../../../tests/pkg11-wave75-monitoring-real-health-alerts.test.mts)）**：`8/8 PASS`（Wave 75 `5/5` + 品牌拼写/图标 `3/3`），跨 Wave 回归套 `97/97 PASS`（0 fail, 0 skip）。
2. **Round-2 独立只读审计（`54474a58-059a-4d23-acd4-47180d7ddd60`）**：**`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**（随后的 `QC-Warehouse-Monitoring/1.0` 单行 `User-Agent` 连字修正亦已重跑完整 `node-checks`、`QCW_DEMO=0 next build` 与 Stage 5 集成门禁实证通过）。
3. **完整 5 阶段 `scripts/gate.sh`（全部修改定稿后实测）**：
   - `python-contracts`：`264 tasks (174 historical + 90 active), E1–E654, 121 pages, 147 cases, 82 AT, 67 gates, 51 ops`, 16 negative regression tests OK (`6.271s`)
   - `node-checks`：`tsc --noEmit` 0 errors，`check:i18n` `492 fixed keys (en-US/zh-CN complete, 0 placeholder mismatches, 16 SEO routes paired)`
   - `database`：空库 `qcw_gate_w75` 从 `001`–`080` 顺序迁移 + `docs/contracts/verify.sql` + 核心不可变触发器检查全过
   - `build`：`QCW_DEMO=0 npx next build`（Next.js 16.4.5 Turbopack，含 `/api/health/[probe]`）0 errors
   - `integration`：独立临时库 `qcw_test-gate-1796601395-93354` 全量 **470/470 PASS**（0 fail, 0 cancelled, 0 skipped, `309.67s`）
