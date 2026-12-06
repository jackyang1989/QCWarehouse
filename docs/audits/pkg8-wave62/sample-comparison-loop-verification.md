# PKG-8 Wave 62（`TASK-216B` · E525–E529 · Sample Comparison 独立经营闭环）交付与验收报告

- **任务编号**：`TASK-216B`（`PKG-8` · `E525–E529` · Sample Comparison 独立经营闭环）
- **基线提交**：`edc1d9d`（`TASK-224` 已合入 `main`）
- **数据库迁移**：零新增迁移（复用 `001`–`069` 已落库表结构；历史迁移 `001`–`069` 与 `docs/contracts/*` 零改动）
- **核心覆盖**：`§07`、`§21`、`§45`、`32-F`、`32-G`、`T47`、`T48`、`T05`、`Z15`

---

## 一、实现交付摘要

1. **同款多件比较组实收、成员身份与跨尺码提示（`packages/core/compare-golden-desk.ts`, `app/warehouse-compare-putaway.tsx`）**
   - `getComparisonDesk` 返回每位成员的供应商别名（`supplier_alias`）、商品名、SKU、颜色、尺码、照片计数，计算包含 `line_quantity` 与实收成员数上限的 `expected_member_count`，自动识别 `cross_size_detected` / `natural_size_variance`。
   - `saveComparisonAssessment` 强制 `same_category_verified`、同条件与物理可比性校验，跨尺码时强制显式勾选 `cross_size_natural_variance_noted` 并落 `comparable_with_size_note`（未注明返 `422 COMPARISON_SIZE_VARIANCE_UNNOTED`）。
   - `getComparisonDesk` 与 `recordSideBySideEvidence` 均显式过滤 `AND a.unlinked_at IS NULL`，防止合法 R07 报告前退回或解绑样品污染在检比较组。
   - `PAGE-H18`（`app/warehouse-compare-putaway.tsx`）展示成员供应商/品类/SKU/色码/图片数及跨尺码自然公差告警徽章。

2. **三改二异常减量与按真实定价版本重算（`packages/core/operations.ts`）**
   - `convertOrderToTwo` 允许 owning customer、`support`、`warehouse_admin`、`super_admin` 发起。
   - 优先从 `commercial_snapshot.allocation_plan`（`allocation_kind === "service_group"`）及 `commercial_snapshot.groups` 读取原组总额（再回退 `submission_snapshot.lines` / `price_cents`），按 `book_version_id ?? pricing_book_version_id` 读取 `pricing_book_versions.effective_snapshot` 中的 `compare_3_items_cents` 与 `compare_2_items_cents` 计算精准差额，彻底消除按比例分摊误差（如 `$50 -> $35` 三改二精确返 `-1500` cents，而非错算 `-1667`）。
   - 同步更新 `commerce_service_groups`（`purchased_base_inspection_qty = 2`、`expected_inbound_qty` 上限收敛为 `2`）与 `commerce_group_module_coverages`（移除已不存在的旧 `sampling_plans` 写入）。

3. **比较事实冻结、发布门禁与独立 15 日普通仓储计时（`packages/core/report-facts.ts`, `packages/core/report-qa-publish.ts`）**
   - `freezeReportFacts` 强制前置已落库可比性评估（`COMPARISON_ASSESSMENT_REQUIRED`）、禁止跨品类比较（`CROSS_CATEGORY_COMPARISON_FORBIDDEN`）、拒绝物理不可比（`COMPARISON_NOT_COMPARABLE`）、拒绝缺样/成员不完整（`COMPARISON_GROUP_INCOMPLETE`）及未注明跨尺码说明（`COMPARISON_SIZE_VARIANCE_UNNOTED`）；同时向 `facts.comparison` 冻结 `members`、`values_by_member`、`cross_size_detected` 与双语跨尺码说明。
   - 导出并接入 `assertSampleComparisonPublishable`，在 `reviewReportVariantQa(approve)`、`publishReportVariant` 与 `publishBusinessReportReleaseIsolated` 阶段一预检 / 阶段三原子提交均强制要求至少 1 条关联多成员的同框差异证据（`COMPARISON_EVIDENCE_REQUIRED`）。
   - `publishBusinessReportReleaseIsolated`（`freeStorageItems`）同时纳入经 `group_members` + `order_line_item_links (unlinked_at IS NULL)` 关联的所有比较组成员实物，正式发布即自动起算全部在库比较样的 15 自然日普通仓储免费期（仍严格排除确认样基准）。

4. **HTML/PDF 同源双语差异矩阵与译文呈现（`packages/core/report-renderer.ts`, `packages/core/i18n/messages.ts`）**
   - `CanonicalRenderDocument` 新增 `comparison_members`、`comparison_side_by_side` 与 `comparison_size_variance_note`，HTML 与 PDF 同源渲染并完整展示 `values_by_member` 逐件明细。
   - `buildCanonicalRenderDocument` 针对 `zh-CN` 与 `en-US` 均统一解析 `trMap.get("comparison_evidence:" + ev.id + ":diff_summary")`，保障英文比较报告的同框差异说明零中文残留。
   - `packages/core/i18n/messages.ts` 新增 4 个 Wave 62 双语错误码（全库 `400` 固定键，`en-US`/`zh-CN` 完整对齐）。

5. **自动化验证集（`tests/pkg8-wave62-sample-comparison-loop.test.mts`, `package.json`）**
   - 新增并注册 `T62-1`–`T62-5`：完整 3 样比较交付/扫码验真/全成员 15 日仓储/确认样候选交接（`32-F`）、批准后 4 样在线比较 vs 超限转人工报价（`32-G`）、购物车三改二精确 `-1500` 退款与错样 R07 独立合法退回（`T47`/`T48`）、跨品类/缺样/缺同框证据/M vs L 跨尺码公差说明与 HTML/PDF 英文译文无泄露、多租户与仓库边界隔离及 400 双语错误键。

---

## 二、两轮独立只读审查记录

- **Round-1 独立只读审查（`f04dc7bb-b869-4f2c-999f-920acf773f1a`）**：检出 `0 P0 / 2 P1 / 2 P2`：
  - `P1-1`：`convertOrderToTwo` 需按 `commercial_snapshot.allocation_plan`/`groups` 优先取组总额，并以 `book_version_id ?? pricing_book_version_id` 读取 `pricing_book_versions.effective_snapshot` 避免 `$50->$35` 错算成 `-1667`。
  - `P1-2`：`buildCanonicalRenderDocument` 英文报告 `comparison_side_by_side` 未优先消费 `trMap.get("comparison_evidence:" + ev.id + ":diff_summary")`。
  - `P2-1`：`renderReportHtml` `comparison_spreads` 缺少 `values_by_member` 逐件明细展示。
  - `P2-2`：`getComparisonDesk` 与 `recordSideBySideEvidence` 成员查询缺少 `AND a.unlinked_at IS NULL`。
  - **整改验证**：四项全部在根因层修复并在 `T62-1`–`T62-5` 增加严格回归断言，跨波次测试（Wave 46/53/54/55/62 + `workflow.test.mts`）一次全过。
- **Round-2 独立只读复审（`ccfa8215-788f-43ff-a190-a7b4ebab56e7`）**：逐项核验上述四项整改及全量不变量与冻结契约零篡改后，正式签发：**`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**。

---

## 三、全量 5 阶段统一门禁实测证据

| 门禁阶段 | 执行命令 | 实测结果 |
|---|---|---|
| `python-contracts` | `bash scripts/gate.sh python-contracts` | **PASS**：264 任务 / E1–E654 / 121 页面 / 147 用例 / 82 AT / 67 门禁 / 51 操作，16 项负向回归 16/16 OK |
| `node-checks` | `bash scripts/gate.sh node-checks` | **PASS**：`tsc --noEmit` 0 错；`check-i18n` **400 固定键**全过（0 占位符错配，16 SEO 路由配对） |
| `database` | `GATE_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_gate_w62" bash scripts/gate.sh database` | **PASS**：空库完整应用 `001`–`069` + `docs/contracts/verify.sql` + 全量 `55000` 触发器验证通过（随后已清理临时库） |
| `build` | `bash scripts/gate.sh build` | **PASS**：`QCW_DEMO=0 npx next build` Next.js 16.4.5 编译与 10/10 静态页生成成功 |
| `integration` | `GATE_TEST_ADMIN_URL="postgres://jianouyang@127.0.0.1:5432/postgres" bash scripts/gate.sh integration` | **PASS**：**403/403 PASS**（0 fail, 0 skipped, 224741ms，含 `T62-1`–`T62-5` `5/5`） |
