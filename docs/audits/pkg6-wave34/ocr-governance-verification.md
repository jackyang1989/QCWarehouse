# PKG-6 Wave 34（TASK-206A · E341–E343）验证与独立审计闭环报告

- **任务编号**：`TASK-206A / PKG-6 · E341–E343`（复用现有 `ocr.ts` 与 PaddleOCR/Vision 适配；增量后台供应商、凭证、限流、诊断与权限治理；OCR 辅助可选且未配置不阻断人工）
- **回退基准（Parent Commit）**：`82270900920805af5f42973760800c768f68a121`
- **增量迁移**：`packages/db/migrations/042_ocr_governance_and_usage_ledger.sql`（严格只追加；历史 `001`–`041`、`docs/contracts/*` 与 `L04` 全部 67 项正式门禁零改动）
- **当前台账状态**：`待验收`（独立只读 Reviewer 终审 `918b4206-6c17-419b-9d7e-48603e71edb7` 已签发 **`VERDICT: PASS`**）

---

## 1. Pre-042 隔离备份恢复演练与空库结构验证

1. **Pre-`042` 隔离备份恢复演练**（`node scripts/pre-migration-backup-restore.mjs` 对隔离测试库执行完整 `pg_dump`/`pg_restore` 与完整性校验）：
   - `migrations_verified=41`、`immutable_triggers_verified=5`
   - `dump_bytes=3001979`
   - `dump_sha256=b6d8ca05a4b9fe937ad3bd3b1b020d22b7557b2ff4fc7a562a34bf008881a384`
   - `manifest_sha256=7fd50ff91f055c99c25ce94f675d22518a8bd1b9d66a9b1027f515e371d9fd9c`
   - `corrupt_backup_rejected=true`、`rpo_seconds=0`、`rto_ms=2514`、`all_assertions_passed=true`
2. **空库 `001`–`042` 与不可变账本契约验证**：
   - 在临时空库 `qcw_t206a_empty` 顺序执行 `001`–`042` 与 `docs/contracts/verify.sql`，验证通过后清理临时库。
   - 实证结果：`EMPTY_DB_VERIFY_OK: migrations=42 job_delete_ok=true update_rejected=true delete_rejected=true`（`ocr_provider_usage_ledger` 仅保留普通 UUID 引用 `job_id`，确保过期测试任务删除不触碰只追加账本，同时 `trg_ocr_provider_usage_ledger_immutable` 拦截任何 `UPDATE`/`DELETE` 并抛出 SQLSTATE `55000`）。

---

## 2. 核心工程交付清单

- **数据库增量迁移**：
  - `packages/db/migrations/042_ocr_governance_and_usage_ledger.sql`：为 `ocr_jobs` 增量补充 `purpose`（`purchase_evidence` / `size_chart` / `general_text`）、`storage_object_id`（`REFERENCES storage_objects(id)`）、`requested_provider_key`、`cost_estimate_usd`、脱敏 `diagnostics`、`cancelled_by`/`cancelled_at` 及查询索引；新建只追加不可变计量账本 `ocr_provider_usage_ledger`（含 `trg_ocr_provider_usage_ledger_immutable` 触发器）并为 `paddle_ocr` / `google_vision_ocr` / `google_docai` 无损合并 §54 默认限流预算配置。
- **动态 RBAC 与权限边界（`TASK-180`）**：
  - `packages/core/authz-contract.ts` & `packages/core/rbac-admin.ts`：新增 `"ocr.read"`、`"ocr.configure"`、`"ocr.test_extract"`、`"ocr.diagnose"`，导出 `requireStaffPermission` 并在 `computeEffectiveStaffPermissions` 中联动 `pc_navigation`；
  - `packages/core/portal-routes.ts`、`app/portal.tsx`、`app/admin-ocr.tsx`：基于 `/staff/me/effective-permissions` 实现 `PAGE-M45` (`/admin/integrations/ocr`) 的动态 RBAC 路由准入与细粒度界面操作收敛，同时保持非 OCR 域（Stripe/PayPal/Storage/AI/Email）与预设角色测试守卫零放宽。
- **供应商治理、凭证生命周期与 SSRF 防护**：
  - `packages/core/integrations-admin.ts`：校验 §54 超时/重试/并发/日限/月限/预算/语言/用途边界；禁止空 Vision URL、HTTP/内网 IP/越权域名；强制所有 Vision 请求携带 `redirect: "error"`；拦截未配置 `api_key` 的 `google_vision_ocr` 及未验证的 `google_docai` 标为 `enabled`/`verified`；保存或轮换 OCR 密钥自动重置健康状态为 `unknown`，吊销 `google_vision_ocr` `api_key` 自动关闭并置为 `unconfigured`；`listIntegrationHub` 按 `domain` 严格隔离 `providers`、`secrets`、`usageStats` 与 `recentEvents`，禁止跨领域事件/密钥摘要泄露。
- **OCR 引擎编排、限流预算、`TASK-186` 对象存储与 `TASK-238A` 隔离池**：
  - `packages/core/ocr.ts`：实现脱敏诊断函数 `sanitizeOcrDiagnosticText`（绝不将明文密钥或 `raw_text` 写入日志/账本/诊断）、多页 PDF 真实页码保留与有界瞬态重试、`pg_advisory_xact_lock` + 并发/`daily_call_limit`/`monthly_call_limit`/`free_tier_units_monthly` + `monthly_budget_usd` 校验、不可用/降级回退及带外 `blocked_*` 记账；打通 `storage_objects` 私有文件校验、SHA-256 核验与 `storage_access_audit`（`stream_read`/`granted_ocr`）；实现 `runOcrJobIsolated`（Phase 1 拿锁标记 `processing` 并解析 `storageProvider`，Phase 2 在无数据库事务下流式读字节并运行 OCR 且异常时自愈回落 `'failed'` 防止并发槽位死锁，Phase 3 短事务落盘结果与账本）；新增 `getCustomerOcrAvailability`（`GET /me/ocr/status`）、`adminOcrDiagnostics`（`GET /staff/admin/ocr/diagnostics`）、`adminRetryOcrJob` 与 `adminCancelOcrJob`；保持 `confirmOcrCandidates` 返回 DTO 与 `core.openapi.yaml` 严格一致。
  - `packages/core/worker.ts`：将 `ocr.extract` 迁出关键 `businessEvents` 主路径，放入受 `QUEUE_EXECUTION_POOLS.media_processing` 并发与重试策略约束的独立 `workOneOcrExtraction()` 池。
- **接口、双语词条与 `PAGE-M45` 专属控制台**：
  - `packages/core/http.ts`、`packages/core/i18n/messages.ts`、`app/admin-ocr.tsx`、`app/admin-integrations.tsx`、`package.json`、`tests/pkg6-wave34-ocr-governance.test.mts`。

---

## 3. 宿主机全量工程与测试门禁（最终修改后实测）

| 验证项 | 命令 | 结果 |
|---|---|---|
| TypeScript 全量检查 | `npm run check` | `0` 错误，通过 |
| i18n 双语词条与 SEO 对检查 | `npm run check:i18n` | `137` 固定键、`0` 不匹配、`16` 组 SEO 路由成对，通过 |
| 台账 DAG 与门禁校验 | `python3 docs/contracts/check.py` | `264` 任务 / `67` 门禁 / `51` 事务操作，通过 |
| 契约负向与正向回归 | `python3 tests/contract-check.test.py` | `16/16` ok |
| 全量串行集成测试 | `TEST_DATABASE_URL=... npm run test:integration` | **`249/249 PASS`**（`fail 0`, `skipped 0`, `duration_ms 115852.497292`，覆盖 Wave 34 `T34-1`–`T34-7` 与 Round 5 `O01`–`O20` / `P01`–`P20`） |
| 生产模式构建 | `rm -rf .next && QCW_DEMO=0 npx next build` | Next.js `16.4.5` 构建通过 |

---

## 4. 独立只读审计轨迹（Audit Trail）

1. **Round 1**：`1eab1c2e-f647-456f-958b-13b83759e8be` → `FAIL`（2 P1、2 P2、6 Nits：跨域 `integration_events` 泄露、`runOcrJobIsolated` Phase 2 异常处理与事务外流式读取、`PAGE-M45` 动态 RBAC 联动、Vision `redirect: "error"` 与 `verified` 门禁、6 项 Nit）→ 已逐项闭环整改并补充回归断言。
2. **Round 2 Re-Audit**：`918b4206-6c17-419b-9d7e-48603e71edb7` → **`VERDICT: PASS`**（**0 P0 / 0 P1 / 0 P2 / 0 regressions**）。
