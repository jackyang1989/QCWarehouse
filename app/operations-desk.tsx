"use client";

import Link from "next/link";
import { useState } from "react";
import { useLocale } from "./locale-context";
import { Action, Empty, ErrorBlock, Form, Panel, request, RequestError, stamp, Table, Tag, text, useLoad, type Row } from "./ui";
import { BizTag, StatusBanner } from "./admin-labels";
import { AdminCaptureVerificationPanel } from "./admin-capture-verification";
import { AdminCaptureChannelsPanel } from "./admin-capture-channels";

const EMAIL_STATE_ZH:Record<string,{label:string;labelEn:string;tone:"green"|"yellow"|"red"|"blue"|"gray"}>={
  queued:{label:"排队待发送",labelEn:"Queued",tone:"gray"},
  submitted:{label:"已交发信通道(待收箱回执)",labelEn:"Submitted (awaiting receipt)",tone:"blue"},
  delivered:{label:"邮箱网关已确认送达",labelEn:"Delivered",tone:"green"},
  deferred:{label:"临时延迟待重投",labelEn:"Deferred (retrying)",tone:"yellow"},
  bounced:{label:"硬退信 (已抑制)",labelEn:"Bounced (suppressed)",tone:"red"},
  complained:{label:"客户举报/投诉 (已抑制)",labelEn:"Complained (suppressed)",tone:"red"},
  unknown:{label:"发信超时未知",labelEn:"Unknown (timed out)",tone:"yellow"},
};

const JOB_NAMES_BILINGUAL:Record<string,{label_zh:string;label_en:string}>={
  "report.render":{label_zh:"生成报告 PDF",label_en:"Render Report PDF"},
  "refund.approved":{label_zh:"执行已审批退款",label_en:"Execute Approved Refund"},
  "payment.checkout_expire":{label_zh:"关闭到期付款会话",label_en:"Expire Checkout Session"},
  "payment.stripe_settlement":{label_zh:"同步 Stripe 余额流水",label_en:"Sync Stripe Balance Transactions"},
  "report.published":{label_zh:"报告发布通知",label_en:"Report Published Notification"},
  "report.amended":{label_zh:"报告修订通知",label_en:"Report Amended Notification"},
  "ticket.reply":{label_zh:"客服回复通知",label_en:"Ticket Reply Notification"},
  "account.registered":{label_zh:"注册后续处理",label_en:"Account Registered Follow-up"},
  "package.received":{label_zh:"实收入仓通知",label_en:"Parcel Intake Notification"},
  "order.ready":{label_zh:"开检准备通知",label_en:"Order Ready for QC Notification"},
  "order.cancelled":{label_zh:"取消检查通知",label_en:"Order Cancelled Notification"},
  "dispatch.quoted":{label_zh:"发运报价通知",label_en:"Dispatch Quoted Notification"},
  "quote.offered":{label_zh:"人工报价通知",label_en:"Manual Quote Offered Notification"},
  "shipment.handed_over":{label_zh:"交接后通知",label_en:"Shipment Handover Notification"},
  "shipment.return_received":{label_zh:"退回实收通知",label_en:"Return Received Notification"},
  "payment.confirmed":{label_zh:"付款确认通知",label_en:"Payment Confirmed Notification"},
};
const JOB_SAFETY_NOTES_BILINGUAL:Record<string,{label_zh:string;label_en:string}>={
  "report.render":{
    label_zh:"幂等安全：基于已锁定的报告版本快照重新渲染 PDF 并校验 SHA-256，不会修改检查数据。",
    label_en:"Idempotent: re-renders PDF from locked report version snapshot and verifies SHA-256 without mutating inspection facts.",
  },
  "refund.approved":{
    label_zh:"幂等安全：使用退款单固定幂等键调用渠道原路退款，已成功退款不会重复扣款。",
    label_en:"Idempotent: issues provider refund with the refund record key; already settled refunds are never duplicated.",
  },
  "payment.checkout_expire":{
    label_zh:"幂等安全：仅关闭未入账的过期结账会话，已确认付款不受影响。",
    label_en:"Idempotent: closes only unsettled expired checkout sessions; confirmed payments are untouched.",
  },
  "payment.stripe_settlement":{
    label_zh:"按原环境只读查询 Stripe 流水，已导入的渠道流水不会重复入账。",
    label_en:"Read-only Stripe transaction sync scoped by environment; imported settlement rows are deduplicated.",
  },
};
export function OperationsDesk() {
  const zh = useLocale().locale === "zh-CN";
  const say = (cn: string, en: string) => zh ? cn : en;
  const {data,error,reload}=useLoad("/staff/admin/jobs");
  const workerOverview = useLoad("/staff/admin/jobs/overview");
  const reloadQueues = () => { reload(); workerOverview.reload(); };
  const [emailState,setEmailState]=useState("");
  const email=useLoad("/staff/admin/email-deliveries"+(emailState?"?state="+encodeURIComponent(emailState):""));
  const [reauth,setReauth]=useState(false);
  const [scheduled,setScheduled]=useState<string>();
  const [retriedEmail,setRetriedEmail]=useState<string>();
  return <>
    <div className="page-head"><h1>{say("后台作业与邮件通道恢复", "Background jobs and email recovery")}</h1>
      <p className="muted">{say("核对失败原因与通道状态，再执行受控恢复。", "Review failures and delivery status before taking recovery actions.")}</p>
      <div className="actions" style={{marginTop:8}}><Link className="button sm" href="/admin/reconciliation">{say("前往六维事实守恒对账中心 →", "Open reconciliation center →")}</Link></div></div>
    {error&&<ErrorBlock error={error}/>}
    {email.error&&<ErrorBlock error={email.error}/>}
    {email.data?.channel_alert?.message&&<div className="notice" role="alert"><strong>{say("邮件通道独立告警：", "Email channel alert: ")}</strong>{email.data.channel_alert.message}</div>}
    {!data&&!error&&<p role="status">{say("正在读取失败队列…", "Loading failed jobs…")}</p>}
    {data&&!error&&<Panel title={say("失败待处理作业队列", "Failed jobs requiring review")} subtitle={say("重排前会核对原尝试次数，避免并发重复重排。", "The attempt count is checked before rescheduling to prevent duplicate actions.")} badge={<button type="button" className="button sm" onClick={reloadQueues}>{say("刷新作业状态", "Refresh job status")}</button>}>
      {!data.rows.length&&<Empty>{say("当前没有失败作业需要处理。", "No failed jobs to review.")}</Empty>}
      {data.rows.map((job:Row)=>{
        const maxAtt=job.max_attempts??data.max_attempts;
        const categoryTranslation = job.translation_entity_type === "category_label_draft";
        const categoryRetryBlocked = categoryTranslation && (job.outcome_state === "unknown_outcome" ||
          job.translation_status === "running" || job.translation_status === "unknown_outcome");
        const queueRetryBlocked = job.lease_active === true || categoryRetryBlocked;
        const jobEntry = JOB_NAMES_BILINGUAL[job.type];
        const noteEntry = JOB_SAFETY_NOTES_BILINGUAL[job.type];
        return <details className="card" key={job.id+"-"+job.attempts}>
        <summary><span className="code">#{job.id}</span> · {categoryTranslation ? say("类目翻译", "Category translation") : (jobEntry ? (zh ? jobEntry.label_zh : jobEntry.label_en) : job.type)} · <Tag>
          {categoryRetryBlocked ? say("类目翻译：待核对", "Category translation: needs review")
            : job.lease_active === true ? say("正在执行", "In progress")
            : job.attempts>=maxAtt ? say("自动重试已耗尽", "Automatic attempts exhausted") : say("等待自动重试", "Waiting for automatic retry")}
        </Tag></summary>
        <p className="small muted" style={{margin:"8px 0"}}>{categoryTranslation
          ? say("类目翻译可能已发往供应商。正在处理或结果不明时，不可从通用队列重排。",
            "The translation may already have reached the provider. The standard queue cannot reschedule an active or unverified delivery.")
          : (noteEntry ? (zh ? noteEntry.label_zh : noteEntry.label_en) : say("先核对该作业的失败原因和处理状态，再决定是否重排。", "Review the reason for failure and the current outcome before rescheduling."))}</p>
        <Table headers={[say("已尝试","Attempts"), say("最近错误码","Last error"), say("下一自动重试","Next automatic retry"), say("关联订单","Related order")]} rows={[[
          `${job.attempts} / ${maxAtt}`,job.last_error??"—",categoryRetryBlocked
            ? say("不安排重发", "No resend scheduled") : job.lease_active === true ? say("正在执行", "In progress") : job.attempts>=maxAtt ? say("等待人工恢复", "Awaiting manual recovery") : stamp(job.next_attempt_at),
          job.order_number?<Link href={"/admin/orders/"+job.order_number}>{job.order_number}</Link>:"—",
        ]]}/>
        {categoryRetryBlocked && <p className="small"><a href="#worker-pool-outcomes">{say("查看运行池与外部结果核对", "Review worker queues and provider outcomes")}</a></p>}
        {!queueRetryBlocked && <Form label={say("重新安排原作业", "Reschedule the original job")} run={async fields=>{
          if(!window.confirm(say("确认已核对失败原因，并重新安排这个原作业？", "Have you reviewed the failure and confirmed rescheduling the original job?")))return;
          try {
            await request("/staff/admin/jobs/"+job.id+"/retry","POST",{attempts:job.attempts,reason:text(fields,"reason")});
            setScheduled(job.id);reloadQueues();
          } catch(e) {
            if(e instanceof RequestError&&e.code==="STAFF_REAUTH_REQUIRED")setReauth(true);
            throw e;
          }
        }}><label>{say("修复内容与重排依据", "What was fixed and why reschedule?")}<textarea name="reason" required minLength={4} maxLength={1000}/></label></Form>}
      </details>;
      })}
    </Panel>}
    <Panel title={say("邮件投递状态与退信抑制监测", "Email Delivery Status & Bounce Suppression")}>
      <StatusBanner tone="info" title={say("发送语义严格区分（禁止将「通道受理」等同于「客户收妥」）", "Delivery Semantics (Accepted != Inbox Delivered)")}>
        <strong>submitted</strong> {say("仅表示平台已交第三方邮件提供商受理，", "only means the message was accepted by the provider; ")}<strong>{say("不保证送达收件箱", "inbox delivery is not guaranteed")}</strong>{say("；仅当收到收件方网关送达回执后才会升格为 ", "; it upgrades to ")}<strong>delivered</strong>{say("。", " only after recipient-gateway confirmation.")}
      </StatusBanner>
      <div className="admin-toolbar" style={{marginTop:10}}>
        <label>{say("投递状态筛选", "Filter by Delivery State")}<select value={emailState} onChange={e=>setEmailState(e.target.value)}>
          <option value="">{say("全部投递状态","All delivery states")}</option>
          <option value="unknown">{say("发信超时未知 (unknown)","Timed out unknown (unknown)")}</option>
          <option value="deferred">{say("延后待重试 (deferred)","Deferred (deferred)")}</option>
          <option value="bounced">{say("硬退信 (bounced)","Hard bounce (bounced)")}</option>
          <option value="complained">{say("垃圾投诉 (complained)","Spam complaint (complained)")}</option>
          <option value="submitted">{say("已交第三方待确认送达 (submitted)","Submitted (submitted)")}</option>
          <option value="delivered">{say("网关确认已送达 (delivered)","Delivered (delivered)")}</option>
          <option value="queued">{say("本地排队中 (queued)","Queued (queued)")}</option>
        </select></label>
        <div className="actions">
          <button type="button" className="button sm" onClick={email.reload}>{say("刷新邮件状态", "Refresh Emails")}</button>
        </div>
      </div>
      {email.data&&!email.data.rows.length&&<Empty>{say("当前筛选条件下没有邮件投递记录。", "No email delivery records match the filter.")}</Empty>}
      {email.data?.rows.map((row:Row)=>{
        const tplEntry = JOB_NAMES_BILINGUAL[row.template];
        return <details className="card" key={row.id}>
          <summary><span className="code">{row.masked_email}</span> · {tplEntry ? (zh ? tplEntry.label_zh : tplEntry.label_en) : row.template} · {say("尝试","Attempt")} #{row.attempt} · <BizTag dict={EMAIL_STATE_ZH} value={row.state}/>{row.suppressed&&<> · <Tag tone="red">{say(`地址已抑制 (${row.delivery_state})`, `Suppressed (${row.delivery_state})`)}</Tag></>}</summary>
          <Table headers={[say("关联订单","Order"),say("第三方 MessageID","Provider Message ID"),say("邮箱地址健康度","Address Health"),say("错误码","Error Code"),say("状态语义","Status Meaning"),say("更新时间","Updated")]} rows={[[
            row.order_public_no?<Link className="code nowrap" href={"/admin/orders/"+row.order_public_no}>{row.order_public_no}</Link>:"—",
            <span key="m" className="code">{row.provider_message_id??"—"}</span>,
            row.delivery_state,
            row.error_code??"—",
            row.state==="submitted"?say("已交发信渠道，尚未确认客户端收箱","Handed to provider; inbox receipt unconfirmed"):row.state==="delivered"?say("收件方网关确认已妥投","Confirmed delivered by recipient gateway"):row.state,
            stamp(row.updated_at),
          ]]}/>
          {row.can_retry&&<Form label={say("新建下一投递尝试 (attempt + 1)", "Create Next Delivery Attempt (+1)")} run={async fields=>{
            try {
              await request("/staff/admin/email-deliveries/"+row.id+"/retry","POST",{attempt:row.attempt,reason:text(fields,"reason")});
              setRetriedEmail(row.id);email.reload();
            } catch(e) {
              if(e instanceof RequestError&&e.code==="STAFF_REAUTH_REQUIRED")setReauth(true);
              throw e;
            }
          }}><label>{say("核查结论与重发原因","Verification & Resend Reason")}<textarea name="reason" required minLength={4} maxLength={1000}/></label></Form>}
        </details>;
      })}
    </Panel>
    {scheduled&&<p className="notice" role="status">{say(`作业 #${scheduled} 已重新排队，处理结果请刷新核对。`, `Job #${scheduled} has been queued. Refresh to check the outcome.`)}</p>}
    {retriedEmail&&<p className="notice" role="status">{say(`邮件记录 ${retriedEmail} 已创建新投递尝试并加入队列。`, `Email delivery ${retriedEmail} queued for a new attempt.`)}</p>}
    {reauth&&<p className="notice"><Link href="/staff/login?next=%2Fadmin%2Foperations">{say("重新验证员工身份后继续", "Re-authenticate staff session to continue")}</Link></p>}
    <div id="worker-pool-outcomes"><WorkerPoolRuntimePanel overview={workerOverview} reloadQueues={reloadQueues}/></div>
    <SystemHealthAndRecoveryPanel/>
    <LaunchReadinessAndRehearsalPanel/>
    <OperationsGovernanceSection say={say}/>
  </>;
}

function SystemHealthAndRecoveryPanel() {
  const zh = useLocale().locale === "zh-CN";
  const say = (cn: string, en: string) => zh ? cn : en;
  const health=useLoad("/staff/admin/system-health");
  const h=health.data;
  const counts=h?.counts??{};
  const checks=h?.checks??{};
  const runs=h?.recovery_runs??h?.recent_recovery_runs??[];
  const statusTone=(status:string|undefined)=>
    status==="operational"?"green":status==="degraded"?"yellow":status==="unavailable"?"red":"gray";
  const statusLabel=(status:string|undefined)=>
    status==="operational"?say("正常 (Operational)","Operational"):status==="degraded"?say("降级/待迁 (Degraded)","Degraded"):status==="unavailable"?say("不可用 (Unavailable)","Unavailable"):say("未知/未实测 (Unknown)","Unknown / Unverified");
  const checkRows=[
    [say("数据库连通与延迟","Database Connectivity & Latency"), checks.database?.status, `${checks.database?.database_name??"—"} · ${say("延迟","Latency")} ${checks.database?.latency_ms??0} ms`],
    [say("数据库迁移版本","Database Migrations"), checks.migrations?.status, say(`已应用 ${checks.migrations?.applied_count??0} 个 · 最新 ${checks.migrations?.latest_migration??"—"}`, `Applied ${checks.migrations?.applied_count??0} · Latest ${checks.migrations?.latest_migration??"—"}`)],
    [say("不可变审计/冻结触发器","Immutable Audit/Hold Triggers"), checks.immutable_triggers?.status, say(`${checks.immutable_triggers?.count??(h?.immutable_triggers??[]).length} / ${checks.immutable_triggers?.expected??5} 个`, `${checks.immutable_triggers?.count??(h?.immutable_triggers??[]).length} / ${checks.immutable_triggers?.expected??5} triggers`)],
    [say("Outbox 异步作业队列","Outbox Async Job Queue"), checks.outbox_queue?.status, say(`待跑 ${checks.outbox_queue?.pending_count??counts.pending_jobs_count??0} · 重试中 ${checks.outbox_queue?.retrying_count??counts.failed_jobs_count??0} · 已耗尽 ${checks.outbox_queue?.exhausted_count??counts.exhausted_jobs_count??0}`, `Pending ${checks.outbox_queue?.pending_count??counts.pending_jobs_count??0} · Retrying ${checks.outbox_queue?.retrying_count??counts.failed_jobs_count??0} · Exhausted ${checks.outbox_queue?.exhausted_count??counts.exhausted_jobs_count??0}`)],
    [say("私有媒体存储后端","Private Media Storage Backend"), checks.media_storage?.status, `${checks.media_storage?.backend??"postgres_private_files_legacy"} · ${checks.media_storage?.object_count??counts.private_files_count??0} ${say("文件","file(s)")} (${checks.media_storage?.total_bytes??counts.private_files_bytes??0} B)`],
    [say("真实备份与隔离恢复","Backup & Isolated Restore Proof"), checks.backup_restore?.status, checks.backup_restore?.last_verified_at?`${say("最近实测","Last verified")} ${stamp(checks.backup_restore.last_verified_at)} · ${checks.backup_restore.last_backup_reference??"—"}`:say("尚未执行带 manifest SHA-256 实证的隔离恢复（手工登记不计为通过）","No isolated restore with manifest SHA-256 verified yet (manual logs do not pass)")],
  ];
  return <Panel title={say("分层系统健康、备份校验与真实隔离恢复", "Layered System Health, Backup Check & Isolated Restore")}>
    <p className="muted">{say("按库连通/迁移/不可变触发器/Outbox/媒体存储/真实隔离恢复六层分别评估状态（禁止仅凭触发器数宣布健康）。生产环境人工登记演练不修改活跃会话/用户并记为未验证。", "Evaluates DB, migrations, immutable triggers, outbox, storage, and isolated restore independently (never marks healthy from trigger counts alone). Manual production logs do not revoke active sessions.")}</p>
    {health.error&&<ErrorBlock error={health.error}/>}
    {h&&<>
      <div className="metric-strip" aria-label={say("系统健康与备份","System Health & Backups")}>
        <div className="metric"><span>{say("综合状态 / 就绪度","Overall / Readiness")}</span><strong><Tag tone={statusTone(h.overall_status)}>{statusLabel(h.overall_status)}</Tag></strong><small>{say("存活","Liveness")} {h.liveness??"operational"} · {say("就绪","Readiness")} {h.readiness??(h.healthy?"operational":"unavailable")}</small></div>
        <div className="metric"><span>{say("订单 / 已发布报告","Orders / Published Reports")}</span><strong>{counts.orders_count??0} / {counts.reports_count??0}</strong><small>{say("收款记录","Payments")} {counts.payments_count??0}</small></div>
        <div className="metric"><span>{say("待执行 / 失败 / 耗尽","Pending / Failed / Exhausted")}</span><strong>{counts.pending_jobs_count??0} / {counts.failed_jobs_count??0} / {counts.exhausted_jobs_count??0}</strong><small>{say("审计事件","Audit events")} {counts.audit_count??0}</small></div>
        <div className="metric"><span>{say("恢复记录 / 隔离实证","Recovery Runs / Restore Proof")}</span><strong>{runs.length}</strong><small>{say("实证状态：","Proof state: ")}<Tag tone={statusTone(checks.backup_restore?.status)}>{statusLabel(checks.backup_restore?.status)}</Tag></small></div>
      </div>
      <div style={{marginBottom:16}}>
        <Table
          headers={[say("健康检查维度","Health Layer"),say("实时状态","Live Status"),say("核验依据与阈值","Verification Evidence & Threshold")]}
          rows={checkRows.map(([name,st,detail])=>[
            <strong key={String(name)}>{name}</strong>,
            <Tag key={String(name)+"-st"} tone={statusTone(typeof st==="string"?st:undefined)}>{statusLabel(typeof st==="string"?st:undefined)}</Tag>,
            detail,
          ])}
        />
      </div>
      <div className="ops-columns">
        <div>
          <Form label={say("登记隔离备份恢复证据（需独立环境与清单哈希）", "Record Isolated Restore Proof (requires separate DB & manifest hashes)")} run={async f=>{
            const sess=text(f,"revoked_session_ids").split(",").map(s=>s.trim()).filter(Boolean);
            const manifestSha=text(f,"manifest_sha256").trim();
            const dumpSha=text(f,"dump_sha256").trim();
            const envFp=text(f,"environment_fingerprint").trim();
            await request("/staff/admin/recovery-runs","POST",{
              environment:text(f,"environment")||"staging-drill",
              backup_reference:text(f,"backup_reference"),
              rpo_seconds:Number(text(f,"rpo_seconds")||0),
              rto_seconds:Number(text(f,"rto_seconds")||60),
              revoked_session_ids:sess,
              ...(manifestSha?{manifest_sha256:manifestSha}:{}),
              ...(dumpSha?{dump_sha256:dumpSha}:{}),
              ...(envFp?{environment_fingerprint:envFp}:{}),
              notes:text(f,"notes"),
            });
            health.reload();
          }}>
            <div className="grid two">
              <label>{say("演练环境","Drill Environment")}<input name="environment" defaultValue="staging-drill" required/></label>
              <label>{say("备份快照编号","Backup Reference")}<input name="backup_reference" placeholder="pg-dump-20261127" required/></label>
            </div>
            <div className="grid two">
              <label>{say("实测 RPO（秒）","Measured RPO (s)")}<input name="rpo_seconds" type="number" defaultValue="0" min={0} required/></label>
              <label>{say("实测 RTO（秒）","Measured RTO (s)")}<input name="rto_seconds" type="number" defaultValue="45" min={0} required/></label>
            </div>
            <div className="grid two">
              <label>{say("恢复清单 SHA-256（可选，实证必填）","Manifest SHA-256 (required for verified proof)")}<input name="manifest_sha256" placeholder={say("64位十六进制哈希","64-char hex hash")}/></label>
              <label>{say("Dump 文件 SHA-256（可选，实证必填）","Dump SHA-256 (required for verified proof)")}<input name="dump_sha256" placeholder={say("64位十六进制哈希","64-char hex hash")}/></label>
            </div>
            <label>{say("隔离目标库指纹（可选，不可与当前主库同名）","Isolated Target Fingerprint (must differ from primary)")}<input name="environment_fingerprint" placeholder="qcw_restore_isolated"/></label>
            <label>{say("需重放撤销的会话 ID（逗号分隔，仅隔离演练有效）","Session IDs to Replay-Revoke (comma-separated, isolated only)")}<input name="revoked_session_ids"/></label>
            <label>{say("恢复核验说明","Verification Notes")}<textarea name="notes" rows={2}/></label>
          </Form>
        </div>
        <div>
          <Table headers={[say("演练编号","Run ID"),say("证据层级 / 环境 / 快照","Mode / Env / Backup"),say("状态","State"),say("RPO / RTO","RPO / RTO"),say("重放与对账摘要","Replay & Recon Summary"),say("时间","Time")]} rows={runs.map((r:Row)=>{
            const m=r.reconciliation??r.replay_manifest??{};
            const rec=m.payment_handover_reconciliation??{};
            const mode=m.evidence_mode??(m.verified?"isolated_test_drill":"manual_registration_unverified");
            return [
              <strong key="id" className="code">{r.id.slice(0,8)}</strong>,
              <span key="env"><span className="code">{mode}</span> · {m.environment??"staging-drill"} · <span className="code">{m.backup_reference??"—"}</span></span>,
              <Tag key="st" tone={m.production_verified?"green":m.verified?"blue":"yellow"}>{m.production_verified?"real_verified":m.verified?"test_drill":"unverified"}</Tag>,
              <span key="rt">{m.rpo_seconds??0}s / {m.rto_seconds??0}s</span>,
              <span key="rep">{say(`重放会话 ${m.replayed?.sessions_revoked??0} · 已付收费 ${rec.paid_charges_verified??0} · 交接批次 ${rec.shipments_handed_over_verified??0}`, `Sessions revoked ${m.replayed?.sessions_revoked??0} · Paid charges ${rec.paid_charges_verified??0} · Handover batches ${rec.shipments_handed_over_verified??0}`)}</span>,
              stamp(r.finished_at??r.started_at),
            ];
          })} empty={say("暂无恢复演练记录。", "No recovery runs recorded.")}/>
        </div>
      </div>
    </>}
  </Panel>;
}

const SCENARIO_LABELS_BILINGUAL:Record<string,{label_zh:string;label_en:string}>={
  set_1_standard:{label_zh:"第 1 组：入仓建档 → 标准质检 → 报告发布 → 处置与交接",label_en:"Set 1: Intake → Standard QC → Publish Report → Disposition & Handover"},
  set_2_weak_network:{label_zh:"第 2 组：移动端/手持端弱网与上传重试、扫码回读与库位移动",label_en:"Set 2: Mobile weak-network upload retry, scan readback & bin moves"},
  set_3_return_retain:{label_zh:"第 3 组：退回商家、留样与合包/拆包发运",label_en:"Set 3: Return to seller, retention & consolidate/split dispatch"},
  set_4_recovery_alerts:{label_zh:"第 4 组：退件实收、作业失败告警与恢复",label_en:"Set 4: Return receipt, job failure alerts & recovery"},
  three_carrier_30_items:{label_zh:"第 5 组：三承运商、30 件包裹与回执留痕实仓演练",label_en:"Set 5: 3 carriers, 30 parcels & signed handover rehearsal"},
};

const GATE_LABELS_BILINGUAL:Record<string,{label_zh:string;label_en:string}>={
  warehouse_address:{label_zh:"唯一启用默认公共收件仓址",label_en:"Single active default warehouse address"},
  legal_terms:{label_zh:"4 类协议与须知均存在已发布生效版本",label_en:"Published active versions across all 4 legal terms"},
  shipping_rates:{label_zh:"当前生效运费版本已正式发布",label_en:"Active shipping rate version published"},
  catalog_purity:{label_zh:"至少有一项正式可售服务，目录仅开放已准入品类",label_en:"At least one production service; catalog exposes only approved categories"},
  legal_entity_configured:{label_zh:"香港法律主体与客服邮箱已配置",label_en:"HK legal entity & support email configured"},
  recovery_drill_verified:{label_zh:"备份恢复与对账演练已验证",label_en:"Backup recovery & reconciliation drill verified"},
  rehearsal_sets_completed:{label_zh:"实仓演练须独立复核，手工登记不作签收",label_en:"Real-warehouse rehearsals require independent review (no self-report)"},
  no_exhausted_jobs:{label_zh:"无耗尽重试的积压后台作业",label_en:"Zero exhausted background jobs"},
  oidc_configured:{label_zh:"Google / Microsoft OIDC 正式回调已就绪",label_en:"Google / Microsoft OIDC callbacks ready"},
  email_live:{label_zh:"正式发信通道已启用",label_en:"Live email delivery enabled"},
  stripe_live:{label_zh:"Stripe Live 密钥、Webhook 与收款开关已就绪",label_en:"Stripe Live keys, webhook & switch ready"},
  kuaidi100_live:{label_zh:"快递100 正式查询与 HTTPS 回调已就绪",label_en:"Kuaidi100 live API & HTTPS callback ready"},
};

function LaunchReadinessAndRehearsalPanel() {
  const zh = useLocale().locale === "zh-CN";
  const say = (cn: string, en: string) => zh ? cn : en;
  const readiness=useLoad("/staff/admin/launch-readiness");
  const d=readiness.data;
  return <><Panel title={say("实仓演练归档与生产上线门禁", "Real-Warehouse Rehearsals & Production Go-Live Gates")}>
    <p className="muted">{say("登记实仓与预发布演练草稿（不计入独立验收）、香港运营主体配置、在途订单/批次/库存预检，以及生产上线门禁逐项签署（缺任一项即锁定为预发布 staging_only）。", "Register rehearsal drafts (not counted as independent signoff), configure HK legal entity, inspect in-flight load, and review go-live gates (stays staging_only if any gate misses).")}</p>
    {readiness.error&&<ErrorBlock error={readiness.error}/>}
    {d&&<>
      <div className="metric-strip" aria-label={say("上线门禁摘要","Go-Live Gates Summary")}>
        <div className="metric"><span>{say("当前生效运行模式","Effective Mode")}</span><strong>{d.effective_mode==="production"?say("正式生产 (production)","Production"):say("预发布保护 (staging_only)","Staging Protected (staging_only)")}</strong><small>{d.all_gates_satisfied?say("上线门禁全部满足","All launch gates satisfied"):say(`缺 ${d.missing_gates.length} 项维持预发布`, `${d.missing_gates.length} missing; held in staging_only`)}</small></div>
        <div className="metric"><span>{say("演练登记","Rehearsal Logs")}</span><strong>{say(`${d.rehearsal_coverage.registration_count} 条`, `${d.rehearsal_coverage.registration_count} run(s)`)}</strong><small>{say("待独立核验，不代表现场通过","Pending review; not live acceptance")}</small></div>
        <div className="metric"><span>{say("在途订单 / 批次","In-Flight Orders / Batches")}</span><strong>{d.in_flight_summary.in_flight_orders} / {d.in_flight_summary.in_flight_batches}</strong><small>{say(`在库实物 ${d.in_flight_summary.stored_items} 件`, `${d.in_flight_summary.stored_items} stored item(s)`)}</small></div>
        <div className="metric"><span>{say("香港运营主体","HK Legal Entity")}</span><strong>{d.legal_entity?.entity_name??say("待配置","Unconfigured")}</strong><small>BR: {d.legal_entity?.br_number??"—"}</small></div>
      </div>

      <Table
        headers={[say("上线门禁项","Launch Gate"),say("门禁代码","Gate Code"),say("当前状态","Status")]}
        rows={Object.entries(d.gates as Record<string,boolean>).map(([k,ok])=>{
          const g = GATE_LABELS_BILINGUAL[k];
          return [
            g ? (zh ? g.label_zh : g.label_en) : k,
            <span className="code">{k}</span>,
            <Tag>{ok?say("已就绪 (PASS)","Ready (PASS)"):say("待补齐 (HOLD)","Pending (HOLD)")}</Tag>,
          ];
        })}
      />

      <div className="ops-columns">
        <div>
          <Form label={say("登记演练草稿","Register Rehearsal Draft")} run={async f=>{
            const carriers=text(f,"carrier_codes").split(",").map(s=>s.trim()).filter(Boolean);
            await request("/staff/admin/rehearsal-runs","POST",{
              scenario:text(f,"scenario"),
              environment:text(f,"environment"),
              media_count:Number(text(f,"media_count")||0),
              carrier_codes:carriers,
              reverified:false,
              passed:false,
              notes:text(f,"notes"),
            });
            readiness.reload();
          }}>
            <label>{say("演练场景","Rehearsal Scenario")}<select name="scenario" defaultValue="set_1_standard">
              {Object.entries(SCENARIO_LABELS_BILINGUAL).map(([k,v])=><option key={k} value={k}>{zh?v.label_zh:v.label_en}</option>)}
            </select></label>
            <div className="grid two">
              <label>{say("环境隔离标识","Environment Scope")}<select name="environment" defaultValue="staging">
                <option value="staging">{say("预发布隔离演练 (staging)","Staging drill (staging)")}</option>
                <option value="real_warehouse">{say("实仓现场演练 (real_warehouse)","Real warehouse drill (real_warehouse)")}</option>
              </select></label>
              <label>{say("报备照片/PDF 数量","Reported Photo/PDF Count")}<input name="media_count" type="number" defaultValue="0" min={0} required/></label>
            </div>
            <label>{say("涉及承运商编码（逗号分隔）","Carrier Codes (comma-separated)")}<input name="carrier_codes" placeholder="sf,yto,zto"/></label>
            <p className="muted">{say("登记后仍需独立复核人核对候选版本、班次、设备、实际操作人及原件。通过状态不能手工填写。", "After logging, an independent reviewer must still verify candidate SHA, shift, devices, operators, and original files. Pass flags cannot be self-declared.")}</p>
            <label>{say("单号、包裹号、运单号与回执归档说明","Order / Parcel / Tracking & Receipt Notes")}<textarea name="notes" rows={2} required minLength={4}/></label>
          </Form>

          <Form label={say("配置香港法律主体信息","Configure HK Legal Entity")} run={async f=>{
            await request("/staff/admin/legal-entity","POST",{
              entity_name:text(f,"entity_name"),
              entity_address:text(f,"entity_address"),
              br_number:text(f,"br_number"),
              support_email:text(f,"support_email"),
            });
            readiness.reload();
          }}>
            <div className="grid two">
              <label>{say("香港公司法定名称","HK Legal Entity Name")}<input name="entity_name" defaultValue={d.legal_entity?.entity_name??"QC Warehouse Limited"} required/></label>
              <label>{say("商业登记证号码 (BR No.)","Business Registration No. (BR)")}<input name="br_number" defaultValue={d.legal_entity?.br_number??""} placeholder="HK-BR-00000000" required/></label>
            </div>
            <div className="grid two">
              <label>{say("香港注册/运营地址","HK Registered/Operating Address")}<input name="entity_address" defaultValue={d.legal_entity?.entity_address??""} required/></label>
              <label>{say("官方客服与法务邮箱","Official Support & Legal Email")}<input name="support_email" type="email" defaultValue={d.legal_entity?.support_email??"support@qcwarehouse.com"} required/></label>
            </div>
          </Form>
        </div>

        <div>
          <Form label={say("签署上线决定与首单开放控制","Launch Decision Signoff & First-Order Gate")} run={async f=>{
            await request("/staff/admin/launch-signoff","POST",{
              target_mode:text(f,"target_mode"),
              rollback_contact:text(f,"rollback_contact"),
              first_order_invite_enabled:f.get("first_order_invite_enabled")==="on",
              live_penny_test_ref:text(f,"live_penny_test_ref")||undefined,
              notes:text(f,"notes"),
            });
            readiness.reload();
          }}>
            <div className="grid two">
              <label>{say("目标发布模式","Target Release Mode")}<select name="target_mode" defaultValue={d.signoff?.target_mode??"staging_only"}>
                <option value="staging_only">{say("维持预发布 (staging_only)","Hold in staging (staging_only)")}</option>
                <option value="production">{say("申请开放正式生产 (production)","Request production go-live (production)")}</option>
              </select></label>
              <label>{say("回退负责人与紧急联络方式","Rollback Owner & Emergency Contact")}<input name="rollback_contact" defaultValue={d.signoff?.rollback_contact??"ops-lead@qcwarehouse.com"} required/></label>
            </div>
            <div className="grid two">
              <label>{say("真实小额付款/退款留证号（选填）","Live Penny-Test / Refund Ref (Optional)")}<input name="live_penny_test_ref" defaultValue={d.signoff?.live_penny_test_ref??""}/></label>
              <label><input type="checkbox" name="first_order_invite_enabled" defaultChecked={Boolean(d.signoff?.first_order_invite_enabled)}/> {say("允许受邀客户首单跟进","Allow invited customer first-order onboarding")}</label>
            </div>
            <label>{say("门禁核对与签署结论","Gate Verification & Signoff Notes")}<textarea name="notes" rows={2} required minLength={4} defaultValue={d.signoff?.notes??""}/></label>
          </Form>

          <Table
            headers={[say("演练场景","Scenario"),say("环境","Env"),say("证据数 / 承运商","Media / Carriers"),say("复验 / 结论","Review / Status"),say("归档摘要","Notes"),say("时间","Time")]}
            rows={(d.rehearsal_runs??[]).map((r:Row)=>{
              const sc = SCENARIO_LABELS_BILINGUAL[r.scenario];
              return [
                sc ? (zh ? sc.label_zh : sc.label_en) : r.scenario,
                <Tag>{r.environment}</Tag>,
                <span>{say(`${r.media_count} 份`, `${r.media_count} file(s)`)} · {(r.carrier_codes??[]).join(",")||"—"}</span>,
                <Tag>{r.reported_passed?say("历史自报，未独立核验","Self-reported, unverified"):say("登记草稿，未独立核验","Draft logged, unverified")}</Tag>,
                r.notes,
                stamp(r.recorded_at),
              ];
            })}
            empty={say("尚未登记实仓或预发布演练记录。", "No staging or real-warehouse rehearsal runs recorded.")}
          />
        </div>
      </div>
    </>}
  </Panel>
  <AdminCaptureVerificationPanel/>
  <AdminCaptureChannelsPanel/>
  </>;
}

function WorkerPoolRuntimePanel({overview, reloadQueues}: {overview: ReturnType<typeof useLoad>; reloadQueues: () => void}) {
  const zh = useLocale().locale === "zh-CN";
  const say = (cn: string, en: string) => zh ? cn : en;
  const d = overview.data;
  const [opMsg, setOpMsg] = useState<string>();
  const [opErr, setOpErr] = useState<string>();

  const runSchedAction = async (jobKey: string, action: "pause" | "resume" | "run-now") => {
    setOpErr(undefined);
    try {
      const payload = action === "pause"
        ? { reason: "Paused from Operations Console" }
        : { reason: "Triggered from Operations Console" };
      await request(`/staff/admin/jobs/schedules/${jobKey}/${action}`, "POST", payload);
      setOpMsg(say(`定时任务 ${jobKey} 操作 (${action}) 已执行。`, `Scheduled job ${jobKey}: ${action} completed.`));
      overview.reload();
    } catch (e) {
      setOpErr(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <Panel
      title={say("多池运行、心跳、死信与调度", "Worker pools, heartbeats, dead letters and schedules")}
      subtitle={say("分别核对各执行池、失租、外部结果不明及定时任务。", "Review individual pools, expired leases, unknown provider outcomes and scheduled jobs.")}
      badge={<button type="button" className="button sm" onClick={reloadQueues}>{say("刷新运行池", "Refresh worker queues")}</button>}
    >
      {overview.error && <ErrorBlock error={overview.error} />}
      {opErr && <ErrorBlock error={opErr} />}
      {opMsg && <p className="notice" role="status">{opMsg}</p>}
      {d && (
        <>
          <div className="metric-strip" aria-label={say("多池实时队列概览", "Live worker queue overview")}>
            <div className="metric">
              <span>{say("全站维护暂停", "Maintenance pause")}</span>
              <strong>{d.maintenance_mode ? say("已暂停定时副作用", "Scheduled side effects paused") : say("正常运行中", "Operating normally")}</strong>
              <small>{say("渲染", "Render")} {d.secondary_queues?.render_pending ?? 0} · OCR {d.secondary_queues?.ocr_pending ?? 0}</small>
            </div>
            <div className="metric">
              <span>{say("AI 翻译 / 隐私归档 / WhatsApp", "AI translation / Privacy exports / WhatsApp")}</span>
              <strong>{d.secondary_queues?.ai_pending ?? 0} / {d.secondary_queues?.privacy_pending ?? 0} / {d.secondary_queues?.wa_queued ?? 0}</strong>
              <small>{say("独立分池隔离执行", "Run in separate worker pools")}</small>
            </div>
            <div className="metric">
              <span>{say("活跃心跳进程", "Active worker heartbeats")}</span>
              <strong>{(d.heartbeats ?? []).length}</strong>
              <small>{say("含执行池与调度器", "Worker pools and scheduler")}</small>
            </div>
            <div className="metric">
              <span>{say("待处置 / 结果不明", "Actionable / Unknown jobs")}</span>
              <strong>{(d.actionable_jobs ?? []).length}</strong>
              <small>{say("脱敏摘要与业务链接", "Redacted summaries and related links")}</small>
            </div>
          </div>

          <Table
            headers={zh ? ["执行池", "优先级", "活跃租约 / 并发上限", "待跑 / 重试中", "死信 / 结果不明", "24h 完成 / 最老等待"] : ["Pool", "Priority", "Leases / Limit", "Pending / Retrying", "Dead letters / Unknown", "Done in 24h / Oldest wait"]}
            rows={(d.pools ?? []).map((p: Row) => [
              <span key="p" className="code">{p.pool}</span>,
              p.priority,
              `${p.leased_active_count ?? 0} / ${p.max_concurrency}`,
              `${p.pending_count ?? 0} / ${p.retry_wait_count ?? 0}`,
              `${p.exhausted_count ?? 0} / ${p.unknown_outcome_count ?? 0}`,
              `${p.completed_last_24h ?? 0} · ${p.oldest_pending_age_seconds ?? 0}s`,
            ])}
          />

          <div className="ops-columns" style={{ marginTop: 12 }}>
            <div>
              <Table
                headers={zh ? ["Worker ID", "所属池", "状态", "活跃 / 上限", "RSS / Heap (MB)", "最近心跳"] : ["Worker ID", "Pool", "Status", "Active / Limit", "RSS / Heap (MB)", "Last heartbeat"]}
                rows={(d.heartbeats ?? []).map((h: Row) => [
                  <span key="w" className="code">{h.worker_id}</span>,
                  h.pool,
                  <Tag key="s">{h.status}</Tag>,
                  `${h.active_jobs} / ${h.max_concurrency}`,
                  `${h.rss_mb} / ${h.heap_used_mb}`,
                  stamp(h.last_heartbeat_at),
                ])}
                empty={say("暂无 Worker 心跳记录。", "No worker heartbeats yet.")}
              />
            </div>

            <div>
              <Table
                headers={zh ? ["定时任务", "池", "周期", "状态 / 漏跑", "上次影响 / 耗时", "操作"] : ["Scheduled job", "Pool", "Interval", "Status / Missed", "Last affected / Duration", "Actions"]}
                rows={(d.scheduled_jobs ?? []).map((s: Row) => [
                  <span key="k" className="code">{s.job_key}</span>,
                  s.pool,
                  `${s.interval_seconds}s`,
                  <span>{s.paused ? "paused" : s.last_status} (missed:{s.missed_runs_detected ?? 0})</span>,
                  `${s.last_affected_count ?? 0} (${s.last_duration_ms ?? 0}ms)`,
                  <div className="actions" key="a">
                    {s.paused
                      ? <button type="button" className="button sm" onClick={() => runSchedAction(s.job_key, "resume")}>{say("恢复", "Resume")}</button>
                      : <button type="button" className="button sm" onClick={() => runSchedAction(s.job_key, "pause")}>{say("暂停", "Pause")}</button>}
                    {!s.paused && (
                      <button type="button" className="button sm" onClick={() => runSchedAction(s.job_key, "run-now")}>{say("立即触发", "Run now")}</button>
                    )}
                  </div>,
                ])}
              />
            </div>
          </div>

          {(d.actionable_jobs ?? []).map((j: Row) => {
            const categoryTranslation = j.translation_entity_type === "category_label_draft";
            const categoryCancellationBlocked = categoryTranslation &&
              (j.translation_status === "running" || j.translation_status === "unknown_outcome");
            return <details className="card" key={"op-" + j.id}>
              <summary>
                <span className="code">#{j.id}</span> · {categoryTranslation ? (zh ? "类目翻译" : "Category translation") : j.type}
                {" · "}{say("池", "Pool")} <span className="code">{j.pool}</span>
                {" · "}{say("结果态", "Outcome")} <Tag>{j.outcome_state}</Tag>
                {" · "}{say("尝试", "Attempts")} {j.attempts}
              </summary>
              <p className="small muted">{say("脱敏摘要：", "Redacted details: ")}<span className="code">{JSON.stringify(j.payload_summary ?? {})}</span>{j.business_link ? <> · <Link href={j.business_link}>{say("跳转关联业务模块 →", "Open linked record →")}</Link></> : null}</p>
              {categoryTranslation && (
                <p className="small"><Link href="/admin/translations">{zh ? "查看翻译与审核" : "View translations and reviews"}</Link>
                  {" · "}<Link href="/admin/integrations/ai">{zh ? "查看 AI 调用与费用汇总" : "View AI calls and cost summary"}</Link></p>
              )}
              {categoryTranslation && j.outcome_state === "unknown_outcome" && (
                <p className="small muted">{zh
                  ? "核对供应商回执或查询记录后，只记录这条技术队列的外部结果。此操作不重发翻译、不补写译文，也不确认费用。供应商结果未明时，请勿提交，保留待核对状态。只填写脱敏引用，不填 API 密钥或客户信息。"
                  : "Check provider evidence before recording the outcome of this queue entry. This does not resend the translation, create translated text, or reconcile charges. Do not submit if the provider outcome is still unknown. Provide only a redacted reference, not API keys or customer data."}</p>
              )}
              {j.outcome_state === "unknown_outcome" ? (
                <Form label={categoryTranslation
                  ? say("记录类目翻译外部状态（不重发）", "Record category translation outcome (no resend)")
                  : say("外部状态对账与授权（禁止盲目重放）", "External Outcome Reconciliation (No Blind Replay)")} idempotent={categoryTranslation} run={async (f, key) => {
                  await request(`/staff/admin/jobs/${j.id}/reconcile-unknown`, "POST", {
                    external_status: text(f, "external_status"),
                    operator_approved_replay: !categoryTranslation && f.get("operator_approved_replay") === "on",
                    evidence_note: text(f, "evidence_note"),
                  }, key);
                  if (categoryTranslation) setOpMsg(say(
                    `已记录队列项 #${j.id} 的外部结果，未重发翻译或核销费用。`,
                    `Recorded the provider outcome for queue entry #${j.id}. Translation was not resent and charges were not reconciled.`,
                  ));
                  reloadQueues();
                }}>
                  <label>{say("外部实际状态", "Actual provider outcome")}
                    <select name="external_status" defaultValue={categoryTranslation ? "" : "confirmed_applied"} required>
                      {categoryTranslation && <option value="" disabled>{say("请选择已核对的状态", "Select the verified outcome")}</option>}
                      <option value="confirmed_applied">{say("外部已确认完成（confirmed_applied）", "Provider confirmed completion")}</option>
                      <option value="confirmed_not_sent">{say("外部确认未执行（confirmed_not_sent）", "Provider confirmed no execution")}</option>
                      {!categoryTranslation && <option value="still_unknown">{say("仍未明（still_unknown）", "Still unknown")}</option>}
                    </select>
                  </label>
                  {!categoryTranslation && <label><input type="checkbox" name="operator_approved_replay" /> {say("人工已复核并显式批准安全重放", "Operator reviewed and explicitly approved safe replay")}</label>}
                  <label>{say("对账凭据说明", "Provider evidence note")}<input name="evidence_note" required minLength={4} maxLength={1000} /></label>
                </Form>
              ) : categoryCancellationBlocked ? (
                <p className="small muted">{say("翻译仍在处理中或外部结果尚未确认，不能取消此队列项。",
                  "This queue entry cannot be cancelled while translation is active or the provider outcome is unknown.")}</p>
              ) : (
                <Form label={categoryTranslation ? say("受控取消该类目翻译滞留队列项", "Cancel this stalled queue entry") : say("受控取消该滞留/死信作业", "Cancel stalled/dead-letter job")} run={async (f) => {
                  await request(`/staff/admin/jobs/${j.id}/cancel`, "POST", {
                    reason: text(f, "reason"),
                    expected_attempts: j.attempts,
                  });
                  reloadQueues();
                }}>
                  <label>{categoryTranslation ? say("取消原因与审计说明", "Reason and audit note") : say("取消原因与审计说明", "Cancellation reason & audit note")}<input name="reason" required minLength={4} /></label>
                </Form>
              )}
            </details>;
          })}
        </>
      )}
    </Panel>
  );
}

function OperationsGovernanceSection({ say }: { say: (cn: string, en: string) => string }) {
  const entitiesLoad = useLoad("/staff/admin/legal-entities");
  const merchantsLoad = useLoad("/staff/admin/merchant-instances");
  const readinessLoad = useLoad("/staff/admin/opening-readiness");
  const closureLoad = useLoad("/staff/admin/order-closure-policy");
  const [govMsg, setGovMsg] = useState("");
  const [govErr, setGovErr] = useState<string | null>(null);
  const toErr = (e: unknown) => (e instanceof Error ? e.message : say("操作失败", "Operation failed"));

  const entities = (entitiesLoad.data?.entities ?? []) as Row[];
  const merchants = (merchantsLoad.data?.instances ?? []) as Row[];
  const readiness = readinessLoad.data as Row | undefined;
  const closurePolicy = closureLoad.data as Row | undefined;
  const reloadAll = () => {
    entitiesLoad.reload();
    merchantsLoad.reload();
    readinessLoad.reload();
    closureLoad.reload();
  };

  const readinessCaps = readiness?.capabilities ? Object.entries(readiness.capabilities as Record<string, Row>) : [];
  const capLabels: Record<string, [string, string]> = {
    google_oidc: ["Google 登录", "Google Sign-In"],
    microsoft_oidc: ["Microsoft 登录", "Microsoft Sign-In"],
    stripe_live: ["Stripe 正式收单", "Stripe Live Payments"],
    legal_entity: ["营业主体信息", "Legal Entity"],
    default_warehouse: ["默认公共仓址", "Default Warehouse"],
    email_primary: ["主发信通道", "Primary Email Channel"],
    kuaidi100_logistics: ["快递100物流", "Kuaidi100 Logistics"],
    paypal_manual: ["PayPal 人工核对（备用）", "PayPal Manual (Backup)"],
    ocr_paddle: ["OCR 辅助识别", "OCR Assist"],
  };
  const entityStatusLabels: Record<string, [string, string]> = {
    draft: ["草稿", "Draft"],
    active: ["已激活", "Active"],
    retired: ["已停用", "Retired"],
  };
  const merchantStatusLabels: Record<string, [string, string]> = {
    accepting_new: ["接收新单", "Accepting New"],
    legacy_only: ["仅存量", "Legacy Only"],
    paused: ["已暂停", "Paused"],
    revoked: ["已吊销", "Revoked"],
    retired: ["已退役", "Retired"],
  };

  return (
    <Panel
      title={say("开业就绪矩阵与商事治理", "Opening Readiness & Commercial Governance")}
      subtitle={say("管理法定主体、收款商户实例、开业核心检查项与订单关闭策略（高危写操作需近期多因素认证）", "Manage legal entities, payment merchant instances, launch readiness checks, and order closure policy")}
      badge={<button type="button" className="button sm" onClick={reloadAll}>{say("刷新治理状态", "Refresh Governance")}</button>}
    >
      {govErr ? <ErrorBlock error={govErr} /> : null}
      {govMsg ? <p className="notice ok" role="status">{govMsg}</p> : null}

      <div className="stack-xs">
        <strong>{say("开业必要能力就绪矩阵", "Opening Readiness Matrix")}</strong>
        {readinessLoad.error ? (
          <ErrorBlock error={readinessLoad.error} />
        ) : !readiness ? (
          <p className="small muted">{say("正在读取开业就绪检查…", "Loading opening readiness…")}</p>
        ) : (
          <>
            <div className="row wrap small">
              <Tag tone={readiness.all_required_configured ? "green" : "yellow"}>
                {readiness.all_required_configured
                  ? say("必填项已就绪（仍需业务审批放行）", "Required items configured (approval pending)")
                  : say(`缺少必填项 (${Array.isArray(readiness.missing_required) ? readiness.missing_required.length : 0})`, `Missing required (${Array.isArray(readiness.missing_required) ? readiness.missing_required.length : 0})`)}
              </Tag>
              <Tag tone={readiness.opening_approved ? "green" : "gray"}>
                {readiness.opening_approved ? say("已批准开放经营", "Approved for launch") : say("未最终批准放行", "Not approved for production launch")}
              </Tag>
              {readiness.demo_mode && <Tag tone="yellow">{say("演示模式开启", "Demo mode active")}</Tag>}
            </div>
            <div className="metric-grid">
              {readinessCaps.map(([key, entry]) => {
                const lbl = capLabels[key] ?? [key, key];
                const ok = Boolean(entry.configured ?? entry.enabled);
                return (
                  <div className="metric-card" key={key}>
                    <span>{say(lbl[0], lbl[1])}</span>
                    <strong>{ok ? say("已配置", "Configured") : say("未就绪", "Missing")}</strong>
                    <span className="small muted">
                      {entry.tier === "required"
                        ? say("必填能力", "Required")
                        : entry.tier === "conditional"
                          ? say("条件开启", "Conditional")
                          : say("可选能力", "Optional")}
                    </span>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>

      <hr />

      <div className="grid two">
        <div className="stack-xs">
          <strong>{say("收款主体与主体资质", "Legal Entities")}</strong>
          {entitiesLoad.error ? <ErrorBlock error={entitiesLoad.error} /> : (
            <Table
              headers={[say("编码", "Code"), say("法定名称", "Legal Name"), say("状态", "Status"), say("操作", "Actions")]}
              empty={say("暂无法定主体记录。", "No legal entities yet.")}
              rows={entities.map((ent) => {
                const st = entityStatusLabels[String(ent.status)] ?? [String(ent.status), String(ent.status)];
                return [
                  <code className="code" key="c">{String(ent.entity_code ?? "")}</code>,
                  <span key="n">{String(ent.legal_name ?? ent.public_trade_name ?? "")}{ent.is_default_for_new_orders ? ` (${say("默认", "Default")})` : ""}</span>,
                  <Tag key="s" tone={ent.status === "active" ? "green" : ent.status === "retired" ? "gray" : "yellow"}>{say(st[0], st[1])}</Tag>,
                  <div className="row wrap" key="a">
                    {ent.status === "draft" && (
                      <Action sm run={async () => {
                        setGovErr(null); setGovMsg("");
                        try {
                          await request(`/staff/admin/legal-entities/${ent.id}/activate`, "POST", {});
                          setGovMsg(say(`主体 ${ent.entity_code} 已激活。`, `Legal entity ${ent.entity_code} activated.`));
                          reloadAll();
                        } catch (e) { setGovErr(toErr(e)); }
                      }}>{say("激活", "Activate")}</Action>
                    )}
                    {ent.status !== "retired" && (
                      <Action sm run={async () => {
                        setGovErr(null); setGovMsg("");
                        try {
                          await request(`/staff/admin/legal-entities/${ent.id}/retire`, "POST", {});
                          setGovMsg(say(`主体 ${ent.entity_code} 已停用。`, `Legal entity ${ent.entity_code} retired.`));
                          reloadAll();
                        } catch (e) { setGovErr(toErr(e)); }
                      }}>{say("停用", "Retire")}</Action>
                    )}
                  </div>,
                ];
              })}
            />
          )}
          <details>
            <summary className="button sm">{say("新建主体草稿", "New Legal Entity Draft")}</summary>
            <Form label={say("创建主体草稿", "Create Legal Entity Draft")} run={async (f) => {
              setGovErr(null); setGovMsg("");
              await request("/staff/admin/legal-entities", "POST", {
                entity_code: text(f, "entity_code"),
                entity_type: text(f, "entity_type"),
                public_trade_name: text(f, "public_trade_name"),
                legal_name: text(f, "legal_name"),
                jurisdiction: text(f, "jurisdiction"),
                registration_no: text(f, "registration_no") || undefined,
                tax_id: text(f, "tax_id") || undefined,
                contact_email: text(f, "contact_email"),
                service_address: text(f, "service_address"),
              });
              setGovMsg(say("主体草稿已创建，请复核后激活。", "Legal entity draft created."));
              reloadAll();
            }}>
              <label>{say("主体编码", "Entity Code")}<input name="entity_code" required minLength={2} maxLength={40} placeholder="QCW-HK-01" /></label>
              <label>{say("主体类型", "Entity Type")}
                <select name="entity_type" defaultValue="company">
                  <option value="company">{say("企业公司", "Company")}</option>
                  <option value="sole_proprietor">{say("个体工商户", "Sole Proprietor")}</option>
                  <option value="individual_operator">{say("个人经营者", "Individual Operator")}</option>
                </select>
              </label>
              <label>{say("对外商号", "Public Trade Name")}<input name="public_trade_name" required /></label>
              <label>{say("法定名称", "Legal Name")}<input name="legal_name" required /></label>
              <label>{say("注册司法辖区", "Jurisdiction")}<input name="jurisdiction" required placeholder="HK / CN / US" /></label>
              <label>{say("注册号 / BR 号（公司必填）", "Registration No.")}<input name="registration_no" /></label>
              <label>{say("税号（选填）", "Tax ID (Optional)")}<input name="tax_id" /></label>
              <label>{say("公开联系邮箱", "Contact Email")}<input name="contact_email" type="email" required /></label>
              <label>{say("法律送达地址", "Service Address")}<input name="service_address" required minLength={6} /></label>
            </Form>
          </details>
        </div>

        <div className="stack-xs">
          <strong>{say("收款商户实例", "Merchant Instances")}</strong>
          {merchantsLoad.error ? <ErrorBlock error={merchantsLoad.error} /> : (
            <Table
              headers={[say("实例", "Instance"), say("渠道/环境", "Provider / Env"), say("状态", "Status"), say("流转", "Transition")]}
              empty={say("暂无商户实例。", "No merchant instances yet.")}
              rows={merchants.map((m) => {
                const st = merchantStatusLabels[String(m.status)] ?? [String(m.status), String(m.status)];
                return [
                  <span key="c"><code className="code">{String(m.instance_code ?? "")}</code>{m.is_primary_for_new_orders ? " ★" : ""}</span>,
                  <span key="p">{`${String(m.provider)} (${String(m.environment)})`}</span>,
                  <Tag key="s" tone={m.status === "accepting_new" ? "green" : m.status === "paused" ? "yellow" : "gray"}>{say(st[0], st[1])}</Tag>,
                  <Form key="f" label={say("更新状态", "Update Status")} run={async (f) => {
                    setGovErr(null); setGovMsg("");
                    await request(`/staff/admin/merchant-instances/${m.id}/status`, "POST", {
                      status: text(f, "status"),
                      reason: text(f, "reason"),
                    });
                    setGovMsg(say(`商户 ${m.instance_code} 状态已更新。`, `Merchant ${m.instance_code} status updated.`));
                    reloadAll();
                  }}>
                    <select name="status" defaultValue={String(m.status ?? "accepting_new")}>
                      <option value="accepting_new">{say("接收新单", "Accepting New")}</option>
                      <option value="legacy_only">{say("仅存量", "Legacy Only")}</option>
                      <option value="paused">{say("暂停", "Paused")}</option>
                      <option value="revoked">{say("吊销", "Revoked")}</option>
                      <option value="retired">{say("退役", "Retired")}</option>
                    </select>
                    <input name="reason" required minLength={3} placeholder={say("变更原因", "Reason")} />
                  </Form>,
                ];
              })}
            />
          )}
          <details>
            <summary className="button sm">{say("绑定新商户实例", "Add Merchant Instance")}</summary>
            <Form label={say("创建商户实例", "Create Merchant Instance")} run={async (f) => {
              setGovErr(null); setGovMsg("");
              const currencies = text(f, "supported_currencies").split(",").map((s) => s.trim().toUpperCase()).filter((s): s is "USD" | "CNY" => s === "USD" || s === "CNY");
              await request("/staff/admin/merchant-instances", "POST", {
                instance_code: text(f, "instance_code"),
                provider: text(f, "provider"),
                environment: text(f, "environment"),
                legal_entity_id: text(f, "legal_entity_id"),
                external_account_id: text(f, "external_account_id"),
                supported_currencies: currencies.length ? currencies : ["USD"],
                settlement_account_masked: text(f, "settlement_account_masked"),
                status: text(f, "status"),
                is_primary_for_new_orders: f.get("is_primary_for_new_orders") === "on",
              });
              setGovMsg(say("商户实例已创建。", "Merchant instance created."));
              reloadAll();
            }}>
              <label>{say("实例编码", "Instance Code")}<input name="instance_code" required minLength={2} maxLength={40} /></label>
              <label>{say("支付渠道", "Provider")}
                <select name="provider" defaultValue="stripe">
                  <option value="stripe">Stripe</option>
                  <option value="paypal_manual">{say("PayPal 人工核对（备用）", "PayPal Manual")}</option>
                  <option value="paypal_auto">{say("PayPal 自动", "PayPal Auto")}</option>
                </select>
              </label>
              <label>{say("运行环境", "Environment")}
                <select name="environment" defaultValue="live">
                  <option value="live">{say("正式环境", "Live")}</option>
                  <option value="sandbox">{say("沙盒测试", "Sandbox")}</option>
                </select>
              </label>
              <label>{say("关联主体", "Legal Entity")}
                <select name="legal_entity_id" required defaultValue={entities[0]?.id ?? ""}>
                  <option value="">{say("请选择主体", "Select legal entity")}</option>
                  {entities.map((e) => <option key={String(e.id)} value={String(e.id)}>{`${e.entity_code} · ${e.legal_name}`}</option>)}
                </select>
              </label>
              <label>{say("外部商户号", "External Account ID")}<input name="external_account_id" required minLength={3} /></label>
              <label>{say("结算账户掩码", "Masked Settlement Account")}<input name="settlement_account_masked" required placeholder="**** 4242" /></label>
              <label>{say("支持币种（逗号分隔）", "Currencies (comma separated)")}<input name="supported_currencies" defaultValue="USD,CNY" /></label>
              <label>{say("初始状态", "Initial Status")}
                <select name="status" defaultValue="accepting_new">
                  <option value="accepting_new">{say("接收新单", "Accepting New")}</option>
                  <option value="legacy_only">{say("仅存量", "Legacy Only")}</option>
                  <option value="paused">{say("暂停", "Paused")}</option>
                </select>
              </label>
              <label><input type="checkbox" name="is_primary_for_new_orders" /> {say("设为同渠道同环境默认新单实例", "Set as primary for new orders")}</label>
            </Form>
          </details>
        </div>
      </div>

      <hr />

      <div className="stack-xs">
        <strong>{say("订单关闭治理策略", "Order Closure Policy")}</strong>
        {closureLoad.error ? <ErrorBlock error={closureLoad.error} /> : !closurePolicy ? (
          <p className="small muted">{say("正在加载订单关闭策略…", "Loading order closure policy…")}</p>
        ) : (
          <Form label={say("保存订单关闭策略", "Save Order Closure Policy")} run={async (f) => {
            setGovErr(null); setGovMsg("");
            await request("/staff/admin/order-closure-policy", "PUT", {
              auto_close_enabled: f.get("auto_close_enabled") === "on",
              allow_manual_close: f.get("allow_manual_close") === "on",
              unarrived_cancel_reminder_days: Number(text(f, "unarrived_cancel_reminder_days")) || 14,
              scope_decline_expiry_days: Number(text(f, "scope_decline_expiry_days")) || 14,
              note: text(f, "note") || undefined,
            });
            setGovMsg(say("订单关闭策略已更新。", "Order closure policy saved."));
            closureLoad.reload();
          }}>
            <div className="row wrap">
              <label><input type="checkbox" name="auto_close_enabled" defaultChecked={Boolean(closurePolicy.auto_close_enabled)} /> {say("启用系统自动关闭", "Enable auto-close")}</label>
              <label><input type="checkbox" name="allow_manual_close" defaultChecked={Boolean(closurePolicy.allow_manual_close)} /> {say("允许管理员人工受控关闭", "Allow controlled manual close")}</label>
            </div>
            <div className="grid two">
              <label>{say("未到货取消提醒天数", "Unarrived cancel reminder (days)")}
                <input name="unarrived_cancel_reminder_days" type="number" min={1} max={180} defaultValue={Number(closurePolicy.unarrived_cancel_reminder_days ?? 14)} />
              </label>
              <label>{say("超期拒绝复核保留天数", "Scope decline expiry (days)")}
                <input name="scope_decline_expiry_days" type="number" min={1} max={180} defaultValue={Number(closurePolicy.scope_decline_expiry_days ?? 14)} />
              </label>
            </div>
            <label>{say("策略备注", "Policy Note")}<input name="note" defaultValue={String(closurePolicy.note ?? "")} maxLength={500} /></label>
          </Form>
        )}
      </div>
    </Panel>
  );
}
