# PKG-5 Wave 30（TASK-202 · 咨询与结构化报价前半段）验证与审计报告

- **分包与任务**：`PKG-5 Wave 30` · `TASK-202`（`E421–E425`，PKG-5 公开官网与售前收官包）
- **对应指令**：`docs/QC_Warehouse_生产级统一重构执行指令_最终完整01-116_AI服务与专业翻译全业务闭环版.md`（冻结 `SHA-256: 5733d75114f34867d16e77ffa37aff5669837fa108f82af76e5ce265462d02b3`，重点覆盖 `§95`、`§99` 及 `PAGE-W09` / `PAGE-M49`）
- **基线提交**：`0c80db6a33280ea61120db5bc07ed35ac418d1ad`（`0c80db6`，PKG-5 Wave 29 `TASK-203`）
- **实施范围**：访客邮箱所有权验证、结构化公开咨询提交（支持关联 Wave 28 匿名估价草稿、防枚举、重复提交抑制不建多单）、`PAGE-M49`（`/admin/inquiries`）运营咨询与结构化人工报价工作台（草稿编辑、提交审核、非起草人 SoD + MFA 审批发送并生成不可变版本快照、自动作废旧 `sent` 版本、员工撤回）、访客受控只读报价页（`/quotes/manual/:token` 与 `GET /public/manual-quotes/:token` 零副作用、`noindex, nofollow`、`no-referrer`、严格脱敏）及显式 `POST /public/manual-quotes/:token/decline` 拒绝流程。
- **明确边界**：人工报价认领转单、支付与包裹移交按台账留待 `TASK-202B`，本包严格不提前越界实现。

---

## 1. 数据库迁移与隔离备份恢复演练

### 1.1 Pre-037 隔离备份恢复演练（基线 `001`–`036`）
在新增 `037` 迁移前，于隔离库 `qcw_test` 完成 Pre-037 备份、完整性校验、坏包拒收与恢复演练，全部断言通过：
- `git_sha`: `0c80db6a33280ea61120db5bc07ed35ac418d1ad`
- `migrations_verified`: `36`
- `immutable_triggers_verified`: `5`
- `dump_bytes`: `2900693`
- `dump_sha256`: `0a23704369fc3894599dee56f7922ebcd5a22a26f25ec90d0fa2304503fcbca5`
- `manifest_sha256`: `e03763545d44fa0a7562e7c4e8d2dd6c388a77487f12c5ada4ac366002033bc0`
- `corrupt_backup_rejected`: `true`
- `invalid_constraints`: `0`
- `rpo_seconds`: `5`
- `rto_ms`: `2195`
- `all_assertions_passed`: `true`

### 1.2 新增增量迁移（`037_inquiries_and_structured_manual_quotes.sql`）
未修改任何历史已应用迁移（`001`–`036`），仅增量新增 `packages/db/migrations/037_inquiries_and_structured_manual_quotes.sql`：
1. `inquiry_verification_challenges`：访客邮箱所有权 6 位验证码挑战与防暴力尝试记录。
2. `inquiry_requests`：结构化公开咨询工单（含 `dedupe_fingerprint` 重复提交抑制、`estimate_draft_id` 匿名估价草稿外键关联、验证状态、跟进人、运营状态与备注）。
3. `structured_manual_quotes`：结构化人工报价主表（状态机 `draft` / `pending_approval` / `sent` / `superseded` / `withdrawn` / `declined` / `expired`，含部分唯一索引 `idx_structured_manual_quotes_one_sent_per_inquiry` 保证每条咨询最多 1 份在途 `sent` 报价，及随机安全令牌哈希 `public_token_hash`）。
4. `structured_manual_quote_versions`：已发送人工报价的不可变版本快照表，配备数据库级防篡改触发器 `trg_structured_manual_quote_versions_immutable`（`BEFORE UPDATE OR DELETE` 强制拒止）。

### 1.3 空库全量迁移与契约校验（`001`–`037`）
- 在临时空库 `qcw_t202_empty` 顺序应用全部 37 个迁移（`001`–`037`），`mig_count = 37`。
- 执行 `docs/contracts/verify.sql` 全量通过。
- 实测验证 `trg_structured_manual_quote_versions_immutable` 已挂载并生效，验证完成后已清理删除 `qcw_t202_empty`。

---

## 2. 核心实现与代码变更清单

| 文件路径 | 变更类型 | 说明 |
| :--- | :--- | :--- |
| `packages/db/migrations/037_inquiries_and_structured_manual_quotes.sql` | 新增 | 咨询验证、结构化咨询工单、人工报价主表、部分唯一索引与不可变版本快照触发器 |
| `packages/core/inquiries-manual-quotes.ts` | 新增 | 访客验证、防重咨询提交、运营列表/详情/跟进、人工报价草稿/提交审核/非起草人 SoD + MFA 审批发送/撤回、受控只读公开查看与显式拒绝核心领域服务 |
| `packages/core/authz-contract.ts` | 修改 | 注册 `inquiries.manage`、`inquiries.quote_approve` 及 `ADMIN_DIRECT_ROUTE_ROLES["/admin/inquiries"]`（`super_admin` / `support` / `reviewer`） |
| `packages/core/portal-routes.ts` | 修改 | 注册 `/admin/inquiries`（`admin-inquiries`）工作台与 `/quotes/manual/:token`（`public-manual-quote`）受控公开详情路由，保持既有角色标签契约 |
| `packages/core/http.ts` | 修改 | 挂载 5 个公开路由（`/public/inquiries/verify/start`、`/public/inquiries/verify/confirm`、`/public/inquiries/structured`、`GET /public/manual-quotes/:token`、`POST /public/manual-quotes/:token/decline`）及 7 个员工路由（`/staff/admin/inquiries*`、`/staff/admin/manual-quotes/:id/(submit|approve-send|withdraw)`）；保留旧版 `POST /public/inquiries` 兼容 |
| `app/robots.ts` | 修改 | 禁止搜索引擎抓取 `/quotes/manual/` 与 `/zh/quotes/manual/` |
| `app/public-seo.ts` | 修改 | 为 `/admin/inquiries` 与 `public-manual-quote` 补齐双语标题及 `robots: { index: false, follow: false }` |
| `app/public-inquiry.tsx` | 修改 | 升级 `PAGE-W09` 支持可选 6 位邮箱验证码校验、匿名估价草稿 token 关联、结构化需求提交与去重回执展示 |
| `app/public-manual-quote.tsx` | 新增 | 访客受控只读报价查看页与显式 `POST` 拒绝表单（不触发任何 `GET` 写副作用） |
| `app/admin-inquiries.tsx` | 新增 | `PAGE-M49` 运营咨询与结构化人工报价管理台（筛选、跟进、报价草稿、提审、SoD 审批发送、撤回与发送历史版本） |
| `app/portal.tsx` | 修改 | 接入 `AdminInquiriesDesk` 与 `PublicManualQuotePage` 视图渲染 |
| `tests/pkg5-wave30-inquiries-manual-quotes.test.mts` | 新增 | Wave 30 全流程集成测试（3 个综合用例集） |
| `tests/pkg5-wave27-public-website.test.mts` | 修改 | 修复 Wave 29 将 `app/sitemap.ts` 改为异步函数后遗留的 `await sitemap()` 调用 |
| `package.json` | 修改 | 将 `tests/pkg5-wave30-inquiries-manual-quotes.test.mts` 注册至 `test:integration` |

---

## 3. 准出门禁与验证结果

### 3.1 自动化门禁（当前沙箱实测全绿）
1. **TypeScript 类型检查**：`npm run check`（`tsc --noEmit`）→ **0 错误**。
2. **双语国际化契约校验**：`npm run check:i18n` → **PASS**（104 固定键、16 组双语 SEO 路由配对完整）。
3. **生产模式构建**：`QCW_DEMO=0 npx next build` → **构建成功**（Next.js 16.4.5 Turbopack）。
4. **Wave 30 专项集成测试**：`tests/pkg5-wave30-inquiries-manual-quotes.test.mts` → **3/3 PASS**，覆盖：
   - 访客邮箱验证、关联 Wave 28 匿名估价草稿提交结构化咨询、重复提交抑制不建多单（复用同一咨询 ID 与编号）及防枚举；
   - `PAGE-M49` 咨询状态与跟进更新、报价草稿创建、提审、起草人自审拒止（SoD）、缺失/失效 MFA 拒止、非起草人 + MFA 审批发送、版本快照不可变触发器拦截 `UPDATE`/`DELETE`、二次发送自动作废旧 `sent` 报价并维持单在途 `sent` 约束、员工撤回；
   - 访客 `GET /public/manual-quotes/:token` 预取零副作用（连续调用不改状态/不写审计/不消耗令牌）、响应头 `Cache-Control: no-store` / `X-Robots-Tag: noindex, nofollow` / `Referrer-Policy: no-referrer`、严格脱敏（不泄露内部运营备注/成本/审批人内部信息）、非法/未发送令牌防枚举以及显式 `POST /public/manual-quotes/:token/decline` 拒绝后状态收敛。
5. **PKG-5 回归与核心工作流集成测试**：
   - `tests/pkg5-wave27-public-website.test.mts`：**2/2 PASS**（已修复 `await sitemap()` 回归）
   - `tests/pkg5-wave28-public-estimator.test.mts`：**3/3 PASS**
   - `tests/pkg5-wave29-website-cms-seo.test.mts`：**3/3 PASS**
   - `tests/workflow.test.mts`：**77/77 PASS**
   - 以上合并计 **88/88 PASS**。

### 3.2 关键准出条件逐项核对
- **预取 `GET` 不执行写操作**：`GET /public/manual-quotes/:token` 与 `/quotes/manual/:token` 严格只读，零数据库写副作用；拒绝操作仅通过显式 `POST /public/manual-quotes/:token/decline` 执行。
- **匿名安全与防枚举**：公开报价令牌仅存哈希、响应附带 `noindex, nofollow`、`no-referrer`、`no-store`，未发送/不存在令牌统一返回防枚举错误且不暴露内部运营字段。
- **重复提交不建多单**：相同访客指纹在窗口期内重复提交 `POST /public/inquiries/structured` 直接复用既有咨询单，不产生重复工单。
- **合同与红线守恒**：未修改 `001`–`036`、`docs/contracts/*` 或冻结 01–116 指令；`L04` 全部 67 项正式门禁保持 `未验收`（`PRODUCTION_NOT_READY`）。

---

## 4. 环境边界与宿主机后续确认项（透明披露）

因当前执行环境沙箱隔离约束，以下 2 项需在宿主机环境补跑确认后再推送远端或进入最终签收：
1. **宿主机 Python 依赖门禁**：沙箱内 `/usr/bin/python3` 未挂载宿主机 `PyYAML` 与 `PaddleOCR` 依赖，建议在宿主机补跑：
   - `python3 docs/contracts/check.py`
   - `python3 tests/contract-check.test.py`
   - `npm run test:integration`（含 `tests/round5-payments-ocr.test.mts` 中的 13 个 PaddleOCR 子用例）
2. **独立只读 Reviewer 终审**：云端只读子 Agent 无法直接挂载本地 Mac 文件夹，需在宿主机由独立只读 Reviewer 针对本次本地提交执行代码与合约终审并签发 `VERDICT: PASS`。

---

## 5. 宿主机补跑验证与独立只读终审补充记录

- **宿主机 Nit 修复**：`packages/core/inquiries-manual-quotes.ts` 补充 `\bon[a-z]+\s*=` 词边界避免误伤 `contact=`/`conditional=` 正常文本，并移除 `declinePublicManualQuoteByToken` 抛出 `QUOTE_EXPIRED` 前会被回滚的无效 `UPDATE`。
- **宿主机全量门禁结果**：`npm run check`（0 错）、`npm run check:i18n`（104 固定键 / 16 SEO 对）、`python3 docs/contracts/check.py`（264 任务 / 121 PAGE / 67 门禁）、`python3 tests/contract-check.test.py`（16/16）、完整 `npm run test:integration`（**233/233 PASS，0 fail / 0 skip**，含全部 13 项 PaddleOCR 子用例）及 `QCW_DEMO=0 npx next build`（Next.js 16.4.5）全部通过。
- **宿主机独立只读审计链**：初审 `0fca65b5-346f-494d-b2b1-3a986664a259` 确认 Wave 30 只读无副作用 `GET /public/manual-quotes/:token`、SoD + MFA、不可变快照、防枚举与脱敏全部通过并指出 2 项 Nit → 复审 `f00e04b5-7ea4-4055-a5d9-7b56e7a3580a` 确认 Wave 30 Nit 全部关闭 → 终审 `9dd2f8c9-4679-4358-b37f-19e59e6e6cea` 签发 **`VERDICT: PASS`**（0 P0 / 0 P1 / 0 P2）。
