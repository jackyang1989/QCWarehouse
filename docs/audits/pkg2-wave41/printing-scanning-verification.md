# PKG-2 Wave 41（TASK-216A · E376–E378 · 热敏内部标签模板、受控本地打印桥接与扫码回读）验证报告

- **任务编号**：`TASK-216A` / `PKG-2 Wave 41`（`E376–E378`，作为 `TASK-211`、`TASK-216` 的强制前置基础打印与扫码能力交付）
- **基线提交**：`ea0439f536bf9316935ff38bdf85587f98b303bf`（`origin/main`，PKG-6 Wave 40 `TASK-209`）
- **审计结论**：**`VERDICT: PASS`**（三轮独立只读复审终审由 `895a410b-6999-40cb-844a-71a6032d5e00` 签发，**0 P0 / 0 P1 / 0 P2**）

---

## 1. 红线与增量迁移演练验证

1. **Pre-049 隔离备份恢复演练（`qcw_test`）**：
   - `git_sha`: `ea0439f536bf9316935ff38bdf85587f98b303bf`
   - `migrations_verified`: `48`（历史迁移 `001`–`048` 零改动）
   - `immutable_triggers_verified`: `5`
   - `dump_bytes`: `3171724`
   - `dump_sha256`: `13bc0dc4c0c976ab6943c5f17555987c1a8fb8604fe7662d3d01a21f9eae4ecb`
   - `manifest_sha256`: `f82a698496a47386315c035ecb8f007d6a7fd1fd9fbd792085a5c50062c24b12`
   - `corrupt_backup_rejected`: `true`
   - `invalid_constraints`: `0`
   - `rpo_seconds`: `1`
   - `rto_ms`: `4202`
   - `all_assertions_passed`: `true`
2. **空库回归（`qcw_t216a_empty`，验证后清理）**：
   - 严格顺序执行 `001`–`049`（仅追加 [049_label_templates_print_jobs_and_bridge.sql](../../../packages/db/migrations/049_label_templates_print_jobs_and_bridge.sql)）+ `docs/contracts/verify.sql`，实测预置 7 类默认已发布内部热敏模板，并实证 `trg_label_template_versions_immutable`（`SQLSTATE '55000'`，`EMPTY_DB_049_PASS`）；`T41-4` 同步实证 `trg_label_print_events_immutable` 拦截非法 `UPDATE`/`DELETE`。
3. **契约与权限基线守恒**：
   - `packages/db/migrations/001`–`048`、`docs/contracts/*`（含 `core.openapi.yaml` 严格 DTO）与 `.env*` 零修改。
   - `docs/开发排期与任务台账.md` L04 全部 67 项正式门禁保持 `PRODUCTION_NOT_READY` 零改动。
   - 完整保留 `packages/core/labels.ts` 既有 `/staff/labels/*` 与 `/staff/scan/*` 接口及 `50×30mm`（`[142, 85]`）、`80×50mm`（`[227, 142]`）、`100×60mm`（`[283, 170]`）PDF 物理尺寸，以及既有 `staffTabs` 精确契约。

---

## 2. 核心工程交付

- **数据库**：[049_label_templates_print_jobs_and_bridge.sql](../../../packages/db/migrations/049_label_templates_print_jobs_and_bridge.sql) —— `label_templates`、`label_template_versions`（不可变触发器）、`printer_device_configs`、`label_print_jobs`、`label_print_job_items`、`label_print_events`（只追加触发器）及 7 类默认内部热敏模板（`TPL-ITEM-STD`、`TPL-PKG-STD`、`TPL-LOC-STD`、`TPL-REF-SEAL`、`TPL-EXC-QUAR`、`TPL-OUT-CARTON`、`TPL-TOTE-DEV`）。
- **受控打印桥接与后端领域**：
  - [print-bridge-protocol.ts](../../../packages/core/print-bridge-protocol.ts) + [local-print-bridge.mjs](../../../scripts/local-print-bridge.mjs)：严格 `127.0.0.1` 回环端地址校验（`validateLocalBridgeUrl`）、ZPL/TSPL 指令防注入消毒与毫米→DPI 点数换算、HMAC-SHA256 短期调度凭据（60s–120s 过期、防重放 `nonce`、`SHA-256` 载荷校验、默认失败关闭的打印机白名单、零 shell 执行），以及独立可运行的受控本地桥接服务。
  - [label-templates.ts](../../../packages/core/label-templates.ts) + [labels.ts](../../../packages/core/labels.ts)：内部模板可视化布局/静区/最小条码/不重叠/隐私字段（`422 LABEL_TEMPLATE_VALIDATION_FAILED`）与禁止伪造外部承运商面单（`422 CARRIER_WAYBILL_FORBIDDEN`）校验、不可变版本创建/发布/归档/复制、`TEST-*` 测试打印严格拦截出正式扫码与回读（`422 TEST_LABEL_NOT_FOR_PRODUCTION`）、设备配置与密钥加密配对（AES-256-GCM）、1–100 枚批量 PDF/ZPL/TSPL 下发、重复点击幂等去重、离线/未配对诚实回退浏览器 100% 实际尺寸 PDF（`fallback_used: true`）、仅重试 `failed` 贴纸并签发新桥接凭据、仅限未执行任务取消、`reprint_reason` 强制校验且保留原唯一 `entity_code`、单枚/批量扫码回读（禁止 `failed`/`queued` 跳过直接核验）及仓库作用域严格隔离。
  - [authz-contract.ts](../../../packages/core/authz-contract.ts)、[portal-routes.ts](../../../packages/core/portal-routes.ts)、[http.ts](../../../packages/core/http.ts)、[messages.ts](../../../packages/core/i18n/messages.ts)：新增 `labels.*` 权限动作、`/admin/label-templates` 路由及 `/staff/admin/label-templates*`、`/staff/admin/printers*`、`/staff/print-jobs*` 接口与 12 项双语错误码。
- **前端界面与测试**：
  - [admin-label-templates.tsx](../../../app/admin-label-templates.tsx)、[portal.tsx](../../../app/portal.tsx)、[public-seo.ts](../../../app/public-seo.ts)：交付 `PAGE-M25`（新建模板、可视化布局微调/规格与维度编辑、版本发布与归档、ZPL/TSPL 与 PNG/PDF 测试预览、打印机桥接配置与一次性密钥配对、打印任务生成/本地桥接下发/失败仅重试/作废与异常隔离/扫码回读）。
  - [pkg2-wave41-printing-scanning.test.mts](../../../tests/pkg2-wave41-printing-scanning.test.mts)：`T41-1`–`T41-4` 覆盖 7 类预置模板、布局/隐私/面单校验、不可变版本与 `TEST-*` 拦截、受控桥接往返与重放/空白名单拒绝、跨仓文件/接口/模板 403 隔离、50 枚批量 PDF 精确尺寸与 `decodeLabelImage` 解码、失败仅重试实时桥接闭环、`failed` 贴纸禁止直接回读、原编码重打及 12 项双语错误码。

---

## 3. 独立只读审查闭环记录

1. **Round 1**（`e55bc3f4-e701-4d90-ad9d-7794876fd5c5`）：`VERDICT: FAIL`（0 P0 / 4 P1 / 4 P2）
   - `P1-1`：`retryFailedPrintJobItems` 为 `local_bridge` 仅失败重试签发并持久化新 HMAC 调度凭据与校验和（离线则诚实回退 `browser_pdf`）。
   - `P1-2`：`readLabelPdf`/`readLabelPreviewPng`（[labels.ts](../../../packages/core/labels.ts)）与模板列表/详情/打印选模统一校验仓库作用域权限（`403 WAREHOUSE_SCOPE_DENIED`）。
   - `P1-3`：`createPrintJob` 严格限定仅允许 `published`/`active` 版本进入生产打印。
   - `P1-4`：`verifyPrintJobReadback` 仅允许已打印状态贴纸参与扫码回读，拦截 `failed`/`queued` 贴纸（`409 LABEL_READBACK_MISMATCH`）。
   - `P2-5`：`recalculatePrintJobCounts` 在 `active_total === 0` 时置为 `'cancelled'` 避免回落 `'queued'`，重打同步重算被作废原任务计数。
   - `P2-6`：[local-print-bridge.mjs](../../../scripts/local-print-bridge.mjs) 在未配置白名单时严格失败关闭（`403 PRINTER_NOT_WHITELISTED`）。
   - `P2-7`：补齐 `PAGE-M25` 新建模板、版本尺寸/DPI/条码参数编辑、版本归档、ZPL/TSPL 预览、发单/桥接下发与异常隔离按钮。
   - `P2-8`：补充实时桥接失败重试闭环、跨仓下载/查看/建单拦截、草稿/归档版本拒绝与 `failed` 扫码拒绝断言。
2. **Round 2**（`f726cc58-a6f5-4843-9471-eaa47257e85a`）：确认所有 P1-1..4 与 P2-5/6/7 全部修复，`VERDICT: FAIL`（0 P0 / 0 P1 / 1 P2）
   - `P2-1`：`T41-2` 空白名单桥接拦截测试需使用有效签名凭据以真实触达 `PRINTER_NOT_WHITELISTED`。
3. **Round 3**（`895a410b-6999-40cb-844a-71a6032d5e00`）：核对并实测 `P2-1` 已闭环与全部红线守恒，签发 **`VERDICT: PASS`**（0 P0 / 0 P1 / 0 P2）。

---

## 4. 最终宿主机全量门禁结果（末次编辑后执行）

- `npm run check` (`tsc --noEmit`): **0 errors**
- `npm run check:i18n`: **229 fixed keys** (`en-US/zh-CN` complete, 0 placeholder mismatches, 16 SEO routes paired)
- `python3 docs/contracts/check.py`: **PASS** (`264 tasks (174 historical + 90 active), E1–E654, 121 pages, 147 implementation cases, 82 AT groups, 67 production gates, 51 transaction operations`)
- `python3 tests/contract-check.test.py`: **16/16 OK**
- `npm run test:integration`: **289/289 PASS** (`fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 150067.619167`)
- `QCW_DEMO=0 npx next build`: **PASS** (`Next.js 16.4.5 (Turbopack)`)
