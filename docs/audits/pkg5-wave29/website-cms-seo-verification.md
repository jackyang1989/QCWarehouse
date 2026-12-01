# PKG-5 Wave 29（TASK-203 · E413–E417）官网 CMS、SEO、双语发布与脱敏漏斗工程与交接验证报告

- **任务编号**：`TASK-203`（`PKG-5 · E413–E417` · 对应权威指令 `§100 / §53.8 / PUB-14 / AI24 / PAGE-W06 / M12 / M37`）
- **当前状态**：`待验收`（宿主机完整门禁、Nit 修复与独立只读终审已全部通过，`VERDICT: PASS`；`L04` 67 项正式门禁保持 `PRODUCTION_NOT_READY`）
- **基线提交（Wave 28 `TASK-201`）**：`c7949f3`
- **交接快照提交（前任 `codex-antigravity` WIP 留存）**：`e89cebf`（`e89cebf65acca561110663cd446e821d1a632771`，含 17 个 WIP 文件）
- **受保护权威指令校验**：`docs/QC_Warehouse_生产级统一重构执行指令_最终完整01-116_AI服务与专业翻译全业务闭环版.md` SHA-256 = `5733d75114f34867d16e77ffa37aff5669837fa108f82af76e5ce265462d02b3`（零改动）；既有迁移 `001`–`035` 与 `docs/contracts/*` 零改动。

---

## 1. 交付范围清单

| 层级 | 文件 | 核心变更说明 |
|---|---|---|
| 数据库增量迁移 | `packages/db/migrations/036_website_cms_seo_and_funnel.sql` | 新增 `public_media_assets`、`cms_pages`、`cms_page_versions`（含不可变触发器 `freeze_cms_page_version`，阻断 `UPDATE`/`DELETE` 返回 `23514`）、`cms_preview_tokens`（仅存 SHA-256 `token_hash`）与 `public_funnel_events`（零 PII 列，仅匿名路径/语种/渠道/事件类型聚合） |
| 幂等默认种子 | `packages/core/website-cms-seed.ts` | 幂等初始化 16 个公开 CMS 页面（首页、服务目录、3 类服务详情、类目、流程、价格、报告样例、FAQ、联系与 5 个法务页）与 10 个公开营销/演示媒体资产（`synthetic_demo` 自动标 `demonstration_badge=true`） |
| 官网 CMS、媒体隔离、SEO 与漏斗核心 | `packages/core/website-cms.ts` | 实现 RBAC（`template_admin` 编辑/提审/预览/翻译，`reviewer`/`super_admin` 审批发布/回滚/归档/撤回媒体）、草稿乐观锁（`409 VERSION_CONFLICT`）、防 XSS 与站内相对路径 CTA 校验（拦截 `javascript:`、退役路由与已归档页）、草稿预览令牌（`noindex, nofollow` + `private, no-store` + 水印 + 过期 `410`）、非作者 SoD + 15 分钟 MFA 原子发布、`effective_from` 定时发布隔离、版本 Diff 与不可变新版本回滚、核心页与入链归档保护（`409`）、`CMS_TEMPLATE_TRANSLATION_DRAFT` 双语翻译工作流接入、公开媒体私有路径隔离（拒收 `/api/`、`/evidence/`、`/private/`）与 MFA 撤回解绑、结构化引用实时读取（价格表不泄露 `L1–L5`、法务条款、公开联系配置、演示声明）、JSON-LD 结构化数据（禁虚假 `Review`/`AggregateRating`）及零 PII 漏斗与 `429` 限流 |
| 权限与路由契约 | `packages/core/authz-contract.ts`、`packages/core/portal-routes.ts`、`packages/core/http.ts` | 新增 `/admin/website` 路由与权限映射（保持 `staffTabs("admin", ["finance"\|"support"\|"template_admin"])` 契约）；在 `http.ts` 挂载 `/public/cms/navigation`、`/public/cms/page`、`POST /public/funnel-events` 及 `/staff/admin/website/*` 全部治理端点 |
| 公开站与后台治理前端 | `app/admin-website.tsx`、`app/page.tsx`、`app/[...page]/page.tsx`、`app/public-seo.ts`、`app/sitemap.ts`、`app/robots.ts`、`app/public-site.tsx`、`app/faq.tsx`、`app/portal.tsx`、`app/chrome.tsx` | 上线后台 `AdminWebsiteDesk`（页面编辑/预览/翻译/审批/Diff/回滚/归档、公开媒体授权与撤回、SEO 体检、零 PII 漏斗四页签）；公开页面与 `sitemap.xml` 动态消费已发布 CMS 版本与 `hreflang`/`canonical`/JSON-LD；`robots.txt` 显式禁止抓取 `/preview`、`/admin`、`/api/` 等私有路由 |
| 集成测试与脚本注册 | `tests/pkg5-wave29-website-cms-seo.test.mts`、`package.json` | 注册到 `npm run test:integration`，3 大综合场景覆盖全部权限、发布/回滚/归档、定时生效、草稿隔离、翻译降级、媒体撤回、SEO 与漏斗边界 |

---

## 2. 接手审查发现与闭环整改（对比交接快照 `e89cebf`）

在接手前任 `codex-antigravity` 的 WIP 快照 `e89cebf` 后，逐行对照权威指令 `§100`、`§53.8`、`PUB-14` 与数据库 Schema 进行代码审计并修复了 **6 项缺陷**（全部写入 `packages/core/website-cms.ts` 并补齐回归测试）：

| 编号 | 级别 | 问题描述 | 根因与修复措施 |
|---|---|---|---|
| FIX-01 | **P0** | 草稿进入 `in_review` 后公开页面、导航与 Sitemap 立即下线 404 | 原查询按 `p.status = 'published'` 过滤。已改为 `p.status <> 'archived'` + `LATERAL` 选取最新 `v.state = 'PUBLISHED' and v.effective_from <= now()` 版本，确保编辑/待审期间线上已发布版本持续可用 |
| FIX-02 | **P0** | 未发布草稿的导航标签与 `indexable` 泄露至公开站与 Sitemap | 原 `getPublicCmsNavigation` 与 `listIndexableCmsSitemapRoutes` 直接读取 `cms_pages` 可变草稿列。已改为严格从不可变已发布快照 `v.snapshot` 读取 `nav_group`/`nav_order`/`nav_label_*`/`indexable` |
| FIX-03 | **P0** | 公开价格页结构化引用 `GET /public/cms/page?path=/pricing` 报 500（SQLSTATE `42703`）且 L1 起价字段错配 | `hydrateStructuredRefs` 原误用 `v.pricing_book_id`（`031` 迁移真实列名为 `v.book_id`）及 `L1.base_cents`（真实字段为 `L1.unit_cents`）。已修正为 `v.book_id = b.id` 与 `complexity?.L1?.unit_cents ?? complexity?.L1?.base_cents` 并通过集成实测 |
| FIX-04 | **P1** | CMS 双语翻译请求误用用途码（违反 `§53.8`） | `requestCmsPageTranslation` 原传入 `"KNOWLEDGE_TRANSLATION_DRAFT"`。已修正为 `ai-contract.ts` 定义的 `"CMS_TEMPLATE_TRANSLATION_DRAFT"`，未配置路由时诚实返回 `409 AI_ROUTE_NOT_CONFIGURED` 提示人工兜底 |
| FIX-05 | **P1** | 定时发布（未来 `effective_from`）提前覆盖 `active_version_id` 且价格引用未校验 `effective_from <= now()` | `publishCmsPage` 现判断 `isScheduledFuture`，未来版本不提前覆盖当前生效指针，同时公开查询与价格引用均强制 `v.effective_from <= now()` |
| FIX-06 | **P2** | 页面归档入链校验遗漏已发布快照中的 CTA 链接 | `archiveCmsPage` 现同时扫描其他未归档页面的 `draft_blocks` 与最新已发布快照 `blocks`，防止破坏线上站内 CTA 链接 |

---

## 3. 隔离迁移与工程门禁验证证据

1. **Pre-`036` 隔离备份恢复演练**（`qcw_t203_pre` → `qcw_t203_restore`，35 个既有迁移 `001`–`035`）：
   - 命令：`SOURCE_DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_t203_pre" RESTORE_DATABASE_NAME="qcw_t203_restore" npm run ops:backup-verify`
   - 结果：`ok: true`、`migrations_verified: 35`、`immutable_triggers_verified: 5`、`invalid_constraints: 0`、`corrupt_backup_rejected: true`、`all_assertions_passed: true`
   - `dump_bytes: 912504`
   - `dump_sha256: b67fccf4b696f7e9238d3c4bbb906c301f9927ca4d738b593cccda87806cfd1b`
   - `manifest_sha256: 78d2769dc58b202e56336996d3e921d966d114fd560964e0426220884e903da1`
   - `rpo_seconds: 0`、`rto_ms: 826`（`1s`）
2. **空库全量迁移与关系用例复验**（`qcw_t203_empty`，用完已清理）：
   - `DATABASE_URL="postgres://jianouyang@127.0.0.1:5432/qcw_t203_empty" node scripts/migrate.mjs`：`001_initial.sql` – `036_website_cms_seo_and_funnel.sql` 全部应用成功。
   - `psql -X -v ON_ERROR_STOP=1 -f docs/contracts/verify.sql`：通过（`BEGIN / DO / ROLLBACK`）。
3. **本机沙盒已通过门禁**：
   - `npm run check`（`tsc --noEmit`）：**0 errors**
   - `npm run check:i18n`：**104 fixed keys (en-US/zh-CN complete, 0 placeholder mismatches, 16 SEO routes paired)**
   - `tests/pkg5-wave29-website-cms-seo.test.mts`（`TEST_DATABASE_URL=postgres://jianouyang@127.0.0.1:5432/qcw_test`）：**3/3 PASS（0 fail, 0 skipped）**
   - `npm run test:integration`（同库全量回归）：**214 项非 PaddleOCR 集成测试全绿**（含 `pkg1`–`pkg5` Waves 1–29、`workflow.test.mts`、`admin-workbench.test.mts`、`round5-payments-ocr.test.mts` 全部 20 项支付场景）
   - `QCW_DEMO=0 npx next build`：**Next.js 16.4.5 (Turbopack) 构建成功**
4. **受限环境透明说明（待宿主机补跑与独立复审）**：
   - 沙盒内 `/usr/bin/python3` 无法读取宿主机用户态 `site-packages`（`PyYAML` 与 `rapidocr_onnxruntime`/`pypdfium2`），因此以下两类依赖宿主机 Python 环境的门禁尚未在本沙盒通过，交接后须在宿主机终端复跑确认：
     1. `python3 docs/contracts/check.py` 与 `python3 tests/contract-check.test.py`
     2. `tests/round5-payments-ocr.test.mts` 中调用 `scripts/ocr_engine.py` 的 13 项 PaddleOCR 历史子测（Wave 29 未触碰任何 OCR 代码）
   - 本轮派发的云端只读复审子代理无法挂载 Mac 本机 `Connected Folders`，未完成独立本地复审；已由本轮接手 Agent 完成全量代码与权限/请求头/受保护文件核验（`001`–`035`、`docs/contracts/*`、权威指令 SHA-256 零改动），建议在宿主机或推送前补跑一次独立本地只读 Reviewer 终审。

---

## 4. 回滚边界与后续衔接

- **回滚边界**：未推送远端前以本次本地提交与交接快照 `e89cebf` / Wave 28 基线 `c7949f3` 为边界；线上 CMS 已发布页面支持通过不可变历史快照一键生成新回滚版本，或经入链检查后安全归档。
- **后续衔接任务**：
  - `PKG-5` 收官：`TASK-202`（咨询与结构化报价前半段）
  - `PKG-6` 开启：`TASK-204`（交易域与客户档案）
  - `L04` 全部 67 项正式生产门禁保持 `未验收` / `PRODUCTION_NOT_READY`。

---

## 5. 宿主机补跑验证与独立只读终审补充记录

- **宿主机补充修复（Nit 闭环）**：
  - `app/page.tsx`：补充 `ctaHref` 助手，确保中文首页下 `/orders/new` 等认证/门户路径不被错误加上 `/zh` 前缀；
  - `app/public-site.tsx`：清理 `PublicPricing` 中未使用的重复 `/public/cms/page?path=/catalog` 查询；
  - `app/[...page]/page.tsx`：将已发布 CMS 标题与描述注入 `buildPageJsonLd`（JSON-LD）；
  - `packages/core/website-cms.ts`：`getPublicCmsPage` 对 `public_retired_routes` 统一返回 HTTP `410` 报错（避免无 `Location` 头的 `301` JSON 响应）；
  - `packages/core/website-cms-seed.ts`：`insert into cms_pages ... on conflict (slug) do nothing returning id` 并发幂等保护；
  - `tests/pkg3-wave17-i18n-platform.test.mts`：补齐 `I03` 用例中 `await sitemap()`（修复 Wave 29 异步 `sitemap` 回归）。
- **宿主机全量门禁结果**：`npm run check`（0 错）、`npm run check:i18n`（104 固定键 / 16 组 SEO 路由对）、`python3 docs/contracts/check.py`（264 任务 / E1–E654 / 121 PAGE / 67 门禁）、`python3 tests/contract-check.test.py`（16/16）、完整 `npm run test:integration`（**233/233 PASS，0 fail / 0 skip**，含全部 13 项 PaddleOCR 子用例）及 `QCW_DEMO=0 npx next build`（Next.js 16.4.5）全部通过。
- **宿主机独立只读审计链**：初审 `0fca65b5-346f-494d-b2b1-3a986664a259` 确认 Wave 29 核心与前端修复通过并指出 Nit → 复审 `f00e04b5-7ea4-4055-a5d9-7b56e7a3580a` 确认 Wave 29 Nit 与 `pkg3-wave17` 全部通过 → 终审 `9dd2f8c9-4679-4358-b37f-19e59e6e6cea` 签发 **`VERDICT: PASS`**（0 P0 / 0 P1 / 0 P2）。
