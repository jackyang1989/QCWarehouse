"use client";

import Link from "next/link";
import { useLocale } from "./i18n-client";
import { useState } from "react";
import { Empty, ErrorBlock, Form, Panel, request, stamp, Table, Tag, text, useLoad, type Row } from "./ui";

const MON_TONE = (status: string | undefined): "green" | "yellow" | "red" | "blue" | "gray" =>
  status === "operational" || status === "passed" || status === "resolved" || status === "delivered"
    ? "green"
    : status === "degraded" || status === "acknowledged" || status === "warning"
      ? "yellow"
      : status === "unavailable" || status === "failed" || status === "critical" || status === "open"
        ? "red"
        : status === "disabled"
          ? "blue"
          : "gray";

export function AdminMonitoringDesk() {
  const { locale } = useLocale();
  const zh = locale === "zh-CN";
  const say = (cn: string, en: string) => zh ? cn : en;
  const label = (value: unknown) => {
    const key = typeof value === "string" ? value : "";
    const messages: Record<string, [string, string]> = {
      operational: ["正常", "Operational"], degraded: ["降级", "Degraded"],
      unavailable: ["不可用", "Unavailable"], unknown: ["未知", "Unknown"], stale_unknown: ["过期未知", "Stale / unknown"],
      disabled: ["未启用", "Disabled"], passed: ["通过", "Passed"], failed: ["失败", "Failed"], info: ["提示", "Info"],
      warning: ["警告", "Warning"], critical: ["严重", "Critical"], resolved: ["已关闭", "Closed"], open: ["未关闭", "Open"],
      acknowledged: ["已确认", "Acknowledged"], delivered: ["已送达", "Delivered"], dispatching: ["正在发送", "Sending"],
      queued: ["待发送", "Queued"], not_configured: ["未配置", "Not configured"],
      daily: ["每日", "Daily"], weekly: ["每周", "Weekly"], monthly: ["每月", "Monthly"],
    };
    return messages[key] ? say(...messages[key]) : key || "—";
  };
  const overview = useLoad("/staff/admin/monitoring/overview");
  const d = overview.data;
  const [notice, setNotice] = useState<string>();
  const [err, setErr] = useState<string>();

  return (
    <>
      <div className="page-head">
        <h1>{say("运维健康、告警与巡检", "Operations health, alerts and checks")}</h1>
        <p className="muted">
          {say("未知、过期或失败不显示为正常。可选服务未启用不等于关键业务故障；告警只有在探针确认恢复后才可关闭。","Unknown, stale or failed checks never show as healthy. Disabled optional services are separate from critical incidents. Close an alert only after a probe confirms recovery.")}
        </p>
        <div className="actions" style={{ marginTop: 8 }}>
          <Link className="button sm" href="/admin/operations">{say("后台作业与运行池", "Jobs and worker pools")}</Link>
          <Link className="button sm" href="/admin/backups">{say("备份与隔离恢复", "Backups and isolated recovery")}</Link>
          <Link className="button sm" href="/admin/reconciliation">{say("对账中心", "Reconciliation")}</Link>
          <Link className="button sm" href="/admin/config">{say("配置治理", "Configuration")}</Link>
        </div>
      </div>

      {overview.error && <ErrorBlock error={overview.error} />}
      {err && <ErrorBlock error={err} />}
      {notice && <p className="notice" role="status">{notice}</p>}
      {!d && !overview.error && <p role="status">{say("正在加载探针状态和告警…","Loading observed checks and alerts…")}</p>}

      {d && (
        <>
          <div className="metric-strip" aria-label={say("系统监控状态", "System health overview")}>
            <div className="metric">
              <span>{say("整体监控状态", "Overall observed health")}</span>
              <strong><Tag tone={MON_TONE(d.overall_status)}>{label(d.overall_status)}</Tag></strong>
              <small>{say("未知、过期和关键故障不标为正常", "Unknown, stale and critical conditions are not healthy")}</small>
            </div>
            <div className="metric">
              <span>{say("未检测 / 结果过期", "Unchecked / Stale domains")}</span>
              <strong>{d.stale_domains_count ?? 0} / 13</strong>
              <small>{say("证据超出有效时限后标记为过期未知","Evidence past its freshness limit becomes stale")}</small>
            </div>
            <div className="metric">
              <span>{say("未关闭 / 严重告警", "Open / Critical alerts")}</span>
              <strong>{d.open_alerts_count ?? 0} / {d.critical_alerts_count ?? 0}</strong>
              <small>{say("重复告警合并，恢复前不关闭","Grouped alerts stay open until recovery")}</small>
            </div>
            <div className="metric">
              <span>{say("主机进程与临时盘", "Host and temporary disk")}</span>
              <strong>{d.host_runtime?.tmp_disk_measured === true ? `${d.host_runtime.tmp_free_mb} MiB (${d.host_runtime.tmp_free_pct}%)` : say("未能测量临时盘","Temporary disk not measured")}</strong>
              <small>RSS {d.host_runtime?.rss_mb ?? "—"} MiB · load1={d.host_runtime?.load_avg_1m ?? 0}</small>
            </div>
          </div>

          <div className="ops-columns">
            <Panel title={say("执行 13 域监控探测（需 MFA）","Run checks for 13 domains (MFA required)")}>
              <Form
                label={say("立即刷新全部探针","Refresh all monitored domains")}
                run={async (f) => {
                  setErr(undefined);
                  const ttl = Number(text(f, "freshness_ttl_seconds") || 300);
                  await request("/staff/admin/monitoring/probe", "POST", { freshness_ttl_seconds: ttl });
                  setNotice(say("已完成探测并更新告警。","Checks completed and alerts updated."));
                  overview.reload();
                }}
              >
                <label>
                  {say("证据有效时限（秒）","Evidence freshness limit (seconds)")}
                  <input name="freshness_ttl_seconds" type="number" defaultValue="300" min={10} max={86400} required />
                </label>
              </Form>
            </Panel>

            <Panel title={say("日 / 周 / 月运维巡检","Daily, weekly and monthly operations checks")}>
              <Form
                label={say("执行定期巡检","Run selected operations check")}
                run={async (f) => {
                  setErr(undefined);
                  const cadence = text(f, "cadence") || "daily";
                  await request("/staff/admin/monitoring/checks", "POST", { cadence });
                  setNotice(say(`已保存 ${cadence} 巡检记录。`,`Saved the ${cadence} check result.`));
                  overview.reload();
                }}
              >
                <label>
                  {say("巡检周期","Check frequency")}
                  <select name="cadence" defaultValue="daily">
                    <option value="daily">{say("每日：数据、Worker、临时盘、告警和积压","Daily: database, workers, temp disk, alerts and backlog")}</option>
                    <option value="weekly">{say("每周：隔离恢复、对账差异和隔离存储","Weekly: isolated recovery, reconciliation discrepancies and quarantined storage")}</option>
                    <option value="monthly">{say("每月：配置审计、撤销记录及保留策略","Monthly: configuration audit, revocations and retention policy")}</option>
                  </select>
                </label>
              </Form>
            </Panel>
          </div>

          <Panel title={say("各业务域真实探测结果","Observed health by domain")}>
            <Table
              headers={zh ? ["监控域", "级别", "有效状态", "延迟 / 新鲜度", "最近摘要"] : ["Domain", "Importance", "Observed state", "Latency / freshness", "Latest finding"]}
              rows={(d.domains ?? []).map((dom: Row) => [
                <span key={dom.domain_key}><strong>{zh ? dom.label_zh : dom.label_en}</strong> <span className="code">{dom.domain_key}</span></span>,
                dom.critical ? <Tag tone="red">{say("关键依赖","Critical")}</Tag> : <Tag tone="blue">{say("可选能力","Optional")}</Tag>,
                <Tag tone={MON_TONE(dom.effective_status)}>{label(dom.effective_status)}</Tag>,
                dom.observed_at ? `${dom.latency_ms ?? 0}ms · ${dom.age_seconds ?? 0}s / ${dom.freshness_ttl_seconds}s` : say("未探测","Not checked"),
                zh ? dom.summary_zh : dom.summary_en,
              ])}
            />
          </Panel>

          <Panel title={say("告警队列及恢复核验","Alerts and recovery verification")}>
            <Table
              headers={zh ? ["严重度 / 域", "状态 / 次数", "标题与排查", "外发通知", "操作"] : ["Severity / domain", "State / occurrences", "Alert and runbook", "External notification", "Actions"]}
              rows={(d.alerts ?? []).map((a: Row) => [
                <span><Tag tone={MON_TONE(a.severity)}>{label(a.severity)}</Tag> <span className="code">{a.domain_key}</span></span>,
                <span><Tag tone={MON_TONE(a.status)}>{label(a.status)}</Tag> · x{a.occurrence_count}</span>,
                <div>
                  <strong>{zh ? a.title_zh : a.title_en}</strong>
                  <div className="muted" style={{ fontSize: 12 }}>{a.summary}</div>
                  <div className="code" style={{ fontSize: 11 }}>{a.runbook_hint}</div>
                </div>,
                <Tag tone={MON_TONE(a.external_channel_status)}>{label(a.external_channel_status)}</Tag>,
                a.status === "resolved" ? (
                  <span className="code">{a.resolution_source} · {a.resolved_at ? stamp(a.resolved_at) : ""}</span>
                ) : (
                  <div className="actions">
                    {a.status === "open" && (
                      <button
                        type="button"
                        className="button sm"
                        onClick={async () => {
                          setErr(undefined);
                          try {
                            await request(`/staff/admin/monitoring/alerts/${a.id}/ack`, "POST", {
                              note: "Acknowledged from System Health & Alert Console",
                            });
                            setNotice(say("告警已确认，故障未恢复前仍保持开启。","Alert acknowledged. It remains open until the fault clears."));
                            overview.reload();
                          } catch (e) {
                            setErr(e instanceof Error ? e.message : String(e));
                          }
                        }}
                      >
                        {say("确认受理","Acknowledge")}
                      </button>
                    )}
                    <button
                      type="button"
                      className="button sm"
                      onClick={async () => {
                        setErr(undefined);
                        try {
                          await request(`/staff/admin/monitoring/alerts/${a.id}/resolve`, "POST", {
                            note: "Verified recovery resolve request",
                          });
                          setNotice(say("探针确认恢复，已关闭告警。","Recovery verified and alert closed."));
                          overview.reload();
                        } catch (e) {
                          setErr(e instanceof Error ? e.message : String(e));
                        }
                      }}
                    >
                      {say("核验并关闭","Verify recovery and close")}
                    </button>
                  </div>
                ),
              ])}
              empty={say("当前无系统监控告警。","No monitoring alerts.")}
            />
          </Panel>

          <div className="ops-columns">
            <Panel title={say("外部告警通道","External alert channels")}>
              <div className="actions" style={{ marginBottom: 8 }}>
                <button
                  type="button"
                  className="button sm"
                  onClick={async () => {
                    setErr(undefined);
                    try {
                      const out = await request("/staff/admin/monitoring/alerts/dispatch", "POST", {});
                      setNotice(say(`已尝试外发：成功 ${out.delivered_count ?? 0}，失败 ${out.failed_count ?? 0}。`,`Dispatch attempted: ${out.delivered_count ?? 0} delivered, ${out.failed_count ?? 0} failed.`));
                      overview.reload();
                    } catch (e) {
                      setErr(e instanceof Error ? e.message : String(e));
                    }
                  }}
                >
                  {say("推送待发外部告警","Dispatch queued external alerts")}
                </button>
              </div>
              {(d.channels ?? []).map((ch: Row) => (
                <Form
                  key={ch.channel_key}
                  label={say(`保存通道 ${ch.channel_key}`,`Save channel ${ch.channel_key}`)}
                  run={async (f) => {
                    setErr(undefined);
                    const rawEndpoint = text(f, "endpoint_url").trim();
                    await request(`/staff/admin/monitoring/channels/${encodeURIComponent(ch.channel_key)}`, "PUT", {
                      enabled: f.get("enabled") === "on",
                      ...(rawEndpoint ? { endpoint_url: rawEndpoint } : {}),
                      min_severity: text(f, "min_severity") || "warning",
                    });
                    setNotice(say(`已更新外部告警通道 ${ch.channel_key}。`,`Updated alert channel ${ch.channel_key}.`));
                    overview.reload();
                  }}
                >
                  <div className="grid two">
                    <label><input type="checkbox" name="enabled" defaultChecked={Boolean(ch.enabled)} /> {say("启用外部告警","Enable external alerts")}</label>
                    <label>{say("最低告警级别","Minimum severity")}<select name="min_severity" defaultValue={ch.min_severity ?? "warning"}>
                      <option value="info">{label("info")}</option>
                      <option value="warning">{label("warning")}</option>
                      <option value="critical">{label("critical")}</option>
                    </select></label>
                  </div>
                  <label>{say("更新外部 Webhook（公网 HTTPS；留空不变）","Replace external webhook (public HTTPS; leave blank to keep current target)")}
                    <input
                      name="endpoint_url"
                      defaultValue=""
                      placeholder={ch.endpoint_masked ? say(`已配置 ${ch.endpoint_masked}`,`Configured ${ch.endpoint_masked}`) : "https://alerts.example.com/qcw-ops-hook"}
                    />
                  </label>
                  <small className="muted">{say("投递状态","Delivery state")}: {label(ch.last_delivery_status)} · {say("脱敏目标","Masked target")}: {ch.endpoint_masked ?? say("未配置","Not configured")}</small>
                </Form>
              ))}
            </Panel>

            <Panel title={say("近期巡检历史","Recent operations checks")}>
              <Table
                headers={zh ? ["巡检编号", "周期", "结论", "严重告警 / 陈旧域", "完成时间"] : ["Check", "Frequency", "Outcome", "Critical alerts / stale domains", "Completed"]}
                rows={(d.periodic_checks ?? []).map((c: Row) => [
                  <span key={c.id} className="code">{c.run_code}</span>,
                  label(c.cadence),
                  <Tag tone={MON_TONE(c.status)}>{label(c.status)}</Tag>,
                  `${c.open_critical_alerts} / ${c.stale_domains_count}`,
                  stamp(c.finished_at ?? c.created_at),
                ])}
                empty={say("尚无定期运维巡检记录。","No scheduled check records.")}
              />
            </Panel>
          </div>
        </>
      )}
    </>
  );
}
