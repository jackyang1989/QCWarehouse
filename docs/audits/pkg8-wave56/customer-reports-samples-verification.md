# PKG-8 Wave 56 (`TASK-220 · E517–E519`) 客户报告中心、可控分享、二维码验真与双语公开样例交付验证报告

## 1. 任务范围与回归基线
- **任务编号**：`TASK-220`（PKG-8 · `E517–E519` · 回退基准 `a83ef8d`）
- **前置依赖**：`TASK-219`, `TASK-200`, `TASK-203`, `TASK-177` 均已满足
- **受保护边界**：历史迁移 `001`–`063` 零修改；`docs/contracts/*` 零修改；`PUBLIC_ROUTE_SEO` 16 条路由配对不变；67 项 L04 生产门禁保持 `PRODUCTION_NOT_READY`。

## 2. Pre-064 隔离备份与空库迁移演练
- **Pre-064 隔离备份恢复演练**：`SOURCE_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_test" npm run ops:backup-verify`
  - `migrations_verified=63`、`immutable_triggers_verified=5`
  - `dump_bytes=1729405`、`dump_sha256=d7bfdeb7036fe5f9a29f7dff71ea2a3ca105dc40952141e90e90035972571ddf`
  - `corrupt_backup_rejected=true`、`invalid_constraints=0`、`rpo_seconds=1`、`rto_ms=3062`
- **增量迁移 `064`**：[064_customer_reports_shares_samples_and_verification.sql](../../../packages/db/migrations/064_customer_reports_shares_samples_and_verification.sql)
  - 新增 `business_report_shares`（只存 `token_hash` 与 `token_preview`，禁止物理删除及撤销后篡改 `55000` 触发器）
  - 新增 `customer_report_locale_requests`（同一报告同一语种单活部分唯一索引，终态 `fulfilled`/`cancelled`/`rejected` 不可变 `55000` 触发器）
  - 新增 `report_verification_events`（只追加 `55000` 触发器）
  - 新增 `public_sample_report_catalog`（强制 `is_test_sample = true`、`source_document_hash`/`pdf_sha256`/`online_html_sha256`、`active -> superseded` 状态机及防删防改 `55000` 触发器）
- **空库与契约门禁**：`bash scripts/gate.sh database`（`001`–`064` + `docs/contracts/verify.sql` + 核心表触发器完整性）全部通过。

## 3. 核心交付清单
1. **客户报告中心与脱敏交付（E517）**：[customer-reports.ts](../../../packages/core/customer-reports.ts) + [http.ts](../../../packages/core/http.ts) + [report-sharing.tsx](../../../app/report-sharing.tsx)
   - `listCustomerBusinessReports`、`getCustomerBusinessReportDetail`、`downloadCustomerBusinessReportArtifactIsolated`（Phase 1 TX 校验租户与发布清单 + `prepareStorageObjectReadPlan`；Phase 2 出事务 `fetchAndVerifyStorageObjectBytesOutOfTx` 字节及 SHA-256 校验）、`exportCustomerBusinessReportCsv`（公式注入前缀中和 `=,+,-,@,\t,\r`）及 `createCustomerReportLocaleRequest`。
   - 严格隐藏未发布草稿，强制隔离跨客户组织访问（404），完整脱敏并剥离员工工号/账号 ID、工位/设备 ID 及私有对象路径；下游处置跳转使用订单公共编号 `order_public_no` 对齐 `portal-routes.ts`；在 [report-qa-publish.ts](../../../packages/core/report-qa-publish.ts) 中同步实现修订后补充语种发布支持及匹配 `customer_report_locale_requests` 自动转 `fulfilled`。
2. **可控分享与立即撤销（E517）**：[customer-reports.ts](../../../packages/core/customer-reports.ts) + [app/r/b/[token]/page.tsx](../../../app/r/b/%5Btoken%5D/page.tsx)
   - `createBusinessReportShare` 仅返回一次性明文 `token` 与 `share_url`，数据库 `business_report_shares` 仅落盘 SHA-256 `token_hash`，`idempotency_keys.response` 亦严禁写入明文 `token`；支持允许语种限定、禁止 PDF 下载控制、到期及随时 `revokeBusinessReportShare`（撤销后公开接口立即返回 `410 REPORT_SHARE_UNAVAILABLE` 并附带 `private, no-store`、`X-Robots-Tag: noindex, nofollow`、`Referrer-Policy: no-referrer`、沙箱 HTML CSP 与日志令牌脱敏）。
3. **自有域名二维码验真（E518 · §50）**：[qr-code.ts](../../../packages/core/qr-code.ts) + [report-renderer.ts](../../../packages/core/report-renderer.ts) + [report-verify-client.tsx](../../../app/report-verify-client.tsx) + [app/verify/report/[code]/page.tsx](../../../app/verify/report/%5Bcode%5D/page.tsx)
   - 纯 TypeScript ISO/IEC 18004 Level M（Versions 1–8）矢量 QR 编码器经 OpenCV `cv2.QRCodeDetector()` 实测解码通过；HTML 与 A4 PDF 页眉/页脚嵌入自有域名 `/verify/report/:reportCode` 链接与二维码，**绝不向 PDF 内写入自指 SHA-256**；公开验真接口与前端 WebCrypto SHA-256 核验器准确区分 `valid_current`、`valid_superseded`（含 `superseded_by_release_code`）、`hash_mismatch` 及 `not_found`，且严禁泄露内部员工或设备信息。
4. **三类服务双语公开测试样例（E519 · §51）**：[customer-reports.ts](../../../packages/core/customer-reports.ts) + [report-guide.tsx](../../../app/report-guide.tsx)
   - `seedAndRenderPublicSampleReportsIsolated` 使用与正式报告一致的 `buildCanonicalRenderDocument` + `renderReportHtml` + `renderReportPdf`（含规范 `comparison.metric_spreads`、`golden_benchmark`、`tolerance.customer_supplied` 及双语 `defects` 字段）生成标准检验、横评对比、确认样匹配三类服务 × `en-US`/`zh-CN` 共 6 组公开样例（12 个 `public_asset` 对象，出事务上传+失败补偿删除），HTML/PDF/目录明确标注 `TEST SAMPLE` / `公开测试样例`。

## 4. 两轮独立只读审计与全量门禁结论
- **Round-1 独立只读审计**（`8a081ae2-7139-479d-a1be-81fbf5a1a2d5`）：指出 `0 P0 / 3 P1 / 3 P2`（`idempotency_keys.response` 滞留明文分享令牌、脱敏视图与样例 facts 与规范字段对齐、下游跳转改为 `order_public_no`、短/超长验真编号归一化、`decodeURIComponent` `URIError` 防护及 React `Fragment key`/分享页令牌预校验）。全部 6 项均已在根因层修复，并在 `tests/pkg8-wave56-customer-reports-samples-verification.test.mts` 新增回归断言。
- **Round-2 独立只读复审**（`7ea0943c-3eae-466f-8aab-9df824e35d5f`）：正式签发 **`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**。
- **最终完整门禁 `scripts/gate.sh all`**（隔离空库 `qcw_gate_w56`）：
  - `python-contracts`：264 任务 / 67 门禁 / 16 项负向回归全过
  - `node-checks`：`tsc --noEmit` 0 错、`check:i18n` **358** 固定键完整 / 16 SEO 路由配对
  - `database`：`001`–`064` 空库迁移 + `docs/contracts/verify.sql` + 核心不可变触发器通过
  - `build`：`QCW_DEMO=0 npx next build` 通过
  - `integration`：**373/373 PASS**（0 fail, 0 skip），其中 `T56-1`–`T56-5` **5/5 PASS**。
