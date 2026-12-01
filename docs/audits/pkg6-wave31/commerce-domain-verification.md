# PKG-6 Wave 31（TASK-204 · 交易域与客户档案）验证与审计报告

- **分包与任务**：`PKG-6 Wave 31` · `TASK-204`（`E400–E404`，PKG-6 交易与客户档案底座）
- **对应指令**：`docs/QC_Warehouse_生产级统一重构执行指令_最终完整01-116_AI服务与专业翻译全业务闭环版.md`（冻结 `SHA-256: 5733d75114f34867d16e77ffa37aff5669837fa108f82af76e5ce265462d02b3`，重点覆盖 `§00`、`§46`、`§57`、`§91.2`、`§109`、`§110`）
- **基线提交**：`fc1a0d4fe6e441a0138b8d72531520f6ece0bbcc`（`fc1a0d4`，PKG-5 Wave 30 `TASK-202`）
- **实施范围**：
  1. **四域严格分离**：标准商品目录（`catalog_product_types`）、客户历史商品（`customer_product_history` + `customer_product_history_links`）、仓库实物（`warehouse_items`）与检测知识库（`knowledge_*`）四类数据独立；客户无需建商品档案/SKU/供应商/采购单即可创建轻量购物车并下单；历史商品仅按需自动沉淀或显式确认/拆分，严禁仅凭品类/颜色/尺码静默合并。
  2. **轻量交易域与选样/覆盖/报价/语言/应收关联**：落地 `commerce_carts`、`commerce_service_groups`、`commerce_group_module_coverages` 与 `commerce_quote_receivable_links`，独立区分预计送仓数、基础检测购买数、整批未检申报、逐模块覆盖数（支持 `allow_overlap` / `dedicated_sample`）、选样策略（`full` / `per_sku` / `percentage` / `designated_samples` / `random_seeded`）、报告交付语言集合（与界面语言解耦）及经营主体/商户实例/冻结快照关联。
  3. **选填 B2B 客户档案与收件码生命周期保护（`§110`）**：落地 `customer_b2b_profiles`（完全选填、不阻塞注册下单；额外账单/业务联系邮箱强制标记 `is_auth_principal: false` 不可作为访问凭证）、`customer_receiving_code_history`（收件码全局唯一、轮换需主管权限 + MFA、旧码转 `retired_in_transit` 保留在途归属且永久不可分配给其他客户，收件码仅作物理解析标识不授予数据访问权）及 `customer_profile_audit_snapshots`（只追加不可篡改审计快照）。

---

## 1. 数据库迁移与隔离备份恢复演练

### 1.1 Pre-038 隔离备份恢复演练（基线 `001`–`037`）
在新增 `038` 迁移前，于隔离测试库 `qcw_test` 完成 Pre-038 备份、完整性校验、坏包拒收与恢复演练，全部断言通过：
- `git_sha`: `fc1a0d4fe6e441a0138b8d72531520f6ece0bbcc`
- `migrations_verified`: `37`
- `immutable_triggers_verified`: `5`
- `dump_bytes`: `998227`
- `dump_sha256`: `0ea45d4e16c7973cf77d62c5e9086eab234852d13d570448753db59a913f4e36`
- `manifest_sha256`: `df75cb5399eb778a5d0ec3e46c1e656441bcf92b7075e1e351c23d34c8810d02`
- `corrupt_backup_rejected`: `true`
- `invalid_constraints`: `0`
- `rpo_seconds`: `1`
- `rto_ms`: `2831`
- `all_assertions_passed`: `true`

### 1.2 新增增量迁移（`038_commerce_domain_and_customer_profile.sql`）
未修改任何历史迁移（`001`–`037`），仅增量新增 `packages/db/migrations/038_commerce_domain_and_customer_profile.sql`，落地 9 张新表与 3 个数据库级不可变/防篡改触发器：
- `customer_product_history` & `customer_product_history_links`（复合唯一键 `(id, org_id)` 保障跨客户隔离）
- `commerce_carts`、`commerce_service_groups`、`commerce_group_module_coverages`
- `commerce_quote_receivable_links` + 触发器 `trg_commerce_quote_receivable_links_immutable`（禁止删除及修改已冻结金额、币种、主体、商户、报告语言与快照）
- `customer_b2b_profiles`
- `customer_receiving_code_history`（幂等回填存量 `customer_receiving_profiles`）+ 触发器 `trg_customer_receiving_code_history_protect`（禁止删除及篡改 `org_id`/`user_id`/`receiving_code`，配合全局 `UNIQUE (receiving_code)` 杜绝旧码复分配）
- `customer_profile_audit_snapshots` + 触发器 `trg_customer_profile_audit_snapshots_immutable`（严格只追加不可变）

### 1.3 空库全量迁移与契约校验（`001`–`038`）
- 在临时空库 `qcw_t204_empty` 顺序应用全部 38 个迁移（`001`–`038`），执行 `docs/contracts/verify.sql` 通过，随后清理删除 `qcw_t204_empty`，并同步迁移至 `qcw_test`。

---

## 2. 代码变更清单

| 文件路径 | 变更类型 | 说明 |
| :--- | :--- | :--- |
| `packages/db/migrations/038_commerce_domain_and_customer_profile.sql` | 新增 | 交易域、客户历史商品、选填 B2B 档案与收件码保护表及 3 个数据库防篡改触发器 |
| `packages/core/commerce-domain.ts` | 新增 | B2B 选填档案、受控收件码轮换（MFA）与员工只读归属解析、客户历史商品沉淀/显式拆分、轻量购物车/服务组/逐模块覆盖/选样计划与不可变报价-应收冻结关联领域服务 |
| `packages/core/authz-contract.ts` | 修改 | 注册 `customers.b2b_profile_manage`、`customers.receiving_code_rotate`（强制 MFA）、`customers.receiving_code_resolve` |
| `packages/core/http.ts` | 修改 | 挂载 10 个客户自助接口（`/me/b2b-profile`、`/me/product-history*`、`/me/commerce/carts*`）与 4 个管理端接口（`/staff/admin/customers/:orgId/(b2b-profile|restriction|receiving-code/rotate)`、`/staff/admin/receiving-codes/resolve`） |
| `tests/pkg6-wave31-commerce-domain.test.mts` | 新增 | Wave 31 全链路集成测试（3 个综合用例集） |
| `package.json` | 修改 | 将 `tests/pkg6-wave31-commerce-domain.test.mts` 注册至 `test:integration` |

---

## 3. 准出门禁与验证结果

### 3.1 自动化门禁（当前沙箱实测全绿）
1. **TypeScript 类型检查**：`npm run check`（`tsc --noEmit`）→ **0 错误**。
2. **双语国际化契约校验**：`npm run check:i18n` → **PASS**（104 固定键、16 组 SEO 双语路由配对完整）。
3. **生产模式构建**：`QCW_DEMO=0 npx next build` → **构建成功**（Next.js 16.4.5 Turbopack）。
4. **Wave 31 专项集成测试**：`tests/pkg6-wave31-commerce-domain.test.mts` → **3/3 PASS**，覆盖：
   - 无强制商品档案/B2B 档案/SKU/采购单创建轻量购物车、界面语言与报告语言集合解耦、整批部分检测（50 预计送仓 / 20 基础检测 / 10 `M02` / 5 `M04` 独立样本）与超量拒止（422）、冻结报价-应收关联后修改 B2B 档案不影响历史快照、数据库触发器拒止篡改与删除；
   - 客户历史商品沉淀、显式拆分（非自动合并）以及跨客户租户严格隔离（客户 B 无法读取/修改/跨租户挂载客户 A 历史商品，返回 404/403）；
   - 收件码非凭证守恒（`is_auth_credential=false`、客户直调解析接口返回 403）、无新鲜 MFA 轮换拒止（403）、主管 + MFA 轮换后旧码转 `retired_in_transit` 仍可识别在途包裹、数据库触发器与全局唯一约束彻底阻止旧码分配给客户 B 或删除，以及审计快照不可变触发器验证。
5. **既有回归验证**：`tests/pkg5-wave30-inquiries-manual-quotes.test.mts`（`3/3` PASS）与 `tests/workflow.test.mts`（`77/77` PASS），合并 **83/83 PASS**。

### 3.2 红线守恒与宿主机待补跑项（透明披露）
- 历史迁移 `001`–`037`、`docs/contracts/*`、冻结 01–116 指令与 67 项 `L04` 正式门禁零改动（保持 `PRODUCTION_NOT_READY`）。
- 因沙箱 `/usr/bin/python3` 无宿主机 `PyYAML`/`PaddleOCR` 依赖且云端复审无法挂载本机文件夹，推送远端或最终签收前需在宿主机补跑：`python3 docs/contracts/check.py`、`python3 tests/contract-check.test.py`、完整 `npm run test:integration`（含 13 个 PaddleOCR 子测）与本地独立只读 Reviewer 终审。

---

## 4. 宿主机独立审计整改（`039_commerce_domain_hardening.sql`）与终审 PASS

宿主机独立只读审计（`0fca65b5` 初审 `FAIL` 与 `f00e04b5` 复审 `FAIL`）检出 Wave 31 原实现中的 1 项 P0（客户端金额与低价同组织 `pricing_quote_id`/`charge_item_id` 替换绕过）、2 项 P1（跨租户外键 IDOR 与客户限制状态缺 MFA 及未阻断客户侧写）与 3 项 P2，现已全部完成闭环整改与独立终审签发 **`VERDICT: PASS`**：

1. **Pre-`039` 隔离备份恢复演练**：基线 `001`–`038` 在 `qcw_t204h_pre`/`qcw_t204h_restore` 全部通过（`38` 迁移、`immutable_triggers_verified=5`、`dump_bytes=1023216`、`dump_sha256=b35555f1811617015ce2e054610c33320af3fe1674dee894f98b227a9aa59949`、`manifest_sha256=e785299d68876930ee28001e19fb9ca6487cf03aaf739b44f83c1d843354066b`、`rpo_seconds=0`、`rto_ms=851`、`corrupt_backup_rejected=true`）。
2. **只加迁移 `packages/db/migrations/039_commerce_domain_hardening.sql` 与空库验收**：为 `reference_samples` / `charge_items` / `pricing_quotes` 与 `warehouse_items` 增补复合 `(id, org_id)` 唯一及跨租户外键约束、`chk_commerce_module_coverage_math` 行金额守恒约束，并强化 `enforce_commerce_quote_receivable_link_immutability` 冻结 `service_group_id`/`created_by`/`created_at` 与非空 `pricing_quote_id`/`charge_item_id`/`order_id`；临时空库 `qcw_t204h_empty` 顺序跑通 `001`–`039` + `verify.sql`。
3. **领域与权限加固（`commerce-domain.ts` / `http.ts` / `authz-contract.ts`）**：
   - **P0 防篡改与防替换**：`addCartServiceGroup` 强制经由 `pricing-engine.ts` `calculateUnifiedQuote` 或经完整作用域/状态/`manual_quote_required=false` 校验的同组织 `pricing_quotes` 服务端计价；`freezeCommerceQuoteReceivableLink` 强制先汇总目标组权威总额并验证 `pricing_quote_id`/`charge_item_id`（未支付、同订单、总额完全一致）及 `amount_cents`，拒收 `0` 元与低价报价替换（`409 AMOUNT_MISMATCH` / `QUOTE_SCOPE_MISMATCH`）。
   - **P1 租户隔离与限制守卫**：全量校验 `source_manual_quote_id`/`source_estimate_draft_id`/`selected_legal_entity_id+merchant`/`source_order_id`/`source_warehouse_item_id`/`reference_sample_id`/`pricing_quote_id`/`charge_item_id`/`order_id`/`service_group_id` 同租户/同车归属；`PATCH /staff/admin/customers/:orgId/restriction` 接入 `staffSessionHash` 与 15 分钟 MFA，并在客户 7 个写入口强制校验 `assertOrgCommerceActive`（`403 ACCOUNT_SERVICE_RESTRICTED`）。
   - **P2 精度修复**：`updateCustomerProductHistory` 支持显式传入 `null` 清空可空列；`resolveReceivingCodeAttribution` 严格判断 `in_transit_grace_until > now()`；`rotateCustomerReceivingCode` 显式传递 `15` 分钟 MFA 窗口。
4. **宿主机全量门禁与独立终审**：
   - `npm run check`（0 错）、`npm run check:i18n`（104 键 / 16 SEO 对）、`python3 docs/contracts/check.py`（264 任务 / 121 PAGE / 67 门禁）、`python3 tests/contract-check.test.py`（16/16）、完整 `npm run test:integration`（**233/233 PASS，0 fail / 0 skip**，含扩充后的 `pkg6-wave31-commerce-domain.test.mts` 与全部 13 项 PaddleOCR 子测）及 `QCW_DEMO=0 npx next build`（Next.js 16.4.5）全部通过。
   - 宿主机独立只读 Reviewer 终审 `9dd2f8c9-4679-4358-b37f-19e59e6e6cea` 签发 **`VERDICT: PASS`**（0 P0 / 0 P1 / 0 P2）。
