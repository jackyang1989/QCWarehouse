# PKG-2 Wave 50（`TASK-189` · §115.1–§115.5, §116.2 CAP01/05/07–10）无线摄影三通道实施归档证明

- **任务编号**：`TASK-189 / PKG-2 · E362–E369`（前置依赖：`TASK-183, TASK-187, TASK-189A, TASK-177`）
- **基线提交（Pre-058 Rollback Baseline）**：`374796c76bfce755df28e68d5fd87954a78f9e02`
- **台账当前状态**：`待联调`（三通道无线配对、控制状态机、WebRTC 信令与短效 TURN 凭证、OPFS/IndexedDB 原件持久化及受控清理、设备紧急撤销串联、轻量原生包签名激活回滚，以及宿主机全量门禁与双轮独立审计全部完成；实仓物理双手机 Wi-Fi 现场试点及 Apple/Android 真实企业证书签名分发留待现场硬件验证补录）
- **依据 `AGENTS.md` §5.3 / §6**：下游 `TASK-213`（PC 内嵌多手机摄影控制台）与 `TASK-214`（移动作业端框架）可基于本包已验收的通道契约与隔离测试夹具推进实施，整组真机与实际生产门禁在实机演练前维持未关闭状态。

---

## 1. Pre-058 隔离备份与恢复演练

在 `qcw_test` 上执行 Pre-058 隔离备份与恢复验证（`DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_test" npm run ops:backup-verify`，退出码 `0`）：

| 指标 | 实测值 |
|---|---|
| `git_sha` | `374796c76bfce755df28e68d5fd87954a78f9e02` |
| `migrations_verified` | `57` |
| `immutable_triggers_verified` | `5` |
| `dump_bytes` | `3437758` |
| `dump_sha256` | `64eb0027fa8d4ccb2483b4d1f9f3b8652a424560c00b99bef5fa636ffac95060` |
| `manifest_sha256` | `721b6475e9a6f2a5dd9677ca1b77f5d43e927339d1843943f517a7ffde433ed8` |
| `corrupt_backup_rejected` | `true` |
| `invalid_constraints` | `0` |
| `rpo_seconds` / `rto_ms` | `1` / `2550` |
| `all_assertions_passed` | `true` |

---

## 2. 增量迁移 `058` 与空库核验

- **增量脚本**：[058_wireless_capture_three_channels.sql](file:///Users/jianouyang/Project/qcwarehouse/packages/db/migrations/058_wireless_capture_three_channels.sql)（`001`–`057` 零改动）：
  - `capture_pairing_challenges`、`capture_device_pairings`（`one_active_pairing_per_device` 局部唯一索引）
  - `capture_control_sessions`（`one_active_control_session_per_device`，控制/预览/相机权限/上传健康四态分离）
  - `capture_command_events`（只追加不可变触发器 `guard_capture_command_events_immutable`，`SQLSTATE '55000'` 拦截改删）
  - `capture_webrtc_signals`（5 分钟短效信令邮箱与 `seq` 游标）与 `capture_turn_relay_configs`（`shared_secret_enc bytea` AES-256-GCM 密文存储）
  - `capture_local_upload_queue_items`（OPFS/IndexedDB/原生沙盒载体约束、`chk_capture_queue_cleanup_requires_verified` 未核验禁删约束）
  - `capture_native_releases`（`one_active_native_capture_release_per_platform`、`chk_capture_native_privacy_scope`、`chk_capture_native_active_signed`）
- **空库与测试库验证**：临时空库 `qcw_t189_empty` 顺序执行 `001`–`058` + `docs/contracts/verify.sql` 全绿，并在 `qcw_test` 部署验证通过（`MIGRATION_058_VERIFIED`）。

---

## 3. 核心交付物清单

- **三通道引擎与设备撤销联动**：
  - [wireless-capture.ts](file:///Users/jianouyang/Project/qcwarehouse/packages/core/wireless-capture.ts)：单次哈希配对挑战（独立事务提交失败锁定 `429 PAIRING_CHALLENGE_LOCKED` 抗回滚抹除）、双机位持久重连、有效租约强归属校验（`409 DEVICE_LEASE_CONFLICT`）、全路径 `assertWarehouseAccess` / `resolveScopedWarehouses` 仓库隔离、单调命令事件状态机（拒绝逆序回归及静默取消已拍命令 `409 COMMAND_ALREADY_CAPTURED`）、WebRTC 短效 RFC 5766 HMAC-SHA1 TURN 凭证（TTL ≤ 300s，未配 TURN 诚实输出 `TURN_RELAY_NOT_CONFIGURED_LAN_ONLY`）与 SSE 快照流、低存储持久化告警、分片恢复与服务端核验后才放行清理门禁，以及轻量原生签名激活/双人 SoD 回滚。
  - [workstations-devices.ts](file:///Users/jianouyang/Project/qcwarehouse/packages/core/workstations-devices.ts)：`revokeDevice` 原子撤销活跃配对与控制会话、清空信号并取消未执行命令，同时保留已落盘待恢复上传队列及原作者归属。
- **RBAC / HTTP / 双语资源 / 前端存储与工作台**：
  - [authz-contract.ts](file:///Users/jianouyang/Project/qcwarehouse/packages/core/authz-contract.ts)（`capture_channel.*`）、[http.ts](file:///Users/jianouyang/Project/qcwarehouse/packages/core/http.ts)（22 个 `/staff/capture/*` 与 `/staff/admin/capture/*` 端点 + SSE）、[messages.ts](file:///Users/jianouyang/Project/qcwarehouse/packages/core/i18n/messages.ts)（新增 10 个 Wave 50 双语错误码，合计 `315 fixed keys`）。
  - [capture-local-store.ts](file:///Users/jianouyang/Project/qcwarehouse/app/capture-local-store.ts)（纯 OPFS / IndexedDB 原件存储与配额探测，零 `localStorage`）、[admin-capture-channels.tsx](file:///Users/jianouyang/Project/qcwarehouse/app/admin-capture-channels.tsx)、[operations-desk.tsx](file:///Users/jianouyang/Project/qcwarehouse/app/operations-desk.tsx)、[admin-media.tsx](file:///Users/jianouyang/Project/qcwarehouse/app/admin-media.tsx)（保持 `adminTabs` 零改动）。
- **专项测试**：[pkg2-wave50-wireless-capture-channels.test.mts](file:///Users/jianouyang/Project/qcwarehouse/tests/pkg2-wave50-wireless-capture-channels.test.mts)（`T50-1`–`T50-7`，7/7 PASS）。

---

## 4. 全量宿主机门禁与双轮独立审计结果

- **末次代码/测试编辑后宿主机全量门禁**：
  - `npm run check`（`tsc --noEmit`）：0 错误
  - `npm run check:i18n`：`315 fixed keys`（`en-US`/`zh-CN` 完整、0 占位符不匹配、16 SEO 路由成对）
  - `python3 docs/contracts/check.py`：通过（264 任务 / 67 门禁）
  - `python3 tests/contract-check.test.py`：`16/16 OK`
  - `QCW_DEMO=0 npx next build`：Next.js 16.4.5 生产构建通过
  - `TEST_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_test" npm run test:integration`：**339/339 PASS**（`fail 0`、`skipped 0`、`duration_ms 164955.567375`）
- **两轮独立只读代码复审**：
  - Round 1（`ee4d8711-0593-4e38-9d67-78994542c50a`）：`VERDICT: FAIL | 2 P0 / 4 P1 / 2 P2`（独立事务配对锁定与低存储状态保留、通道/解绑/队列租约属主保护、全接口 `warehouse_scope` 与全局 TURN 隔离、重连刷新 `control_lease_id`、单调命令状态与 `cancelled` 持久化、队列冲突与逆向清理拦截、原生发布前检与 UI 工位级联）。全部在根因层修复并加入 `T50-7` 回归测试。
  - Round 2（`b92e03fb-335e-4216-91bc-5608ab34c124`）：**`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**。
