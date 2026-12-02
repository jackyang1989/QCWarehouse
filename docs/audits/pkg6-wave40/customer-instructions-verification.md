# PKG-6 Wave 40（TASK-209 · E451–E453 · 客户指令提交、双向翻译、歧义澄清、范围评估与授权）验证报告

- **任务编号**：`TASK-209` / `PKG-6 Wave 40`（`E451–E453`；严格保持 `approved` 与 `applied` 状态分离，实际任务版本绑定应用交由 `TASK-209B`）
- **基线提交**：`86f582391865eb42a50b831fe7f283c99622500e`（`origin/main`，PKG-6 Wave 39 `TASK-202B`）
- **审计结论**：**`VERDICT: PASS`**（两轮独立只读复审终审由 `1c4b7d13-dade-4165-aed2-53ac42523b32` 签发，**0 P0 / 0 P1 / 0 P2**）

---

## 1. 红线与增量迁移演练验证

1. **Pre-048 隔离备份恢复演练（`qcw_test`）**：
   - `git_sha`: `86f582391865eb42a50b831fe7f283c99622500e`
   - `migrations_verified`: `47`（历史迁移 `001`–`047` 零改动）
   - `immutable_triggers_verified`: `5`
   - `dump_bytes`: `3129757`
   - `dump_sha256`: `fed0a18cef1778a48d91e80048d31019cdbb9928ebc0a4ca8595cdf7772d7ac6`
   - `corrupt_backup_rejected`: `true`
   - `invalid_constraints`: `0`
   - `rpo_seconds`: `0`
   - `rto_ms`: `2832`
   - `all_assertions_passed`: `true`
2. **空库回归（`qcw_t209_empty`，验证后清理）**：
   - 严格顺序执行 `001`–`048`（仅追加 [048_customer_instructions_and_authorization.sql](../../../packages/db/migrations/048_customer_instructions_and_authorization.sql)）+ `docs/contracts/verify.sql`，实测验证 `trg_order_instructions_guard_applied`（禁止未绑定 `TASK-209B` 任务快照写入 `'applied'`/`applied_at`）、`trg_order_instruction_versions_immutable` 与 `trg_order_instruction_translations_immutable`（`SQLSTATE '55000'`，`EMPTY_DB_048_PASS`）。
3. **契约与权限基线守恒**：
   - `packages/db/migrations/001`–`047`、`docs/contracts/*`（含 `core.openapi.yaml` 严格 DTO）与 `.env*` 零修改。
   - `docs/开发排期与任务台账.md` L04 全部 67 项正式门禁保持 `PRODUCTION_NOT_READY` 零改动。
   - `staffTabs("admin", ["support"])` 与 `tests/workflow.test.mts` 遗留 `order_instruction: { decision }` DTO 完全兼容，且 `awaiting_payment` 订单零费用指令提交保持与 `pkg3-wave21` 兼容。

---

## 2. 核心工程交付

- **数据库**：[048_customer_instructions_and_authorization.sql](../../../packages/db/migrations/048_customer_instructions_and_authorization.sql) —— `order_inspection_instructions`、`order_instruction_versions`、`order_instruction_translations`、`charge_items.instruction_id` 与不可变/`applied` 防护触发器。
- **后端领域与路由**：
  - [order-instructions.ts](../../../packages/core/order-instructions.ts)：客户指令提交（规格版本对比、就绪附件与行/样件归属校验）、双向 AI/人工翻译与事实一致性校验（`verifySemanticFactIntegrity` + `syncCompletedInstructionTranslationJob`）、高风险/中文回译确认门禁、`zh-CN`/`en-US` 歧义澄清、按实检/已发布阶段执行范围评估与报价、原商户增量扣款、减配/拒绝退款单、替代重报重置译文确认与撤回；未付款订单仅阻断非零调价（`409 ORDER_NOT_PAID`），全程最高推进至 `approved`（`applied: false`）。
  - [ai-translation-service.ts](../../../packages/core/ai-translation-service.ts)、[tickets.ts](../../../packages/core/tickets.ts)、[payments.ts](../../../packages/core/payments.ts)、[orders.ts](../../../packages/core/orders.ts)、[commerce-checkout.ts](../../../packages/core/commerce-checkout.ts)、[operations.ts](../../../packages/core/operations.ts)、[reads.ts](../../../packages/core/reads.ts)、[authz-contract.ts](../../../packages/core/authz-contract.ts)、[portal-routes.ts](../../../packages/core/portal-routes.ts)、[http.ts](../../../packages/core/http.ts)、[messages.ts](../../../packages/core/i18n/messages.ts)：AI 任务完成回写联动、工单统一锁序与高风险前置校验、基线结账与指令附加费隔离、竞争支付尝试作废与迟付退款工单、`cancelOrder` 指令与工单级联关闭、`bills()`/`op=billing` `instruction_id` 透出、`orders.instructions_manage` / `orders.instructions_fee_waive` 权限及 11 项双语错误码。
- **前端界面与测试**：
  - [customer-instructions.tsx](../../../app/customer-instructions.tsx)、[admin-instructions.tsx](../../../app/admin-instructions.tsx)、[customer.tsx](../../../app/customer.tsx)、[ticket-desk.tsx](../../../app/ticket-desk.tsx)、[portal.tsx](../../../app/portal.tsx)、[public-seo.ts](../../../app/public-seo.ts)：客户委托指令/澄清/双语风险确认与授权界面，后台指令工作台（含双向译文切换确认与选中重置）与 `/admin/instructions` 入口挂载。
  - [pkg6-wave40-customer-instructions.test.mts](../../../tests/pkg6-wave40-customer-instructions.test.mts)：`T40-1`–`T40-4` 覆盖跨租户与未就绪附件拒绝、规格版本差异、`syncCompletedInstructionTranslationJob` 幂等与事实校偏、`approved` vs `applied` 触发器、原商户 Stripe 增量扣款与迟付退款工单、`ORDER_NOT_PAID` 与 `cancelOrder` 级联、中文回译确认门禁、`supersede` 译文重置、行级在检与已发布分支、遗留工单守卫、RBAC 与全部 11 项双语错误码。

---

## 3. 独立只读审查闭环记录

1. **Round 1**（`07e434b3-266f-49d0-9a3c-15eefe446ff2`）：`VERDICT: FAIL`（0 P0 / 4 P1 / 2 P2）
   - `P1-1`：`writeStaffTicket`（`decide_order_instruction`）先锁定 `org:`/`order_instruction:` 再锁工单，并拦截非可处置状态与高风险/关联规格版本的指令。
   - `P1-2`：打通 `ai-translation-service.ts` 到 `syncCompletedInstructionTranslationJob` 的完成回调、强制 `assessment_note_zh` 语义事实校验、强化 `zh-CN` 客户高风险授权前出站译文确认门禁，并补齐管理端与客户端双向译文展示。
   - `P1-3`：`supersedeOrderInstruction` 修改正文后重算语言、触发新译并重置既有确认状态。
   - `P1-4`：主单结账、重报与过期释放统一按 `c.instruction_id IS NULL AND c.scope_revision_id IS NULL` 隔离，并在主单未支付时拦截非零调价（`409 ORDER_NOT_PAID`）。
   - `P2-1`：`cancelOrder` 级联取消未闭环指令、写入 `cancelled_with_order` 版本并关闭关联工单。
   - `P2-2`：校验附件 `status = 'ready'`、核对 `expected_item_id` 所属行、指令结算作废竞争 `requires_payment`、透出账单 `instruction_id` 与管理端切换重置表单。
2. **Round 2**（`1c4b7d13-dade-4165-aed2-53ac42523b32`）：逐项核对全量 diff、全部 Round-1 整改、新增稳健性加固及回归断言，签发 **`VERDICT: PASS`**（0 P0 / 0 P1 / 0 P2）。

---

## 4. 最终宿主机全量门禁结果（末次编辑后执行）

- `npm run check` (`tsc --noEmit`): **0 errors**
- `npm run check:i18n`: **217 fixed keys** (`en-US/zh-CN` complete, 0 placeholder mismatches, 16 SEO routes paired)
- `python3 docs/contracts/check.py`: **PASS** (`264 tasks (174 historical + 90 active), E1–E654, 121 pages, 147 implementation cases, 82 AT groups, 67 production gates, 51 transaction operations`)
- `python3 tests/contract-check.test.py`: **16/16 OK**
- `npm run test:integration`: **285/285 PASS** (`fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 148239.788083`)
- `QCW_DEMO=0 npx next build`: **PASS** (`Next.js 16.4.5 (Turbopack)`)
