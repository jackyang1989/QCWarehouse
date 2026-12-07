"use client";

import Link from "next/link";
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
  const overview = useLoad("/staff/admin/monitoring/overview");
  const d = overview.data;
  const [notice, setNotice] = useState<string>();
  const [err, setErr] = useState<string>();

  return (
    <>
      <div className="page-head">
        <h1>全栈健康监控、告警中心与日周月巡检（PAGE-M29）</h1>
        <p className="muted">
          遵循 §69 与 OPS-03 严格非绿语义：未知/过期陈旧/异常失败绝不显示绿色正常；可选未启用通道与关键业务故障严格隔离；告警仅在实时探针验证恢复后才允许关闭。
        </p>
        <div className="actions" style={{ marginTop: 8 }}>
          <Link className="button sm" href="/admin/operations">Worker 池与作业重放 (PAGE-M15)</Link>
          <Link className="button sm" href="/admin/backups">备份与隔离恢复 (PAGE-M28)</Link>
          <Link className="button sm" href="/admin/reconciliation">六维对账中心 (PAGE-M27)</Link>
          <Link className="button sm" href="/admin/config">全局配置治理 (PAGE-M11)</Link>
        </div>
      </div>

      {overview.error && <ErrorBlock error={overview.error} />}
      {err && <ErrorBlock error={err} />}
      {notice && <p className="notice" role="status">{notice}</p>}
      {!d && !overview.error && <p role="status">正在加载 13 域真实探针态势与告警记录…</p>}

      {d && (
        <>
          <div className="metric-strip" aria-label="系统监控真实态势">
            <div className="metric">
              <span>全站真实监控态势</span>
              <strong><Tag tone={MON_TONE(d.overall_status)}>{d.overall_status}</Tag></strong>
              <small>未知、过期陈旧或关键故障均非绿</small>
            </div>
            <div className="metric">
              <span>未探测 / 过期陈旧域</span>
              <strong>{d.stale_domains_count ?? 0} / 13</strong>
              <small>超 freshness TTL 自动标 stale_unknown</small>
            </div>
            <div className="metric">
              <span>未关闭 / 严重告警</span>
              <strong>{d.open_alerts_count ?? 0} / {d.critical_alerts_count ?? 0}</strong>
              <small>去重聚类 · 未恢复前禁止虚假解决</small>
            </div>
            <div className="metric">
              <span>主机进程与 /tmp 空间</span>
              <strong>{d.host_runtime?.tmp_free_mb ?? "—"} MiB ({d.host_runtime?.tmp_free_pct ?? 0}%)</strong>
              <small>RSS {d.host_runtime?.rss_mb ?? "—"} MiB · load1={d.host_runtime?.load_avg_1m ?? 0}</small>
            </div>
          </div>

          <div className="ops-columns">
            <Panel title="执行 13 域安全实时探测（无副作用 · 需要 MFA）">
              <Form
                label="立即刷新全 13 域真实被动与安全主动探针"
                run={async (f) => {
                  setErr(undefined);
                  const ttl = Number(text(f, "freshness_ttl_seconds") || 300);
                  await request("/staff/admin/monitoring/probe", "POST", { freshness_ttl_seconds: ttl });
                  setNotice("已完成全 13 域真实探测并同步告警状态。");
                  overview.reload();
                }}
              >
                <label>
                  指标新鲜度 TTL（秒）
                  <input name="freshness_ttl_seconds" type="number" defaultValue="300" min={10} max={86400} required />
                </label>
              </Form>
            </Panel>

            <Panel title="日 / 周 / 月定期运维巡检留痕（§69.2 · 不可变 55000）">
              <Form
                label="执行定期运维全面巡检"
                run={async (f) => {
                  setErr(undefined);
                  const cadence = text(f, "cadence") || "daily";
                  await request("/staff/admin/monitoring/checks", "POST", { cadence });
                  setNotice(`已完成 ${cadence} 定期运维巡检并留存不可变检查记录。`);
                  overview.reload();
                }}
              >
                <label>
                  巡检周期
                  <select name="cadence" defaultValue="daily">
                    <option value="daily">daily（每日：DB/Worker/临时盘/告警/积压）</option>
                    <option value="weekly">weekly（每周：隔离恢复/对账差异/隔离存储）</option>
                    <option value="monthly">monthly（每月：28域审计/墓碑/保留策略）</option>
                  </select>
                </label>
              </Form>
            </Panel>
          </div>

          <Panel title="13 个关键及可选域真实健康视图（OPS-03）">
            <Table
              headers={["监控域", "级别", "有效状态", "延迟 / 新鲜度", "最近真实摘要"]}
              rows={(d.domains ?? []).map((dom: Row) => [
                <span key={dom.domain_key}><strong>{dom.label_zh}</strong> <span className="code">{dom.domain_key}</span></span>,
                dom.critical ? <Tag tone="red">关键依赖</Tag> : <Tag tone="blue">可选能力</Tag>,
                <Tag tone={MON_TONE(dom.effective_status)}>{dom.effective_status}</Tag>,
                dom.observed_at ? `${dom.latency_ms ?? 0}ms · ${dom.age_seconds ?? 0}s / ${dom.freshness_ttl_seconds}s` : "未探测",
                dom.summary_zh,
              ])}
            />
          </Panel>

          <Panel title="去重告警队列、外部通道与安全关闭（未真实恢复禁止解决）">
            <Table
              headers={["严重度 / 域", "状态 / 去重次数", "标题与排查 Runbook", "外发通知", "操作"]}
              rows={(d.alerts ?? []).map((a: Row) => [
                <span><Tag tone={MON_TONE(a.severity)}>{a.severity}</Tag> <span className="code">{a.domain_key}</span></span>,
                <span><Tag tone={MON_TONE(a.status)}>{a.status}</Tag> · x{a.occurrence_count}</span>,
                <div>
                  <strong>{a.title_zh}</strong>
                  <div className="muted" style={{ fontSize: 12 }}>{a.summary}</div>
                  <div className="code" style={{ fontSize: 11 }}>{a.runbook_hint}</div>
                </div>,
                <Tag tone={MON_TONE(a.external_channel_status)}>{a.external_channel_status}</Tag>,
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
                              note: "Acknowledged from PAGE-M29 monitoring console",
                            });
                            setNotice("告警已确认受理（fault 仍存在前保持告警激活）。");
                            overview.reload();
                          } catch (e) {
                            setErr(e instanceof Error ? e.message : String(e));
                          }
                        }}
                      >
                        确认受理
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
                          setNotice("实测探针恢复通过，已核销告警。");
                          overview.reload();
                        } catch (e) {
                          setErr(e instanceof Error ? e.message : String(e));
                        }
                      }}
                    >
                      实测并核销恢复
                    </button>
                  </div>
                ),
              ])}
              empty="当前无系统监控告警。"
            />
          </Panel>

          <div className="ops-columns">
            <Panel title="外部独立故障告警通道（主站宕机外部通知 · 禁明文回显）">
              <div className="actions" style={{ marginBottom: 8 }}>
                <button
                  type="button"
                  className="button sm"
                  onClick={async () => {
                    setErr(undefined);
                    try {
                      const out = await request("/staff/admin/monitoring/alerts/dispatch", "POST", {});
                      setNotice(`已触发队列告警外部推送：成功 ${out.delivered_count ?? 0}，失败 ${out.failed_count ?? 0}。`);
                      overview.reload();
                    } catch (e) {
                      setErr(e instanceof Error ? e.message : String(e));
                    }
                  }}
                >
                  立即推送排队中的外部告警
                </button>
              </div>
              {(d.channels ?? []).map((ch: Row) => (
                <Form
                  key={ch.channel_key}
                  label={`保存通道 ${ch.channel_key}（HTTPS 且防 SSRF）`}
                  run={async (f) => {
                    setErr(undefined);
                    const rawEndpoint = text(f, "endpoint_url").trim();
                    await request(`/staff/admin/monitoring/channels/${encodeURIComponent(ch.channel_key)}`, "PUT", {
                      enabled: f.get("enabled") === "on",
                      ...(rawEndpoint ? { endpoint_url: rawEndpoint } : {}),
                      min_severity: text(f, "min_severity") || "warning",
                    });
                    setNotice(`已更新外部告警通道 ${ch.channel_key}。`);
                    overview.reload();
                  }}
                >
                  <div className="grid two">
                    <label><input type="checkbox" name="enabled" defaultChecked={Boolean(ch.enabled)} /> 启用外部告警</label>
                    <label>最低告警级别<select name="min_severity" defaultValue={ch.min_severity ?? "warning"}>
                      <option value="info">info</option>
                      <option value="warning">warning</option>
                      <option value="critical">critical</option>
                    </select></label>
                  </div>
                  <label>更新外部 Webhook URL（必须 HTTPS 公网地址；留空保留已加密目标）
                    <input
                      name="endpoint_url"
                      defaultValue=""
                      placeholder={ch.endpoint_masked ? `已配置 ${ch.endpoint_masked}（留空保持不变）` : "https://alerts.example.com/qcw-ops-hook"}
                    />
                  </label>
                  <small className="muted">投递状态: {ch.last_delivery_status} · 脱敏目标: {ch.endpoint_masked ?? "未配置"}</small>
                </Form>
              ))}
            </Panel>

            <Panel title="近期日 / 周 / 月定期巡检执行历史">
              <Table
                headers={["巡检编号", "周期", "结论", "严重告警 / 陈旧域", "完成时间"]}
                rows={(d.periodic_checks ?? []).map((c: Row) => [
                  <span key={c.id} className="code">{c.run_code}</span>,
                  c.cadence,
                  <Tag tone={MON_TONE(c.status)}>{c.status}</Tag>,
                  `${c.open_critical_alerts} / ${c.stale_domains_count}`,
                  stamp(c.finished_at ?? c.created_at),
                ])}
                empty="尚无定期运维巡检记录。"
              />
            </Panel>
          </div>
        </>
      )}
    </>
  );
}
