# PKG-10 Wave 70 (`TASK-233` · `E595–E600`) 验证归档报告

## 1. 任务范围与基线
- **任务编号**：`TASK-233 / PKG-10`（`E595–E600` · `01–116` §§107/110 · `F02`/`F06`/`F08`/`AI21`/`CAP27`/`T54`/`T98`/`T143`）
- **基线提交**：`f18ad0cf29ca7bb8f09c2ec5334045ca8bb37e93`（`main`）
- **核心目标**：
  1. 建立单一权威的客户关户义务评估引擎（`evaluateCustomerClosureObligations`），统一驱动 `/me/privacy/obligations`、`/me/privacy/export`、`/me/privacy/requests`、`/me/account/restrict` 与 `/me/account/close`。
  2. 实现 10 态正式隐私请求工作流（`privacy_requests` + `privacy_request_tasks`）、独立评审/批准 SoD + MFA、`failed_retryable` 重试恢复、部分留存例外（合法保留报告引用证据/冻结基准/法定留存凭证），以及受控去标识化。
  3. 提供客户侧脱敏个人数据实时导出（隔离内部员工备注/草稿/系统 `state_change` 与秘密字段）及 Worker 异步私有归档包（`privacy_export_bundles` + 限次/过期持久化/可撤销 + `SAVEPOINT` 故障安全落库）。
  4. 提供永久收件码防重用、MFA 控制轮换保留在途归属查找、AI 缓存与待发队列清理、WhatsApp 授权撤回与队列抑制、业务限制前置（`customer_b2b_profiles.service_restriction_status` 冻结新下单/新购物车而保持欠费结算与售后可用）及 10 类全失效域不可变 `recovery_revocation_tombstones` 回放防复活。

## 2. Pre-075 隔离备份恢复演练证据
- `git_sha`: `f18ad0cf29ca7bb8f09c2ec5334045ca8bb37e93`
- `all_assertions_passed`: `true`
- `migrations_verified`: `74` (`001`–`074`)
- `immutable_triggers_verified`: `5`
- `dump_bytes`: `2126711`
- `dump_sha256`: `2bb0192465226969b243a6ebae036db34c30e64c9ac247b4b024d54a886267d8`
- `manifest_sha256`: `8e360a2e582a0c641b72529cee84230398c4131a61fd1b8233ab0f16e216ed13`
- `corrupt_backup_rejected`: `true`
- `rpo_seconds`: `0`
- `rto_ms`: `3196`

## 3. 数据库增量迁移与触发器保护（`075`）
- 新增 `packages/db/migrations/075_privacy_requests_closure_obligations_and_tombstones.sql`：
  - `privacy_retention_policies`（预置 9 类分项保留政策）
  - `privacy_requests`（10 态状态机 + DB 级 `CHECK (approved_by IS NULL OR approved_by <> reviewed_by)` SoD 约束 + `55000` 保护触发器）
  - `privacy_request_tasks`（8 类执行分项 + `55000` 保护触发器）
  - `privacy_export_bundles`（`55000` 防删除与基础属性不可变触发器）
  - `customer_receiving_code_history` 历史活跃收件码回填
  - `recovery_revocation_tombstones` 扩展 10 类墓碑类型约束并保持 `55000` 只追加不可删除/篡改
- 严格未改动 `packages/db/migrations/001_*`..`074_*`、`docs/contracts/*`、`packages/core/portal-routes.ts`、`packages/core/authz-contract.ts`、`01–116` 冻结需求与 `## L04`（保持 `PRODUCTION_NOT_READY`）。

## 4. 实现清单
- `packages/core/privacy-closure.ts`：统一关户义务核验（含完结出库包/件判定与仓储豁免净额对冲）、10 态隐私请求队列、独立核查/批准/分项清理与 `SAVEPOINT` 异常恢复、脱敏实时导出与私有归档异步生成/过期持久化/撤销。
- `packages/core/auth.ts` + `packages/core/common.ts` + `packages/core/orders.ts`：关户与新注册领码隔离复用、`saveOrder`/`submitOrder` 组织商务限制门禁（`assertOrgCommerceActive`）。
- `packages/core/ai-translation-service.ts` + `packages/core/operations.ts` + `packages/core/media-center.ts` + `packages/core/worker.ts` + `packages/core/support-center.ts`：租户级 AI 缓存/队列清理、10 类墓碑回放、Worker 隐私导出池消费、冻结期客服建单/重开保留。
- `packages/core/http.ts` + `packages/core/i18n/messages.ts` + `app/customer.tsx` + `app/admin-customers.tsx`：隐私路由与权控、`462` 固定双语键（新增隐私与关户错误码）、客户端“冻结新下单 + 导出/队列/关户”视图与管理端显式勾选身份核验/部分留存复核三栏操作台。
- `tests/pkg10-wave70-privacy-export-closure.test.mts`（`T70-1`–`T70-5`）+ `tests/workflow.test.mts`（关联关户 refund 守卫断言增强）。

## 5. 独立只读审查记录
- 审查 Agent：`45a2e2c7-27e8-4d0e-ac7f-e9c55ac6ef4b`
- **Round-1**：`VERDICT: FAIL | 0 P0 / 4 P1 / 6 P2`（指出完结出库/豁免仓储虚阻断、部分留存误删媒资与 OCR、`restrict` 误置 `users.status` 阻断结算、归档 `SAVEPOINT`/过期状态落库、更正请求禁删地址簿、已批禁止重审与管理端硬编码勾选、`publicTicketEvents` 仅限 `'message'`、墓碑原因截断）。
- **Round-2**（全部根因修复并补齐 `T70-1`–`T70-3` 专项回归断言后）：**`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**。

## 6. 五阶段全量门禁实测结果
- `scripts/gate.sh python-contracts`：**PASS**（`264 tasks (174 historical + 90 active), E1–E654, 121 pages, 147 implementation cases, 82 AT groups, 67 production gates, 51 transaction operations`, `Ran 16 tests in 5.134s OK`）
- `scripts/gate.sh node-checks`：**PASS**（`tsc --noEmit` 0 errors；`check-i18n.mjs` `462 fixed keys`, `16 SEO routes paired`）
- `scripts/gate.sh database`：**PASS**（`qcw_gate_w70` 空库 `001`–`075` 全量应用 + `docs/contracts/verify.sql` + 核心不可变触发器校验通过）
- `scripts/gate.sh build`：**PASS**（`QCW_DEMO=0 npx next build` Next.js 16.4.5 编译与类型校验零错误）
- `scripts/gate.sh integration`：**PASS**（**443 / 443 PASS**, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 264399.43ms`，含 `tests/pkg10-wave70-privacy-export-closure.test.mts` 5/5、`pkg2-wave16` 6/6、`pkg9-wave63` 5/5 与 `workflow.test.mts` 77/77）
