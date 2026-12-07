# PKG-11 Wave 80（TASK-241 · E635–E640 · 核心业务生命周期、第三方集成及跨领域专项综合验收）核验证据

- **任务编号**: `TASK-241`（`PKG-11 Wave 80 · E635–E640`）
- **候选基线 SHA**: `418ce2037aee841fd2e4ee30f4e71e01280f8975`（`418ce20`）
- **权威依据**: `01–116` §00 / §53 / §59 / §65 / §73 / §75、`AI24` / `Z06` / `R12` / `AT-58` / `T123`、K03 归口 25 项独立门禁
- **诚实签收边界**:
  - 本轮在候选 SHA `418ce20` 上完成全部 **25 项 K03 门禁**逐项独立复核与跨领域集成验证（零新增 SQL 迁移，复用 `001`–`084`）。
  - **22 项软件/适配器/数据库/隔离恢复门禁**：全部拥有前置独立审核 `PASS`（0 P0/0 P1/0 P2）与跨波次端到端回归（`tests/pkg11-wave80-cross-domain-acceptance-241.test.mts` `T80-1`–`T80-5`），随本轮独立审查与完整 5 阶段 `scripts/gate.sh` 统一验真。
  - **3 项依赖真实外部凭证/人工双语评测的门禁**（严格诚实单列，不以人工兜底冒充自动真实通过，不提前篡改 `## L04`）：
    1. `AI_TRANSLATION_LIVE_VERIFIED`（必需真实 AI 供应商线上 API 密钥联调与真实返回核验；当前 `manual_only` 人工兜底与加密密钥/预算/回退适配器已验，线上真实 AI 联调待接入真实凭证）
    2. `AI_PROFESSIONAL_TRANSLATION_QUALITY_VERIFIED`（术语库/评估引擎与人工兜底流程已验；真实专业服装双语评测集与真实 LLM 输出质量评分待真实 AI 联调与专业译审签字）
    3. `WHATSAPP_CHANNEL_LIVE_VERIFIED`（条件可选渠道：官方 Cloud API 适配器/HMAC 验签/加密/频控/退订抑制已于 `WHATSAPP_ADAPTER_VERIFIED` 核验；未配置真实 Meta 凭证前保持 `disabled` 且不阻断站内 + 邮件主渠道）
  - 因此本轮复核与门禁通过后，`TASK-241` 台账将诚实记为 **`待联调`**（按 `AGENTS.md §5.3` 允许下游 `TASK-242` 官网转化/全站 UX/PDF 复验继续推进；`## L04` 保持 `未验收`，待真实 AI/条件 WhatsApp 联调补齐后再由最终独立 Reviewer 签收）。

## 1. TASK-241 归口 25 项 K03 门禁逐项独立复核表（不以汇总覆盖单项）

| # | K03 门禁名称 | 原始用例 / 规格 | 软件与隔离适配证据（上游独立审查 + 本轮 `T80`） | 当前分类状态 |
|---|---|---|---|---|
| 1 | `ADDRESS_REGION_INTEGRATION_VERIFIED` | `REG02–06, REG09, REG12–15` | `TASK-181`/`182`/`222`/`223`/`225` 独立审过 + `T80-1` 实测中国权威区划→地址簿不可变快照→运费绑定 | 软件与隔离已核验 |
| 2 | `AI_PROFESSIONAL_TRANSLATION_QUALITY_VERIFIED` | `AI11–15, AI22` | `TASK-192`/`209B`/`212`/`218`/`219`/`231`/`232` 术语与评估框架已验 + `T80-2` | **待真实 AI + 双语译审联调**（人工兜底已验） |
| 3 | `AI_PROVIDER_ADAPTER_VERIFIED` | `AI01–05, AI16, AI20` | `TASK-191`/`192`/`238` 加密密钥/预算/Worker 分池已验 + `T80-2` 零密钥泄漏与非绿诚实态 | 软件与隔离已核验 |
| 4 | `AI_TRANSLATION_LIVE_VERIFIED` | `AI11–15, AI24` | 适配器与 `manual_only` 降级已验；真实 AI 供应商线上凭证未配置，监控诚实非 `operational`（`T80-2`） | **待真实 AI 供应商凭证联调** |
| 5 | `AI_USAGE_SECURITY_RECOVERY_VERIFIED` | `AI17–21, AI23, AI24` | `TASK-191`/`233`/`236`/`239` 预算/隐私清理/防复活水位/成本核算已验 + `T80-2`/`T80-4` | 软件与隔离已核验 |
| 6 | `BILLING_NOTIFICATION_VERIFIED` | `BILL-01, BILL-02, NTF-01, NTF-02, F04` | `TASK-229`/`229B`/`230`/`231` 实付解锁/免登录限权链接/停发催促已验 + `T80-3`/`T80-5` | 软件与隔离已核验 |
| 7 | `COMMUNICATION_NOTIFICATION_VERIFIED` | `COM07–13, COM18–19` | `TASK-194`/`194B`/`231` 四端收件箱/主渠道站内+邮件/规则与公告已验 + `T80-3` | 软件与隔离已核验 |
| 8 | `COMMUNICATION_TRANSLATION_VERIFIED` | `I18N08, I18N09, I18N15, AI12, AI15` | `TASK-192`/`194`/`231`/`232` 双向翻译异步流/高风险确认/人工兜底已验 + `T80-2`/`T80-3` | 软件与隔离已核验（人工兜底）；自动段随 #4 |
| 9 | `CUSTOMER_PRIVACY_LIFECYCLE_VERIFIED` | `F02, F08, AI21` | `TASK-233`/`236` 关户义务核验/脱敏导出/10 类墓碑防复活已验 + `T80-4` | 软件与隔离已核验 |
| 10 | `CUSTOMER_RECEIVING_IDENTITY_VERIFIED` | `F06, F07` | `TASK-167`/`168`/`207`/`233` 永久专属收件码不可变与换绑保归属已验 + `T80-4` | 软件与隔离已核验 |
| 11 | `FULFILLMENT_VERIFIED` | `WH-01–03, ADR-01–02, FRT-01–03, SHP-01–04, STG-01–04, F05, R07` | `TASK-211`/`210`/`212`/`216B`/`224`/`225`/`226`/`228B`/`229B` 全链已验 + `T80-5` | 软件与隔离已核验 |
| 12 | `MERCHANT_ACCOUNT_LIFECYCLE_VERIFIED` | `F03, F04` | `TASK-178`/`207A`/`229`/`234` 多商户实例/原商户退款/隔离守恒已验 + `T80-4`/`T80-5` | 软件与隔离已核验 |
| 13 | `MOBILE_ROLE_ADDRESS_SIMPLIFICATION_VERIFIED` | `COM01–06, COM18–19` | `TASK-180`/`181`/`214`/`214B`/`222`/`232` 手机端按权/撤权/仓域/PC 交接已验 + `T80-3` | 软件与隔离已核验 |
| 14 | `MULTILINGUAL_TRANSLATION_FILL_VERIFIED` | `AI06–10, AI18, AI24` | `TASK-192`/`193`/`195`/`196`/`203`/`218`/`231`/`232` 固定键 `503` + 动态译文工作流已验 + `T80-2` | 软件与隔离已核验 |
| 15 | `PHYSICAL_SAMPLING_COVERAGE_VERIFIED` | `F05, R11` | `TASK-205`/`208`/`210`/`211`/`216`/`226`/`227`/`234` 50 申报/47 实收未检不假合格已验 + `T80-5` | 软件与隔离已核验 |
| 16 | `PROFESSIONAL_BILINGUAL_KNOWLEDGE_VERIFIED` | `I18N06–07, I18N16–17, I18N19, AI11, AI22` | `TASK-192`/`193`/`195`/`196`/`218` 服装知识库/术语/动态测量模板双语闭环已验 + `T80-2` | 软件与隔离已核验 |
| 17 | `REGION_FREIGHT_VERSION_SAFETY_VERIFIED` | `REG07–14, REG16` | `TASK-181`/`222`/`223`/`224`/`225`/`236` 版本化运费/历史快照/防复活与禁直邮国际已验 + `T80-1` | 软件与隔离已核验 |
| 18 | `REGION_MASTER_DATA_VERIFIED` | `REG01–03, REG10–11, REG13, REG15–16` | `TASK-181`/`236` 权威中国区划主数据导入/版本/恢复已验 + `T80-1` | 软件与隔离已核验 |
| 19 | `REPORT_LANGUAGE_VARIANTS_VERIFIED` | `I18N10–14, AI14` | `TASK-217`/`218`/`219`/`220`/`221` 同冻结事实多语种独立 QA/发布/补语种已验 + `T80-5` | 软件与隔离已核验 |
| 20 | `REPORT_VERIFIED` | `RP-01..05, AI14, CAP12` | `TASK-215`/`216B`/`217`/`218`/`219`/`220`/`221`/`228B` 非破坏标注/同源 PDF/独立 QA/验真已验 + `T80-5` | 软件与隔离已核验 |
| 21 | `STAFF_ACCOUNT_LIFECYCLE_VERIFIED` | `§94.2` | `TASK-178`/`179`/`180`/`180A`/`183`/`236` 员工入离职/撤权/末位 Owner 保护/防复活已验 + `T80-4` | 软件与隔离已核验 |
| 22 | `SUPPORT_WORKBENCH_VERIFIED` | `COM01–22, AI12, F01` | `TASK-232`/`209B`/`221`/`229`/`231`/`236` 三栏客服/内部备注隔离/真实复测退款联动已验 + `T80-3` | 软件与隔离已核验 |
| 23 | `WAREHOUSE_MASTER_DATA_VERIFIED` | `WH-01..03, LBL-01..02` | `TASK-181`/`182`/`183`/`210`/`211`/`216`/`235` 自营仓/库位/七类标签/28 域配置一致性已验 + `T80-1`/`T80-4` | 软件与隔离已核验 |
| 24 | `WHATSAPP_ADAPTER_VERIFIED` | `COM01–22`（适配层） | `TASK-231`/`232`/`236` Cloud API 适配/HMAC-SHA256 验签/加密号码/24h 窗与撤回抑制已验 + `T80-3` | 软件与隔离已核验 |
| 25 | `WHATSAPP_CHANNEL_LIVE_VERIFIED` | `COM01–22`（线上条件渠道） | 未验证保持 `disabled`，不阻断站内+邮件主渠道（`T80-3`）；真实 Meta 商业号与模板待外部凭证联调 | **条件可选 · 待真实 WhatsApp 凭证联调** |

## 2. 本轮跨领域自动化验证证据
- 测试文件：`tests/pkg11-wave80-cross-domain-acceptance-241.test.mts`（`T80-1`–`T80-5`，已注册 `package.json` `test:integration`）
- 重点验证：
  - `T80-1`：中国权威区划 + 客户地址簿不可变区划绑定 + 五模式运费（禁 `international_direct`）+ 仓库仓域列表。
  - `T80-2`：双语启用边界（`en-US`/`zh-CN`、`503` 固定键全覆盖）、AI 概览零密钥泄漏、知识库权限隔离、监控对未联调 `ai_translation` 严守非 `operational`。
  - `T80-3`：站内+邮件主渠道就绪、未验证 WhatsApp 保持 `disabled`、客服工作台与移动端按权能力及客户 `403` 隔离。
  - `T80-4`：客户永久收件码不可变、S12 全 28 域真实库探针与零密文泄漏、隐私请求隔离与管理员端点 `403` 防护。
  - `T80-5`：六维守恒对账全维扫描、运营总览/经营分析与 `TASK-197B` 商业审批归口一致，以及 `TASK-241` 25 项 K03 门禁 `22 + 3` 诚实分类核对。

## 3. 独立只读审查与完整 5 阶段 `scripts/gate.sh` 实测证据
- **独立只读审查**（`research` 代理 `1cdbe0b2-715a-4d87-9169-a6e7f6ca868e`）：
  - Round 1：`VERDICT: FAIL | 0 P0 / 3 P1 / 3 P2`（修正 `international_direct`、`ai/overview`、`whatsapp_health` 与 `active_bin_count` 的静默/条件断言为严格无条件断言，并同步 `## K03` 行 #6/#7/#8/#11 原始编号）
  - Round 2 复审：**`VERDICT: PASS | 0 P0 / 0 P1 / 0 P2`**（4 向比对 25/25 门禁一致、22+3 诚实分层、`## L04` 及全部受保护边界零改动）
- **完整 5 阶段 `scripts/gate.sh`**：
  1. `scripts/gate.sh python-contracts`：**PASS**（`264` 任务、`E1–E654`、`121` 页、`147` 用例、`82` AT、`67` 门禁、`51` 交易操作、`contract-check.test.py` **16/16 OK**）
  2. `scripts/gate.sh node-checks`：**PASS**（`tsc --noEmit` 0 错误、`check:i18n` **503** 固定键完整）
  3. `scripts/gate.sh database`（空库 `qcw_gate_w80`）：**PASS**（`001`–`084` 顺序应用、`docs/contracts/verify.sql` 与全部核心不可变触发器通过；已清理临时库）
  4. `scripts/gate.sh build`：**PASS**（`QCW_DEMO=0 npx next build` 通过；已清理 `.next`）
  5. `scripts/gate.sh integration`（一次性隔离库）：**PASS**（**495/495 PASS**，含 `tests/pkg11-wave80-cross-domain-acceptance-241.test.mts` `T80-1`–`T80-5` 全部 5 组无条件断言）
