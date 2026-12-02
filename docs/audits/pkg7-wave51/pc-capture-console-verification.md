# TASK-213（PKG-7 Wave 51 · E475–E482）PC 内嵌多手机摄影控制台验证归档报告

## 1. 任务范围与诚实边界声明（§114.1–§114.3, §116.2 CAP02–CAP12）
- **覆盖需求**：`E475–E482`（PC 质检工作台内嵌多手机摄影控制台：收起/停靠调宽 320–720px/放大取景、机位推荐与离线降级、鼠标 0/3/5/10/15 秒快门与待拍取消、有限连拍 `2..10` 张与断链/接管自愈、视频录播与跨机位提醒/停止、能力受限真实拒绝、手机授权系统相册选择器导入、冻结上下文与晚到防串件、`workbench_autosave` 与 `READY` 证据链路绑定）。
- **状态裁决（`AGENTS.md §5.3` / `L03`）**：标为 **`待联调`**（本地全栈契约、数据库约束、HTTP API、权限隔离、嵌入式前端控制台与自动化集成测试全部完成并签发通过；真实 iPhone + Android + PC 实仓多机位 CAP02–CAP12 视觉与现场网络压测需真实物理设备到位后补验。按 `AGENTS.md §5.3`，下游 `TASK-214` 与 `TASK-215` 可使用隔离夹具继续软件实施）。
- **红线核验**：
  - 零脚踏板硬件/配置/UI，零远程桌面/手机整机投屏，零无授权全相册浏览。
  - `packages/db/migrations/001`–`058`、`docs/contracts/*`、`.env*`、`packages/core/portal-routes.ts` 及 `L04` 全部 67 项正式门禁零改动。

## 2. 数据库备份演练与 `059` 增量迁移证明
- **Pre-059 隔离备份/恢复演练（`qcw_test`）**：
  - 基线提交：`2c4e66714c05e4b99de02e596544bcea4fc65cd6`
  - 验证指标：`migrations_verified=58`、`immutable_triggers_verified=5`、`dump_bytes=3491056`、`dump_sha256="1ef49678fc7df8f958a5267616151ce8cecc4597c5f2e43afec20a66e0170a48"`、`manifest_sha256="21a307af421fe87dee367614886c8f0562036a09986417ddd02112e40d12a610"`、`corrupt_backup_rejected=true`、`invalid_constraints=0`、`rpo_seconds=1`、`rto_ms=8677`、`all_assertions_passed=true`。
- **增量迁移 `059_pc_capture_console_and_presets.sql` 空库重放**：
  - 在临时空库完整顺序执行 `001`–`059` + `docs/contracts/verify.sql` 后删除临时库，并幂等应用于 `qcw_test`，输出 `MIGRATION_059_R2_VERIFIED`。

## 3. 全量宿主机门禁实测证据（最终代码冻结后）
- 靶向测试 `tests/pkg7-wave51-pc-capture-console.test.mts` (`T51-1`–`T51-6`)：**`6/6 PASS`**（`0 fail / 0 skipped`）。
- TypeScript 类型检查 (`npm run check`): **0 errors**。
- 双语文案检查 (`npm run check:i18n`): **320 fixed keys OK**（含 5 个 Wave 51 错误码）。
- 契约与台账检查 (`python3 docs/contracts/check.py && python3 tests/contract-check.test.py`): **`264 tasks (174 historical + 90 active), E1–E654, 121 pages, 147 implementation cases, 82 AT groups, 67 production gates, 51 transaction operations` + `16/16 OK`**。
- 生产构建 (`QCW_DEMO=0 npx next build`): **Compiled & static pages generated OK**。
- 全量集成测试 (`npm run test:integration`): **`345/345 PASS`**（`0 fail / 0 skipped / 0 cancelled`）。

## 4. 三轮独立只读审计记录
1. **Round-1 (`b324ab6d-37e2-404b-91c0-bd7b449be292`)**：`VERDICT: FAIL | 1 P0 / 3 P1 / 3 P2`。指出的跨仓/跨件上下文绑定漏洞、`stopPcConsoleBurst` 停顿锁死、`taskDetail.workstation_id`/`active_recordings.session_id`/工作台 `/staff/evidence/:id/links` 绑定、CAP03/CAP05/CAP11 控制与预置持久化、相册状态机与本地队列核验等 7 项已全部在根因层修复。
2. **Round-2 (`cd977eda-7542-48e8-bedf-42fd13eb9beb`)**：`VERDICT: FAIL | 0 P0 / 1 P1 / 1 P2`。指出 `pollCaptureSessionEvents` 共享 `after_seq`/`max_seq` 游标与省略 `workstation_id` 时 `getPcCaptureConsoleContext` 未按 `effectiveWarehouseId`/`taskOrderWarehouses` 过滤 `sessions` 的问题；已拆分 `after_control_seq`/`max_control_seq` 并补齐任务级仓库过滤及回归测试。
3. **Round-3 终审 (`067285e6-4f97-42e5-a544-6cd9901c856d`)**：**`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**。
