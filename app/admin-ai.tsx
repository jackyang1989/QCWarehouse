"use client";

import { useState } from "react";
import Link from "next/link";
import { translationPurposeLabel } from "./translation-comparison";
import { useLocale } from "./i18n-client";
import { Action, ErrorBlock, Form, Panel, request, RequestError, Select, stamp, Table, Tag, text, useLoad, type Row } from "./ui";
import { AI_PURPOSE_CODES } from "../packages/core/ai-contract";
import type { Actor } from "../packages/core/common";

const STATUS_TONE: Record<string, "green" | "blue" | "yellow" | "red" | "gray"> = {
  approved: "green",
  tested: "blue",
  draft: "yellow",
  disabled: "gray",
  archived: "gray",
};

const HEALTH_TONE: Record<string, "green" | "yellow" | "red" | "gray"> = {
  verified: "green",
  degraded: "yellow",
  unconfigured: "yellow",
  unknown: "gray",
  error: "red",
};

export function AdminAiDesk({ actor }: { actor: Actor }) {
  const { locale } = useLocale();
  const copy = (en: string, zh: string) => locale === "zh-CN" ? zh : en;
  const overview = useLoad("/staff/admin/ai/overview");
  const invocations = useLoad("/staff/admin/ai/invocations");
  const costLedger = useLoad("/staff/admin/ai/costs");
  const [billingNotice, setBillingNotice] = useState<string | null>(null);
  const canReviewCosts = actor.kind === "staff" && (actor.roles.includes("super_admin") || actor.roles.includes("finance"));
  const promptsLoad = useLoad("/staff/admin/ai/prompts");
  const routesLoad = useLoad("/staff/admin/ai/routes");
  const glossaryLoad = useLoad("/staff/admin/ai/glossary");
  const evalsLoad = useLoad("/staff/admin/ai/evals");

  const [tab, setTab] = useState<
    "overview" | "instances" | "models" | "routes" | "prompts" | "glossary" | "evals" | "budgets" | "invocations" | "costs"
  >("overview");
  const [selectedInstanceId, setSelectedInstanceId] = useState<string>("");
  const [selectedModelId, setSelectedModelId] = useState<string>("");
  const [routePurpose, setRoutePurpose] = useState<string>(AI_PURPOSE_CODES[0]);
  const [qaRunId, setQaRunId] = useState<string>("");
  const [evaluationPurpose, setEvaluationPurpose] = useState<string>("REPORT_TEXT_LOCALIZE");
  const [banner, setBanner] = useState<string | null>(null);
  const [secretFormVersion, setSecretFormVersion] = useState(0);
  const [budgetScope, setBudgetScope] = useState("global");
  const [budgetTarget, setBudgetTarget] = useState("");
  const [budgetPeriod, setBudgetPeriod] = useState("daily");

  const d = overview.data as Record<string, any> | undefined;
  const instances = (d?.instances ?? []) as Row[];
  const models = (d?.models ?? []) as Row[];
  const secrets = (d?.secrets ?? []) as Row[];
  const policies = (d?.budget_policies ?? []) as Row[];
  const promptRows = ((promptsLoad.data as { prompts?: Row[] } | undefined)?.prompts ?? []) as Row[];
  const routeRows = ((routesLoad.data as { routes?: Row[] } | undefined)?.routes ?? []) as Row[];
  const glossaryRows = ((glossaryLoad.data as { terms?: Row[] } | undefined)?.terms ?? []) as Row[];
  const evalRunRows = ((evalsLoad.data as { eval_runs?: Row[] } | undefined)?.eval_runs ?? []) as Row[];
  const evalCases = ((evalsLoad.data as { eval_cases?: Row[] } | undefined)?.eval_cases ?? []) as Row[];
  const selectedEvaluation = evalRunRows.find(r => r.id === qaRunId);
  const activeInstanceId = selectedInstanceId || String(instances[0]?.id ?? "");
  const activeSecrets = secrets.filter(r => String(r.instance_id) === activeInstanceId);
  const activeModelId = selectedModelId || String(models[0]?.id ?? "");
  const isSuperAdmin = actor.kind === "staff" && actor.roles.includes("super_admin");
  const providerLabel = (adapter: string) => adapter === "openai_official" ? copy("OpenAI", "OpenAI 官方") : copy("OpenAI-compatible", "OpenAI 兼容服务");
  const environmentLabel = (environment: string) => environment === "production" ? copy("Production", "生产") : copy("Test", "测试");
  const protocolLabel = (protocol: string) => protocol === "openai_responses" ? copy("Responses API", "响应接口") : copy("Chat Completions", "聊天补全接口");

  const instanceChoices = instances.map(r => ({ id: String(r.id), label: `${r.display_name} · ${environmentLabel(String(r.environment))}` }));
  const instanceName = (id: string) => String(instances.find(r => r.id === id)?.display_name ?? "—");
  const modelChoices = models.map(r => ({ id: String(r.id), label: `${r.requested_model_id} · ${instanceName(r.instance_id)}` }));
  const purposeLabel = (code: string) => translationPurposeLabel(code, locale);
  const budgetScopes: Record<string, string> = {
    global:copy("Global","全局"), instance:copy("Provider instance","供应商实例"), purpose:copy("Use case","业务用途"),
  };
  const budgetPeriods: Record<string, string> = {daily:copy("Daily","日"),monthly:copy("Monthly","月")};
  const budgetScopeKey = budgetScope === "global" ? "global" : budgetTarget;
  const currentBudget = policies.find(row => row.scope_type === budgetScope &&
    row.scope_key === budgetScopeKey && row.period_type === budgetPeriod);
  const budgetTargetLabel = (scope: unknown, key: unknown) => scope === "global" && key === "global"
    ? budgetScopes.global : scope === "instance" ? instanceName(String(key))
      : scope === "purpose" ? purposeLabel(String(key)) : String(key);
  const statusLabels: Record<string, [string, string]> = {
    approved: ["Approved", "已审核"], tested: ["Tested", "已测试"], draft: ["Draft", "草稿"],
    disabled: ["Disabled", "已停用"], archived: ["Archived", "已归档"], published: ["Published", "已发布"],
    deprecated: ["Deprecated", "已弃用"], rolled_back: ["Rolled back", "已回滚"],
    passed: ["Passed", "通过"], failed: ["Failed", "失败"], rejected: ["Rejected", "已驳回"],
    pending_human_qa: ["Awaiting independent review", "待独立审核"],
    verified: ["Verified", "已验证"], degraded: ["Degraded", "异常"],
    error: ["Failed", "失败"], unconfigured: ["Unconfigured", "待配置"], unknown: ["Unknown", "未知"],
    active: ["Active", "生效中"], superseded: ["Superseded", "已替换"], revoked: ["Revoked", "已撤销"],
    succeeded: ["Succeeded", "已成功"], timeout_unknown: ["Timed out, outcome unknown", "超时待核"],
    refused: ["Refused", "已拒绝"], truncated: ["Truncated", "结果截断"],
    invalid_output: ["Invalid output", "输出无效"], budget_blocked: ["Blocked by budget", "预算拦截"],
  };
  const stateLabel = (value: unknown) => {
    const labels = statusLabels[String(value)];
    return labels ? copy(...labels) : copy("Unknown", "未知");
  };
  const credentialLabels: Record<string, [string, string]> = {
    api_key: ["API key", "API 密钥"], organization_header: ["Organization header", "组织请求头"],
    project_header: ["Project header", "项目请求头"],
  };

  function reloadAll() {
    overview.reload();
    invocations.reload();
    costLedger.reload();
    promptsLoad.reload();
    routesLoad.reload();
    glossaryLoad.reload();
    evalsLoad.reload();
  }

  return (
    <div className="stack">
      <Panel
        title={copy("AI and translation", "AI 与翻译服务")}
        subtitle={copy("Configure providers, translation routing and spending controls.", "配置供应商、翻译用途和费用控制。")}
      >
        <div className="row flexwrap" style={{ gap: 8 }}>
          {([
            ["overview", copy("Overview", "总览")],
            ["instances", copy("Providers", "供应商实例")],
            ["models", copy("Models and rates", "模型与费率")],
            ["routes", copy("Routing", "用途路由")],
            ["prompts", copy("Prompts", "提示词版本")],
            ["glossary", copy("Glossary", "专业术语")],
            ["evals", copy("Evaluations", "双语评测")],
            ["budgets", copy("Budgets", "预算与成本策略")],
            ["invocations", copy("Audit log", "调用审计日志")],
            ["costs", copy("Cost reconciliation", "费用归集与对账")],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`button sm${tab === key ? " primary" : ""}`}
              onClick={() => setTab(key)}
            >
              {label}
            </button>
          ))}
          <Link className="button sm" href="/admin/translations">
            {copy("Translation and review →", "翻译与审核 →")}
          </Link>
        </div>
        {banner && <div className="line-note" style={{ marginTop: 10 }}>{banner}</div>}
      </Panel>

      {overview.error && <ErrorBlock error={overview.error} />}
      {routesLoad.error && <ErrorBlock error={routesLoad.error} />}
      {promptsLoad.error && <ErrorBlock error={promptsLoad.error} />}
      {glossaryLoad.error && <ErrorBlock error={glossaryLoad.error} />}
      {evalsLoad.error && <ErrorBlock error={evalsLoad.error} />}

      {tab === "overview" && d && (
        <Panel title={copy("AI operations and spending", "AI 运行与资金健康总览")}>
          <div className="row flexwrap" style={{ gap: 10 }}>
            <Tag tone={d.configured_ready_production ? "green" : "yellow"}>
              {copy("Production provider:","生产实例：")} {d.configured_ready_production ? copy("Approved and ready","已批准就绪") : copy("Not ready (manual fallback)","未就绪（维持人工兜底）")}
            </Tag>
            <Tag tone="blue">{copy("Scope:","沙箱约束：")} {d.sandbox_rule==="language_translation_only" ? copy("Translation only","仅限翻译") : String(d.sandbox_rule??"—")}</Tag>
            <Tag tone="green">{copy("Manual translation:","人工翻译兜底：")} {d.manual_fallback_available ? copy("Available","始终可用") : copy("Disabled","停用")}</Tag>
            <Tag tone="gray">{copy("AI surcharge:","客户侧 AI 附加费：")} {d.no_customer_surcharge ? copy("Not permitted","禁止加收") : copy("Review required","异常")}</Tag>
          </div>
          {d.metrics && (
            <div className="row flexwrap" style={{ gap: 16, marginTop: 12 }}>
              <div><strong>{copy("Calls:","总调用：")} </strong>{d.metrics.total_calls}</div>
              <div><strong>{copy("Succeeded:","成功：")} </strong>{d.metrics.succeeded_calls}</div>
              <div><strong>{copy("Failed or blocked:","失败或拦截：")} </strong>{d.metrics.failed_calls}</div>
              <div><strong>{copy("Timeouts awaiting reconciliation:","超时未知待核：")} </strong>{d.metrics.unknown_timeout_calls}</div>
              <div><strong>{copy("Estimated cost (cents):","累计估算成本（分）：")} </strong>{d.metrics.estimated_cost_cents}</div>
              <div><strong>{copy("Reserved pending reconciliation (cents):","待核冻结预算（分）：")} </strong>{d.metrics.unknown_reserved_cents}</div>
            </div>
          )}
        </Panel>
      )}

      {tab === "instances" && (
        <>
          <Panel title={copy("Registered providers", "已注册供应商实例")}>
            <Table
              headers={[copy("Key", "标识"), copy("Name", "名称"), copy("Provider", "供应商"), copy("Protocol", "接口"), copy("Environment", "环境"), copy("Status", "状态"), copy("Connectivity", "连接状态"), copy("Actions", "操作")]}
              empty={copy("No providers configured. Manual translation is available.", "暂无供应商。可继续使用人工翻译。")}
              rows={instances.map((r) => [
                <code key="k">{String(r.instance_key)}</code>,
                String(r.display_name ?? ""),
                providerLabel(String(r.adapter_type)),
                protocolLabel(String(r.api_protocol)),
                <Tag key="e" tone={r.environment === "production" ? "blue" : "gray"}>{environmentLabel(String(r.environment))}</Tag>,
                <Tag key="s" tone={STATUS_TONE[String(r.status)] ?? "gray"}>{stateLabel(r.status)}</Tag>,
                <Tag key="h" tone={HEALTH_TONE[String(r.last_health_status)] ?? "gray"}>{stateLabel(r.last_health_status)}</Tag>,
                <div key="act" className="row flexwrap" style={{ gap: 6 }}>
                  <button type="button" className="button sm" onClick={() => setSelectedInstanceId(String(r.id))}>{copy("Configure", "配置此实例")}</button>
                  {isSuperAdmin && (
                    <>
                      <Action sm run={async () => { const res = await request(`/staff/admin/ai/instances/${r.id}/probe`, "POST", {}) as { probe: { summary: string } }; setBanner(res.probe.summary); reloadAll(); }}>{copy("Test connection", "测试连接")}</Action>
                      <Action sm run={async () => { await request(`/staff/admin/ai/instances/${r.id}/approve`, "POST", {}); setBanner("实例已通过 SoD 审批"); reloadAll(); }}>{copy("Approve provider", "审核实例")}</Action>
                      <Action sm run={async () => { await request(`/staff/admin/ai/instances/${r.id}/models/sync`, "POST", {}); setBanner("已完成模型列表同步尝试"); reloadAll(); }}>{copy("Fetch models", "获取模型")}</Action>
                    </>
                  )}
                </div>,
              ])}
            />
          </Panel>

          {isSuperAdmin && (
            <div className="grid cols2" style={{ alignItems: "start" }}>
              <Panel title={copy("Add a provider", "新增供应商实例")}>
                <Form
                  label={copy("Create draft", "创建实例草稿")}
                  run={async (fd) => {
                    const res = await request("/staff/admin/ai/instances", "POST", {
                      instance_key: text(fd, "instance_key"),
                      display_name: text(fd, "display_name"),
                      adapter_type: text(fd, "adapter_type") || "openai_official",
                      api_protocol: text(fd, "api_protocol") || "openai_chat_completions",
                      environment: text(fd, "environment") || "test",
                      base_url: text(fd, "base_url") || "https://api.openai.com/v1",
                      data_region_policy: text(fd, "data_region_policy"),
                      allowed_purposes: [...AI_PURPOSE_CODES],
                      requested_capabilities: ["language_translation_only"],
                      daily_budget_cents: Number(text(fd, "daily_budget_cents") || 500),
                      monthly_budget_cents: Number(text(fd, "monthly_budget_cents") || 5000),
                    }) as { instance: { id: string } };
                    setSelectedInstanceId(res.instance.id);
                    setBanner(copy("Draft created. Add a credential, test the connection and request independent approval.", "草稿已创建。请配置凭证、测试连接，并由另一管理员审核。"));
                    reloadAll();
                  }}
                >
                  <label>{copy("Instance key", "实例标识")}<input name="instance_key" required placeholder="openai-test-1" /></label>
                  <label>{copy("Name", "名称")}<input name="display_name" required /></label>
                  <label>{copy("Provider", "供应商类型")}
                    <select name="adapter_type" defaultValue="openai_official">
                      <option value="openai_official">{providerLabel("openai_official")}</option>
                      <option value="openai_compatible">{providerLabel("openai_compatible")}</option>
                    </select>
                  </label>
                  <label>{copy("Protocol", "接口协议")}
                    <select name="api_protocol" defaultValue="openai_chat_completions">
                      <option value="openai_chat_completions">{protocolLabel("openai_chat_completions")}</option>
                      <option value="openai_responses">{protocolLabel("openai_responses")}</option>
                    </select>
                  </label>
                  <label>{copy("Environment", "运行环境")}
                    <select name="environment" defaultValue="test">
                      <option value="test">{environmentLabel("test")}</option>
                      <option value="production">{environmentLabel("production")}</option>
                    </select>
                  </label>
                  <label>{copy("HTTPS endpoint", "HTTPS 接口地址")}<input name="base_url" required defaultValue="https://api.openai.com/v1" /></label>
                  <label>{copy("Data handling policy", "数据处理政策")}<input name="data_region_policy" required placeholder={copy("Region and verified retention terms", "填写处理地域和已核实的数据保留条款")} /></label>
                  <div className="grid cols2">
                    <label>{copy("Daily budget (¢)", "日预算上限（分）")}<input name="daily_budget_cents" type="number" defaultValue={500} /></label>
                    <label>{copy("Monthly budget (¢)", "月预算上限（分）")}<input name="monthly_budget_cents" type="number" defaultValue={5000} /></label>
                  </div>
                </Form>
              </Panel>

              <Panel title={copy("Provider credentials", "供应商凭证")}>
                <Form
                  key={`${activeInstanceId}:${secretFormVersion}`}
                  label={copy("Save or rotate credential", "保存或轮换凭证")}
                  submitDisabled={!instances.some(r => String(r.id) === activeInstanceId)}
                  run={async (fd) => {
                    const id = text(fd, "instance_id");
                    await request(`/staff/admin/ai/instances/${id}/secrets`, "POST", {
                      secret_name: text(fd, "secret_name") || "api_key",
                      secret_value: text(fd, "secret_value"),
                    });
                    setBanner(copy("Credential saved. Test the connection again before use.", "凭证已保存，请重新测试连接。"));
                    setSecretFormVersion(version => version + 1);
                    reloadAll();
                  }}
                >
                  <label>{copy("Provider instance", "目标实例")}
                    <select name="instance_id" required value={activeInstanceId} onChange={e => setSelectedInstanceId(e.target.value)}>
                      <option value="">{copy("Create a provider first", "请先创建实例")}</option>
                      {instances.map(r => <option key={r.id} value={r.id}>{r.display_name} · {environmentLabel(String(r.environment))}</option>)}
                    </select>
                  </label>
                  <label>{copy("Credential type", "凭证类型")}
                    <select name="secret_name" defaultValue="api_key">
                      <option value="api_key">{copy("API key", "API 密钥")}</option>
                      <option value="organization_header">{copy("Organization header", "组织请求头")}</option>
                      <option value="project_header">{copy("Project header", "项目请求头")}</option>
                    </select>
                  </label>
                  <label>{copy("Credential value", "凭证值")}<input name="secret_value" type="password" required autoComplete="off" /></label>
                </Form>
                <Table
                  headers={locale === "zh-CN" ? ["凭证", "版本", "掩码", "状态"] : ["Credential", "Version", "Masked value", "Status"]}
                  empty={copy("No credentials configured for this instance.", "此实例暂无已配置凭证。")}
                  rows={activeSecrets.map((r) => [
                    copy(...(credentialLabels[String(r.secret_name)] ?? ["Unknown", "未知凭证"])),
                    `v${r.version}`,
                    <code key="m">{String(r.masked_preview ?? "")}</code>,
                    <Tag key="st" tone={r.status === "active" ? "green" : "gray"}>{stateLabel(r.status)}</Tag>,
                  ])}
                />
              </Panel>
            </div>
          )}
        </>
      )}

      {tab === "models" && (
        <>
          <Panel title={copy("Models and translation probes", "模型目录与合成句结构化实测")}>
            <Table
              headers={[copy("Requested model ID","请求模型 ID"),copy("Observed snapshot","实际快照"),copy("Discovery","来源"),copy("Test","测试"),copy("Approval","审批"),copy("Actions","操作")]}
              empty={copy("No models have been registered.", "暂无已注册模型")}
              rows={models.map((r) => [
                <code key="rm">{String(r.requested_model_id)}</code>,
                <code key="om">{String(r.observed_model_snapshot ?? copy("Not observed","未知"))}</code>,
                r.source_discovery==="manual" ? copy("Registered manually","手工登记") :
                  r.source_discovery==="provider_list" ? copy("Provider listing","供应商模型目录") : String(r.source_discovery??"—"),
                <Tag key="ts" tone={r.last_test_status === "passed" ? "green" : r.last_test_status === "failed" ? "red" : "gray"}>{stateLabel(r.last_test_status)}</Tag>,
                <Tag key="ap" tone={r.approved ? "green" : "yellow"}>{r.approved ? copy("Approved","已批准") : copy("Not approved","未批准")}</Tag>,
                <div key="act" className="row flexwrap" style={{ gap: 6 }}>
                  <button type="button" className="button sm" onClick={() => setSelectedModelId(String(r.id))}>{copy("Configure", "配置此实例")}</button>
                  {isSuperAdmin && (
                    <>
                      <Action sm run={async () => { const res = await request(`/staff/admin/ai/models/${r.id}/test`, "POST", { target_locale: "zh-CN" }) as { ok: boolean }; setBanner(res.ok ? "合成句结构化翻译测试通过" : "合成测试未通过，请查调用日志"); reloadAll(); }}>{copy("Test on synthetic text", "合成测试")}</Action>
                      <Action sm run={async () => { await request(`/staff/admin/ai/models/${r.id}/approve`, "POST", {}); setBanner("模型已通过 SoD 审批"); reloadAll(); }}>{copy("Approve model", "审批模型")}</Action>
                    </>
                  )}
                </div>,
              ])}
            />
          </Panel>
          {isSuperAdmin && (
            <div className="grid cols2" style={{ alignItems: "start" }}>
              <Panel title={copy("Register a provider model", "手工登记精确模型 ID")}>
                <Form
                  label={copy("Register model", "登记模型")}
                  run={async (fd) => {
                    const id = text(fd, "instance_id");
                    const res = await request(`/staff/admin/ai/instances/${id}/models`, "POST", {
                      requested_model_id: text(fd, "requested_model_id"),
                      supports_structured_output: text(fd, "supports_structured_output") === "1",
                    }) as { model: { id: string } };
                    setSelectedModelId(res.model.id);
                    setBanner(copy("Model registered.", "已手动登记模型"));
                    reloadAll();
                  }}
                >
                  <Select key={activeInstanceId} label={copy("Provider instance", "供应商实例")} name="instance_id" choices={instanceChoices} value={activeInstanceId} />
                  <label>{copy("Provider model ID", "供应商模型标识")}<input name="requested_model_id" required /></label>
                  <label>{copy("Structured output", "结构化输出")}
                    <select name="supports_structured_output" defaultValue="1">
                      <option value="1">{copy("Supports strict JSON Schema", "支持 strict json_schema")}</option>
                      <option value="0">{copy("JSON object or text", "仅 json_object / 文本")}</option>
                    </select>
                  </label>
                </Form>
              </Panel>
              <Panel title={copy("Create a rate version", "追加不可变费率版本 (micros/1k tokens)")}>
                <Form
                  label={copy("Save rate version", "追加费率版本")}
                  run={async (fd) => {
                    const mid = text(fd, "model_id") || activeModelId;
                    await request(`/staff/admin/ai/models/${mid}/rates`, "POST", {
                      currency: "USD",
                      input_micros_per_1k_tokens: Number(text(fd, "input_micros") || 150),
                      output_micros_per_1k_tokens: Number(text(fd, "output_micros") || 600),
                      rate_source: text(fd, "rate_source") || "official_schedule",
                    });
                    setBanner(copy("New rate version saved.", "已追加不可变费率新版本"));
                    reloadAll();
                  }}
                >
                  <Select key={activeModelId} label={copy("Model", "模型")} name="model_id" choices={modelChoices} value={activeModelId} />
                  <label>{copy("Input rate in micros per 1,000 tokens", "输入单价(micros/1k)")} <input name="input_micros" type="number" defaultValue={150} /></label>
                  <label>{copy("Output rate in micros per 1,000 tokens", "输出单价(micros/1k)")} <input name="output_micros" type="number" defaultValue={600} /></label>
                  <label>{copy("Rate source", "费率来源")}
                    <select name="rate_source" defaultValue="official_schedule">
                      <option value="official_schedule">official_schedule</option>
                      <option value="contract_rate">contract_rate</option>
                      <option value="unknown">unknown</option>
                    </select>
                  </label>
                </Form>
              </Panel>
            </div>
          )}
        </>
      )}

      {tab === "routes" && (
        <div className="stack">
          <Panel title={copy("Model routing by translation purpose", "9 大业务用途主备模型路由与生效版本")}>
            <Table
              headers={["用途代码", "版本", "自动开启", "高风险确认", "主实例/模型", "备用实例/模型", "状态", "操作"]}
              empty={copy("No routes are published. Manual translation remains available.", "暂未发布任何用途路由（所有页面均保持手工路径或人工译文兜底）")}
              rows={routeRows.map((r) => [
                <span key="pc">{purposeLabel(String(r.purpose_code))}</span>,
                `v${r.version}`,
                r.auto_enabled ? "开启" : "关闭",
                r.requires_human_confirmation ? "必须人工确认" : "低风险可配",
                <span key="pm">{String(r.primary_instance_key)} / <code>{String(r.primary_model_key)}</code></span>,
                r.fallback_instance_key ? `${String(r.fallback_instance_key)} / ${String(r.fallback_model_key)}` : "无备用",
                <Tag key="st" tone={r.status === "published" ? "green" : r.status === "draft" ? "yellow" : "gray"}>{String(r.status)}</Tag>,
                <div key="act" className="row flexwrap" style={{ gap: 6 }}>
                  {isSuperAdmin && r.status === "draft" && (
                    <Action sm run={async () => { await request(`/staff/admin/ai/routes/${r.id}/publish`, "POST", {}); setBanner("路由已发布生效"); reloadAll(); }}>{copy("Publish", "发布")}</Action>
                  )}
                  {isSuperAdmin && (r.status === "deprecated" || r.status === "rolled_back") && (
                    <Action sm run={async () => { await request(`/staff/admin/ai/routes/${r.id}/rollback`, "POST", {}); setBanner("已回滚至该路由配置并生成新版本号"); reloadAll(); }}>{copy("Restore this version", "回滚至此版")}</Action>
                  )}
                </div>,
              ])}
            />
          </Panel>

          {isSuperAdmin && (
            <div className="grid cols2" style={{ alignItems: "start" }}>
              <Panel title={copy("Create a routing draft", "新建业务用途路由草稿（需另一管理员 SoD 发布）")}>
                <Form
                  label={copy("Create routing draft", "创建路由草稿")}
                  run={async (fd) => {
                    const purposeCode = text(fd, "purpose_code");
                    const primaryModel = models.find(r => r.id === text(fd, "primary_model_id"));
                    const fallbackModel = models.find(r => r.id === text(fd, "fallback_model_id"));
                    if (!primaryModel) return;
                    const reqConfirm = text(fd, "requires_human_confirmation") === "1";
                    await request("/staff/admin/ai/routes", "POST", {
                      purpose_code: purposeCode,
                      primary_instance_id: primaryModel.instance_id,
                      primary_model_id: primaryModel.id,
                      fallback_instance_id: fallbackModel?.instance_id ?? null,
                      fallback_model_id: fallbackModel?.id ?? null,
                      prompt_version_id: text(fd, "prompt_version_id"),
                      requires_human_confirmation: reqConfirm,
                      high_risk_purpose: reqConfirm,
                      auto_enabled: text(fd, "auto_enabled") === "1",
                    });
                    setBanner("已创建用途路由草稿（高风险用途发布前须通过零事实错误双语评测与人工 QA）");
                    reloadAll();
                  }}
                >
                  <label>{copy("Use case", "业务用途")}
                    <select name="purpose_code" value={routePurpose} onChange={e => setRoutePurpose(e.target.value)}>
                      {AI_PURPOSE_CODES.map((c) => <option key={c} value={c}>{purposeLabel(c)}</option>)}
                    </select>
                  </label>
                  <Select label={copy("Primary model", "主模型")} name="primary_model_id" choices={modelChoices} />
                  <Select label={copy("Fallback model", "备用模型")} name="fallback_model_id" choices={modelChoices} required={false} />
                  <Select key={routePurpose} label={copy("Prompt version", "提示词版本")} name="prompt_version_id"
                    choices={promptRows.filter(r => r.purpose_code === routePurpose)
                      .map(r => ({ id: String(r.id), label: `${r.title} · v${r.version}` }))} />
                  <label>{copy("Automatic translation", "自动翻译开启")}
                    <select name="auto_enabled" defaultValue="1">
                      <option value="1">{copy("On", "开启")}</option>
                      <option value="0">{copy("Off (manual translation)", "关闭（纯人工兜底）")}</option>
                    </select>
                  </label>
                  <label>{copy("Human confirmation", "高风险人工确认门禁")}
                    <select name="requires_human_confirmation" defaultValue="1">
                      <option value="1">{copy("Require human confirmation", "必须人工确认后生效")}</option>
                      <option value="0">{copy("Allow automatic handling for eligible low-risk cases", "低风险用途直接落地")}</option>
                    </select>
                  </label>
                </Form>
              </Panel>

              <Panel title={copy("Invalidate a tenant translation cache", "按租户作用域失效翻译缓存（严禁跨租户共用）")}>
                <Form
                  label={copy("Invalidate tenant cache", "立即失效租户缓存")}
                  run={async (fd) => {
                    const res = await request("/staff/admin/ai/cache/invalidate", "POST", {
                      tenant_scope_key: text(fd, "tenant_scope_key"),
                    }) as { invalidated_count: number };
                    setBanner(`已失效 ${res.invalidated_count} 条租户翻译缓存`);
                    reloadAll();
                  }}
                >
                  <label>{copy("Tenant scope", "租户作用域 Key")} <input name="tenant_scope_key" required defaultValue="internal:staff" placeholder="org:<uuid> 或 internal:staff" /></label>
                </Form>
              </Panel>
            </div>
          )}
        </div>
      )}

      {tab === "prompts" && (
        <div className="stack">
          <Panel title={copy("Prompt versions by use case", "用途级不可变提示词模板与语义防护规则")}>
            {isSuperAdmin && (
              <div style={{ marginBottom: 10 }}>
                <Action sm run={async () => { await request("/staff/admin/ai/prompts/seed", "POST", {}); setBanner("已初始化 9 个默认业务用途提示词草稿"); reloadAll(); }}>{copy("Create default prompt drafts", "初始化 9 用途默认提示词")}</Action>
              </div>
            )}
            <Table
              headers={["用途", "版本", "标题", "Schema", "状态", "操作"]}
              empty={copy("No prompt templates.", "暂无提示词模板")}
              rows={promptRows.map((r) => [
                <span key="pc">{purposeLabel(String(r.purpose_code))}</span>,
                `v${r.version}`,
                String(r.title ?? ""),
                String(r.output_schema_version ?? "v1"),
                <Tag key="st" tone={r.status === "published" ? "green" : r.status === "draft" ? "yellow" : "gray"}>{String(r.status)}</Tag>,
                <div key="act" className="row flexwrap" style={{ gap: 6 }}>
                  {isSuperAdmin && r.status === "draft" && (
                    <Action sm run={async () => { await request(`/staff/admin/ai/prompts/${r.id}/publish`, "POST", {}); setBanner("提示词版本已发布"); reloadAll(); }}>{copy("Publish", "发布")}</Action>
                  )}
                  {isSuperAdmin && (r.status === "deprecated" || r.status === "rolled_back") && (
                    <Action sm run={async () => { await request(`/staff/admin/ai/prompts/${r.id}/rollback`, "POST", {}); setBanner("已回滚提示词并生成新发布版本"); reloadAll(); }}>{copy("Restore this version", "回滚至此版")}</Action>
                  )}
                </div>,
              ])}
            />
          </Panel>

          {isSuperAdmin && (
            <Panel title={copy("New prompt draft", "新增不可变提示词模板草稿")}>
              <Form
                label="创建提示词草稿"
                run={async (fd) => {
                  await request("/staff/admin/ai/prompts", "POST", {
                    purpose_code: text(fd, "purpose_code"),
                    title: text(fd, "title"),
                    semantic_guidance: text(fd, "semantic_guidance"),
                    allowed_variables: text(fd, "allowed_variables").split(",").map((s) => s.trim()).filter(Boolean),
                  });
                  setBanner("已创建提示词草稿（需另一管理员 SoD 发布）");
                  reloadAll();
                }}
              >
                <label>{copy("Use case", "业务用途")}
                  <select name="purpose_code" defaultValue={AI_PURPOSE_CODES[0]}>
                    {AI_PURPOSE_CODES.map((c) => <option key={c} value={c}>{purposeLabel(c)}</option>)}
                  </select>
                </label>
                <label>{copy("Title", "标题")} <input name="title" required placeholder="Apparel Defect Semantic Guide v2" /></label>
                <label>{copy("Allowed placeholders (comma-separated)", "允许占位符 (逗号分隔)")} <input name="allowed_variables" placeholder="order_no, sample_code" /></label>
                <label>{copy("Translation guidance", "语义约束正文 (禁止动态表达式/URL/脚本)")} <textarea name="semantic_guidance" rows={3} required /></label>
              </Form>
            </Panel>
          )}
        </div>
      )}

      {tab === "glossary" && (
        <div className="stack">
          <Panel title={copy("Professional glossary", "专业双语术语词典（先术语，严禁 AI 自审）")}>
            <Table
              headers={["术语域", "Key", "源词", "目标译法", "来源", "状态", "操作"]}
              empty={copy("No professional terms recorded.", "暂无专业术语记录")}
              rows={glossaryRows.map((r) => [
                String(r.domain),
                <code key="tk">{String(r.term_key)}</code>,
                `${String(r.source_locale)}: ${String(r.source_term)}`,
                `${String(r.target_locale)}: ${String(r.target_term)}`,
                <Tag key="ak" tone={r.author_kind === "ai_draft" ? "yellow" : "blue"}>{String(r.author_kind)}</Tag>,
                <Tag key="st" tone={r.status === "approved" ? "green" : "yellow"}>{String(r.status)}</Tag>,
                r.status === "draft" && (actor.kind === "staff" && (actor.roles.includes("reviewer") || actor.roles.includes("super_admin"))) ? (
                  <Action sm run={async () => { await request(`/staff/admin/ai/glossary/${r.id}/approve`, "POST", {}); setBanner("术语已审批生效"); reloadAll(); }}>{copy("Approve", "审批")}</Action>
                ) : null,
              ])}
            />
          </Panel>

          <Panel title={copy("Add a glossary term for independent review", "录入专业双语术语条目（须由独立审核员 SoD 批准）")}>
            <Form
              label="保存术语草稿"
              run={async (fd) => {
                await request("/staff/admin/ai/glossary", "POST", {
                  domain: text(fd, "domain") || "apparel_qc",
                  term_key: text(fd, "term_key"),
                  source_locale: text(fd, "source_locale") || "zh-CN",
                  source_term: text(fd, "source_term"),
                  target_locale: text(fd, "target_locale") || "en-US",
                  target_term: text(fd, "target_term"),
                  disallowed_translations: text(fd, "disallowed_translations").split(",").map((s) => s.trim()).filter(Boolean),
                  author_kind: text(fd, "author_kind") || "human",
                });
                setBanner("术语草稿已保存，等待另一审核人审批生效");
                reloadAll();
              }}
            >
              <label>{copy("Glossary domain", "术语域")} <input name="domain" defaultValue="apparel_qc" required /></label>
              <label>Term Key <input name="term_key" required placeholder="pom_half_chest" /></label>
              <label>{copy("Source language", "源语言")}
                <select name="source_locale" defaultValue="zh-CN">
                  <option value="zh-CN">zh-CN</option>
                  <option value="en-US">en-US</option>
                </select>
              </label>
              <label>{copy("Source term", "源术语")} <input name="source_term" required placeholder="平铺半胸宽" /></label>
              <label>{copy("Target language", "目标语言")}
                <select name="target_locale" defaultValue="en-US">
                  <option value="en-US">en-US</option>
                  <option value="zh-CN">zh-CN</option>
                </select>
              </label>
              <label>{copy("Approved wording to propose", "权威目标译法")} <input name="target_term" required placeholder="1/2 Flat Chest Width" /></label>
              <label>{copy("Disallowed wording (comma-separated)", "禁用错译词 (逗号分隔)")} <input name="disallowed_translations" placeholder="full chest circumference" /></label>
              <label>{copy("Draft source", "起草来源")}
                <select name="author_kind" defaultValue="human">
                  <option value="human">human</option>
                  <option value="ai_draft">ai_draft</option>
                </select>
              </label>
            </Form>
          </Panel>
        </div>
      )}

      {tab === "evals" && (
        <div className="stack">
          <Panel title={copy("Bilingual translation evaluations", "专业双语测试语料与回归评测门禁（事实错误零容忍）")}>
            {isSuperAdmin && (
              <div style={{ marginBottom: 10 }}>
                <Action sm run={async () => { await request("/staff/admin/ai/evals/seed", "POST", {}); setBanner("已载入默认服装质检双语测试语料"); reloadAll(); }}>{copy("Load synthetic evaluation cases", "载入默认双语评测语料")}</Action>
              </div>
            )}
            <Table
              headers={["用途", "用例数", "守护通过", "事实错误数", "自动判定", "人工QA", "记录时间", "QA审批"]}
              empty={copy("No evaluation runs.", "暂无双语评测运行记录")}
              rows={evalRunRows.map((r) => [
                <span key="pc">{purposeLabel(String(r.purpose_code))}</span>,
                String(r.total_cases),
                String(r.passed_semantic_guards),
                <Tag key="fe" tone={Number(r.protected_fact_errors) === 0 ? "green" : "red"}>{String(r.protected_fact_errors)}</Tag>,
                <Tag key="as" tone={r.automated_status === "passed" ? "green" : "red"}>{String(r.automated_status)}</Tag>,
                <Tag key="hq" tone={r.human_qa_status === "approved" ? "green" : r.human_qa_status === "rejected" ? "red" : "yellow"}>{String(r.human_qa_status)}</Tag>,
                stamp(String(r.created_at ?? "")),
                Array.isArray(r.details) ? (
                  <div key="qa" className="row flexwrap" style={{ gap: 6 }}>
                    <button type="button" className="button sm" onClick={()=>setQaRunId(String(r.id))}>{copy("Open evidence", "查看评测记录")}</button>
                  </div>
                ) : null,
              ])}
            />
          </Panel>

          {selectedEvaluation && <Panel title={copy("Evaluation evidence", "翻译评测记录")}>
            <div className="stack">
              {((selectedEvaluation.details ?? []) as Row[]).map(result => {
                const caseRow = evalCases.find(r => r.case_code === result.case_code);
                return <div className="grid cols2 translation-columns" key={result.case_code}>
                  <div className="translation-text">
                    <strong>{copy("Source", "原文")} · {String(result.case_code)}</strong>
                    <p>{String(caseRow?.source_text ?? "—")}</p>
                  </div>
                  <div className="translation-text">
                    <strong>{copy("Candidate checked", "本次校验的译文")}</strong>
                    <p>{String(result.candidate_text ?? copy("This run did not retain the candidate.", "本次历史评测未留存候选译文。"))}</p>
                    <Tag tone={result.ok ? "green" : "red"}>{result.ok ? copy("Fact checks passed", "事实保护校验通过") : copy("Fact check failed", "事实保护校验未通过")}</Tag>
                  </div>
                </div>;
              })}
            </div>
            {selectedEvaluation.human_qa_status === "pending_human_qa" && selectedEvaluation.created_by !== actor.id &&
              actor.kind === "staff" && (isSuperAdmin || actor.roles.includes("reviewer")) &&
              <Form label={copy("Record independent review", "记录独立审核")} run={async fd=>{
                await request(`/staff/admin/ai/evals/${selectedEvaluation.id}/review`, "POST", {
                  decision:text(fd,"decision"), notes:text(fd,"notes"),
                });
                setQaRunId("");
                reloadAll();
              }}>
                <label>{copy("Decision", "审核结论")}
                  <select name="decision">
                    <option value="rejected">{copy("Reject", "驳回")}</option>
                    <option value="approved" disabled={Number(selectedEvaluation.protected_fact_errors) !== 0 ||
                      !(selectedEvaluation.details as Row[]).every(r => typeof r.candidate_text === "string")}>{copy("Approve", "批准")}</option>
                  </select>
                </label>
                <label>{copy("Review notes", "审核依据")}<textarea name="notes" required minLength={2} maxLength={1000} /></label>
              </Form>}
          </Panel>}

          <Panel title={copy("Check supplied translations", "校验已取得的候选译文")}
            subtitle={copy("Enter the translations for the selected synthetic cases. This check makes no provider calls.",
              "按合成用例填写已取得的译文。此次校验不会调用供应商接口。")}>
            <Form
              key={evaluationPurpose}
              label={copy("Check translations", "校验译文")}
              submitDisabled={!evalCases.some(r=>r.purpose_code===evaluationPurpose)}
              run={async (fd) => {
                const routeId = text(fd, "route_version_id");
                const candidates = Object.fromEntries(evalCases.filter(r=>r.purpose_code===evaluationPurpose)
                  .map(r=>[String(r.case_code),text(fd,`case:${r.case_code}`)]));
                const result = await request("/staff/admin/ai/evals/run", "POST", {
                  purpose_code: evaluationPurpose,
                  ...(routeId ? { route_version_id: routeId } : {}),
                  candidates_by_case_code: candidates,
                }) as {eval_run:Row};
                setQaRunId(String(result.eval_run.id));
                setBanner(copy("Check recorded. An independent reviewer can inspect the results.", "校验已记录，独立审核人可核对结果。"));
                reloadAll();
              }}
            >
              <label>{copy("Use case", "业务用途")}
                <select name="purpose_code" value={evaluationPurpose} onChange={e=>setEvaluationPurpose(e.target.value)}>
                  {AI_PURPOSE_CODES.map(c=><option key={c} value={c}>{purposeLabel(c)}</option>)}
                </select>
              </label>
              <Select label={copy("Route version", "路由版本")} name="route_version_id" required={false}
                choices={routeRows.filter(r=>r.purpose_code===evaluationPurpose).map(r=>({id:String(r.id),label:`v${r.version} · ${stateLabel(r.status)}`}))} />
              {evalCases.filter(r=>r.purpose_code===evaluationPurpose).map(r=><div className="grid cols2 translation-columns" key={r.case_code}>
                <div className="translation-text" lang={String(r.source_locale)}>
                  <strong>{copy("Source", "原文")} · {String(r.source_locale)}</strong>
                  <p>{String(r.source_text)}</p>
                </div>
                <label>{copy("Candidate", "候选译文")} · {String(r.target_locale)}
                  <textarea name={`case:${r.case_code}`} lang={String(r.target_locale)} maxLength={10000} required />
                </label>
              </div>)}
            </Form>
          </Panel>
        </div>
      )}

      {tab === "budgets" && (
        <Panel title={copy("Spending limits by scope", "全局 / 实例 / 用途硬预算策略")}>
          <Table
            headers={[copy("Scope","作用域"), copy("Target","适用对象"), copy("Period","周期"),
              copy("Hard limit (cents)","硬限额（分）"), copy("Per-call limit (cents)","单次上限（分）"),
              copy("Warning threshold","预警阈值"), copy("Used or reserved (cents)","已使用或占用（分）"), copy("Status","状态")]}
            empty={copy("No custom policies. Instance limits continue to apply.", "暂无自定义全局/用途预算策略（仅受各实例自身日/月预算上限约束）")}
            rows={policies.map((r) => [
              budgetScopes[String(r.scope_type)] ?? String(r.scope_type ?? ""),
              budgetTargetLabel(r.scope_type, r.scope_key),
              budgetPeriods[String(r.period_type)] ?? String(r.period_type ?? ""),
              String(r.hard_limit_cents ?? 0),
              String(r.max_single_call_cents ?? "-"),
              `${r.warn_threshold_pct}%`,
              String(r.used_cents ?? "—"),
              <Tag key="budget-status" tone={r.warning_active ? "yellow" : r.approved ? "green" : "gray"}>
                {r.warning_active ? copy("Threshold reached","已达预警阈值") : r.approved ? copy("Active","已生效") : copy("Inactive","未启用")}
              </Tag>,
            ])}
          />
          {isSuperAdmin && (
            <Form
              label={copy("Save spending policy","保存预算策略")}
              submitDisabled={!budgetScopeKey}
              run={async (fd) => {
                const singleCall = text(fd, "max_single_call_cents");
                const warning = Number(text(fd, "warn_threshold_pct"));
                await request("/staff/admin/ai/budget-policies", "POST", {
                  scope_type: budgetScope,
                  scope_key: budgetScopeKey,
                  period_type: budgetPeriod,
                  hard_limit_cents: Number(text(fd, "hard_limit_cents")),
                  ...(currentBudget && warning === Number(currentBudget.warn_threshold_pct) ? {} : { warn_threshold_pct:warning }),
                  ...(currentBudget && singleCall === String(currentBudget.max_single_call_cents ?? "") ? {} : {
                    max_single_call_cents:singleCall === "" ? null : Number(singleCall),
                  }),
                  approved: text(fd,"approved") === "on",
                });
                setBanner(copy("Spending policy saved.","预算策略已保存。"));
                reloadAll();
              }}
            >
              <label>{copy("Scope", "作用域")}
                <select name="scope_type" value={budgetScope} onChange={event => {setBudgetScope(event.target.value);setBudgetTarget("");}}>
                  {Object.entries(budgetScopes).map(([value,label]) => <option key={value} value={value}>{label}</option>)}
                </select>
              </label>
              {budgetScope !== "global" && <label>{copy("Target","适用对象")}
                <select name="scope_key" required value={budgetTarget} onChange={event => setBudgetTarget(event.target.value)}>
                  <option value="">{copy("Select a target","选择适用对象")}</option>
                  {(budgetScope === "instance" ? instanceChoices : AI_PURPOSE_CODES.map(id => ({id,label:purposeLabel(id)})))
                    .map(({id,label}) => <option key={id} value={id}>{label}</option>)}
                </select>
              </label>}
              <label>{copy("Period", "周期")}
                <select name="period_type" value={budgetPeriod} onChange={event => setBudgetPeriod(event.target.value)}>
                  {Object.entries(budgetPeriods).map(([value,label]) => <option key={value} value={value}>{label}</option>)}
                </select>
              </label>
              <div className="grid cols2" key={`${budgetScope}:${budgetScopeKey}:${budgetPeriod}:${currentBudget?.updated_at ?? "new"}`}>
                <label>{copy("Hard spending limit in cents","硬上限（分）")}
                  <input name="hard_limit_cents" type="number" min={0} max={1000000000} step={1} required defaultValue={String(currentBudget?.hard_limit_cents ?? "")} />
                </label>
                <label>{copy("Per-call limit in cents (blank means no per-call cap)","单次上限（分，留空表示不限制单次）")}
                  <input name="max_single_call_cents" type="number" min={0} max={10000000} step={1} defaultValue={String(currentBudget?.max_single_call_cents ?? "")} />
                </label>
                <label>{copy("Warn at percentage of hard limit","预警阈值（硬上限百分比）")}
                  <input name="warn_threshold_pct" type="number" min={1} max={100} step={1} required defaultValue={String(currentBudget?.warn_threshold_pct ?? 80)} />
                </label>
                <label><input name="approved" type="checkbox" defaultChecked={currentBudget ? Boolean(currentBudget.approved) : true} />
                  {copy("Apply this spending policy","启用此预算策略")}
                </label>
              </div>
            </Form>
          )}
        </Panel>
      )}

      {tab === "invocations" && (
        <Panel title={copy("Provider call audit", "调用审计流水（脱敏元数据，不存原文/密钥）")}>
          <Table
            headers={["时间", "动作", "用途", "状态", "错误码", "费用状态", "估算(分)"]}
            empty={copy("No AI calls recorded.", "暂无 AI 调用记录")}
            rows={(((invocations.data as { invocations?: Row[] } | undefined)?.invocations) ?? []).map((r) => [
              stamp(String(r.created_at ?? "")),
              <code key="ik">{String(r.invocation_kind)}</code>,
              <span key="pc">{purposeLabel(String(r.purpose_code))}</span>,
              <Tag key="st" tone={r.status === "succeeded" ? "green" : r.status === "timeout_unknown" ? "yellow" : "red"}>{String(r.status)}</Tag>,
              <code key="ec">{String(r.error_code ?? "-")}</code>,
              String(r.cost_status ?? ""),
              r.cost_cents === null ? "待核(NULL)" : String(r.cost_cents),
            ])}
          />
        </Panel>
      )}

      {tab === "costs" && (
        <Panel title={copy("Costs and billing reconciliation", "费用归集台账与账单对账")}>
          <Table
            headers={[copy("Cost center","归属对象"), copy("Calls","调用次数"), copy("Known estimate (minor units)","已知估算总额（最小币种单位）"), copy("Unknown costs","未知待核笔数")]}
            empty={copy("No cost records.", "暂无成本归集数据")}
            rows={(((costLedger.data as { by_cost_center?: Row[] } | undefined)?.by_cost_center) ?? []).map((r) => [
              <code key="cc">{String(r.cost_center)}</code>,
              String(r.call_count),
              String(r.known_estimated_cents),
              String(r.unknown_pending_count),
            ])}
          />

          {costLedger.error && <ErrorBlock error={costLedger.error} />}
          {canReviewCosts && costLedger.data?.finance_reauth_required && (
            <p className="notice">
              {copy("Verify your identity again to view individual billing records.", "请重新验证员工身份，再查看逐笔费用记录。")}{" "}
              <Link href="/staff/login?next=%2Fadmin%2Fintegrations%2Fai">{copy("Verify identity", "重新验证")}</Link>
            </p>
          )}
          {billingNotice && <p className="notice" role="status">{billingNotice}</p>}
          {canReviewCosts && !costLedger.error && !costLedger.data?.finance_reauth_required &&
            Array.isArray(costLedger.data?.open_reservations) && (
            <section aria-label={copy("Unresolved budget reservations", "尚待核对的费用预占")}>
              <h3>{copy("Unresolved budget reservations", "尚待核对的费用预占")}</h3>
              <p className="muted">{copy(
                "No response does not mean no charge. A hold is reconciled only against a verified statement line. This does not send a new translation or charge a customer.",
                "没有回执不等于没有费用。只有已核实的账单明细才能核销；此操作不会重新发送翻译或向客户扣费。",
              )}</p>
              {!costLedger.data.open_reservations.length && <p>{copy("No matching reservations are pending.", "暂无符合条件的待核预占。")}</p>}
              {costLedger.data.open_reservations.map((row: Row) => {
                const ready = row.reconciliation_state === "ready" && typeof row.evidence_id === "string" && row.evidence_id.length > 0;
                const noCharge = row.outcome === "confirmed_no_charge";
                const charged = row.outcome === "charged";
                const status = ({
                  ready: copy("Verified statement line available", "有已核实账单明细"),
                  evidence_required: copy("Verified statement evidence required", "缺少已核实账单凭证"),
                  budget_unit_unverified: copy("Budget currency or rate not verified", "预算币种或费率未核实"),
                  invoice_scope_conflict: copy("Statement line does not match this reservation", "账单明细与此预占不匹配"),
                } as Record<string, string>)[String(row.reconciliation_state)] ??
                  copy("Pending verification", "待核实");
                return <details className="card" key={String(row.reservation_id)}>
                  <summary><code>{String(row.reservation_id)}</code>{" · "}<Tag>{status}</Tag></summary>
                  <dl>
                    <dt>{copy("Provider instance / translation job", "供应商实例 / 翻译任务")}</dt>
                    <dd><code>{String(row.instance_id)} / {String(row.job_id)}</code></dd>
                    <dt>{copy("Attempt / route", "尝试 / 通道")}</dt>
                    <dd>{String(row.attempt)} / {row.leg === "fallback" ? copy("Backup", "备用") : copy("Primary", "主通道")}</dd>
                    <dt>{copy("Budget period / hold (minor units)", "预算期间 / 预留额（最小币种单位）")}</dt>
                    <dd>{String(row.period_day)} / {String(row.reserved_cents)} {String(row.budget_currency ?? "—")}</dd>
                    {row.evidence_id && <>
                      <dt>{copy("Verified statement and line", "已核实账单和明细编号")}</dt>
                      <dd><code>{String(row.provider_invoice_ref ?? "—")} / {String(row.provider_line_ref ?? "—")}</code></dd>
                      <dt>{copy("Statement outcome / amount (minor units)", "账单结果 / 金额（最小币种单位）")}</dt>
                      <dd>{noCharge ? copy("Provider confirmed no charge", "供应商已确认未收费")
                        : charged ? copy("Charge recorded", "账单已记录收费") : copy("Not verified", "未核实")}
                        {row.billed_cents != null ? ` · ${row.billed_cents} ${row.currency ?? ""}` : ""}</dd>
                    </>}
                  </dl>
                  {ready && (noCharge || charged) && <Form
                    key={String(row.evidence_id)} idempotent
                    label={noCharge ? copy("Release the verified no-charge hold", "释放已确认未收费的预占")
                      : copy("Reconcile against this statement line", "按此账单明细核销")}
                    run={async (fields, key) => {
                      if (!ready || fields.get("reviewed") !== "on") throw Error(copy("Confirm you reviewed this statement line.", "请确认已核对这条账单明细。"));
                      setBillingNotice(null);
                      try {
                        await request("/staff/admin/ai/costs/reconcile", "POST", {
                          instance_id: row.instance_id,
                          reservation_id: row.reservation_id,
                          evidence_id: row.evidence_id,
                        }, key);
                      } catch (error) {
                        if (error instanceof RequestError && error.status === 409) costLedger.reload();
                        if (error instanceof RequestError && error.code === "STAFF_REAUTH_REQUIRED") costLedger.reload();
                        throw error;
                      }
                      setBillingNotice(noCharge ? copy("The verified no-charge hold was released.", "已释放确认未收费的预占。")
                        : copy("The reservation was reconciled against the verified statement line.", "已按核实的账单明细核销预占。"));
                      costLedger.reload();
                    }}>
                    <label><input name="reviewed" type="checkbox" required />{" "}
                      {copy("I verified the reservation and statement line above.", "我已核对上方预占和账单明细。")}
                    </label>
                  </Form>}
                </details>;
              })}
            </section>
          )}
        </Panel>
      )}
    </div>
  );
}
