# TASK-215（PKG-7 Wave 52 · E494–E496）原件非破坏性照片编辑、版本化派生图与 D01 缺陷闭环验证报告

## 1. 任务范围与核心不变量（§67.1–§67.5, IMG-01, IMG-02, CAP12）
- **覆盖需求**：`E494–E496`（原件 SHA-256 永久只读不覆盖、独立每图版本化标注/裁剪/旋转/缩放/箭头/PII隐私遮挡与 Sharp 确定性合成、`transformOriginalNormToRendered` / `transformRenderedNormToOriginal` 可逆原图坐标映射、客观 `D01`/`D02` 缺陷实体、多图多缺陷关联与三证一缺陷唯一计数、缺标准默认 `'ungraded'`、美颜/去污/调色滤镜拦截、瞬时渲染失败 `SAVEPOINT` 安全持久化及重试恢复、独立 QA SoD 退回与冻结不可变触发器、工作台嵌入式大视口编辑器）。
- **状态裁决（`L03`）**：标为 **`待验收`**（全栈后端/前端/数据库触发器/Sharp 合成/S3 真实读写/独立只读终审与全量宿主机门禁全部本地完整闭环通过；正式生产启用遵循 `L04` / `TASK-243`）。
- **红线核验**：
  - `packages/db/migrations/001`–`059`、`docs/contracts/*`、`.env*`、`packages/core/portal-routes.ts` 及 `L04` 全部 67 项正式门禁零改动。
  - 严禁美颜/去污/AI 涂抹/改变商品颜色或白平衡，未设客户分级标准时默认 `'ungraded'`。

## 2. 数据库备份演练与 `060` 增量迁移证明
- **Pre-060 隔离备份/恢复演练（`qcw_test`）**：
  - 基线提交：`5a4b86b020ddd47d77f9518483f01f31aa0b3ebc`
  - 验证指标：`migrations_verified=59`、`immutable_triggers_verified=5`、`dump_bytes=3512749`、`dump_sha256="3512a541f542b173ddcfa8f4f06f0962b5f8591ee77777a43649c3eab8dcbfb4"`、`manifest_sha256="380df998df2dc943ee19f17b9c2ee6a42c0dbdd8aff9d933732b56408fbf9de1"`、`corrupt_backup_rejected=true`、`invalid_constraints=0`、`rpo_seconds=0`、`rto_ms=3122`、`all_assertions_passed=true`。
- **增量迁移 `060_non_destructive_photo_editor_and_defects.sql` 空库重放**：
  - 在临时空库 `qcw_t215_empty` 顺序执行 `001`–`060` + `docs/contracts/verify.sql` 后删除临时库，并应用于 `qcw_test`，输出 `MIGRATION_060_VERIFIED`；实证 `trg_photo_edit_versions_frozen_guard` 对已冻结编辑版触发 `SQLSTATE '55000'` 拒改删保护。

## 3. 全量宿主机门禁实测证据（最终代码冻结后）
- 靶向测试 `tests/pkg7-wave52-photo-editor-defects.test.mts` (`T52-1`–`T52-6`)：**`6/6 PASS`**（`0 fail / 0 skipped`）。
- TypeScript 类型检查 (`npm run check`): **0 errors**。
- 双语文案检查 (`npm run check:i18n`): **327 fixed keys OK**（含 7 个 Wave 52 错误码）。
- 契约与台账检查 (`python3 docs/contracts/check.py && python3 tests/contract-check.test.py`): **`264 tasks (174 historical + 90 active), E1–E654, 121 pages, 147 implementation cases, 82 AT groups, 67 production gates, 51 transaction operations` + `16/16 OK`**。
- 生产构建 (`QCW_DEMO=0 npx next build`): **Compiled & static pages generated OK**。
- 全量集成测试 (`npm run test:integration`): **`351/351 PASS`**（`0 fail / 0 skipped / 0 cancelled`）。

## 4. 三轮独立只读审计记录
1. **Round-1 (`aa393a9f-bf94-49a0-bc77-f1333e7f1b68`)**：`VERDICT: FAIL | 0 P0 / 2 P1 / 3 P2`。指出旋转画布指针与 post-rotation 裁剪叠加坐标偏差、切图与 `stale_ignored` 离线草稿清理/同步漏洞、工具图形完整性、缺陷局部更新保留部位名称、及 `comparison_group`/无绑定照片的 `savePhotoEditDraft` 隔离校验；已全部在根因层修复（抽离 `packages/core/photo-transform-pure.ts` 与共享域守卫，并补齐 `T52-3` 回归用例）。
2. **Round-2 (`a73e3700-3e74-4fb7-a5c7-646a589dadb4`)**：`VERDICT: FAIL | 0 P0 / 1 P1 / 1 P2`。指出未加 `key` 切换照片时的 `localStorage` 跨图写入竞争及 `select` 拖动边界未减去 `w/h` 问题；已补齐 `<EvidencePhotoEditorModal key={editingEvidenceId} />`、校验 `hydratedRef.current === evidenceId` 与 `parsed.evidenceId` 并收紧 `1 - w`/`1 - h` 拖动边界。
3. **Round-3 终审 (`bca07de9-e7fc-4f72-9d7a-245698d23ded`)**：**`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**。
