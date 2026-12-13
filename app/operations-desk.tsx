"use client";

import Link from "next/link";
import { useState } from "react";
import { useLocale } from "./locale-context";
import { Empty, ErrorBlock, Form, Panel, request, RequestError, stamp, Table, Tag, text, useLoad, type Row } from "./ui";
import { BizTag, StatusBanner } from "./admin-labels";
import { AdminCaptureVerificationPanel } from "./admin-capture-verification";
import { AdminCaptureChannelsPanel } from "./admin-capture-channels";

const EMAIL_STATE_ZH:Record<string,{label:string;tone:"green"|"yellow"|"red"|"blue"|"gray"}>={
  queued:{label:"排队待发送",tone:"gray"},
  submitted:{label:"已交发信通道(待收箱回执)",tone:"blue"},
  delivered:{label:"邮箱网关已确认送达",tone:"green"},
  deferred:{label:"临时延迟待重投",tone:"yellow"},
  bounced:{label:"硬退信 (已抑制)",tone:"red"},
  complained:{label:"客户举报/投诉 (已抑制)",tone:"red"},
  unknown:{label:"发信超时未知",tone:"yellow"},
};

const jobNames:Record<string,string>={
  "report.render":"生成报告 PDF","refund.approved":"执行已审批退款","payment.checkout_expire":"关闭到期付款会话",
  "payment.stripe_settlement":"同步 Stripe 余额流水",
  "report.published":"报告发布通知","report.amended":"报告修订通知","ticket.reply":"客服回复通知",
  "account.registered":"注册后续处理","package.received":"实收入仓通知","order.ready":"开检准备通知",
  "order.cancelled":"取消检查通知","dispatch.quoted":"发运报价通知","quote.offered":"人工报价通知",
  "shipment.handed_over":"交接后通知","shipment.return_received":"退回实收通知","payment.confirmed":"付款确认通知",
};
const jobSafetyNotes:Record<string,string>={
  "report.render":"幂等安全：基于已锁定的报告版本快照重新渲染 PDF 并校验 SHA-256，不会修改检查数据。",
  "refund.approved":"幂等安全：使用退款单固定幂等键调用渠道原路退款，已成功退款不会重复扣款。",
  "payment.checkout_expire":"幂等安全：仅关闭未入账的过期结账会话，已确认付款不受影响。",
  "payment.stripe_settlement":"按原环境只读查询 Stripe 流水，已导入的渠道流水不会重复入账。",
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
    {email.data?.channel_alert?.message&&<div className="notice" role="alert"><strong>邮件通道独立告警：</strong>{email.data.channel_alert.message}</div>}
    {!data&&!error&&<p role="status">{say("正在读取失败队列…", "Loading failed jobs…")}</p>}
    {data&&!error&&<Panel title={say("失败待处理作业队列", "Failed jobs requiring review")} subtitle={say("重排前会核对原尝试次数，避免并发重复重排。", "The attempt count is checked before rescheduling to prevent duplicate actions.")} badge={<button type="button" className="button sm" onClick={reloadQueues}>{say("刷新作业状态", "Refresh job status")}</button>}>
      {!data.rows.length&&<Empty>{say("当前没有失败作业需要处理。", "No failed jobs to review.")}</Empty>}
      {data.rows.map((job:Row)=>{
        const maxAtt=job.max_attempts??data.max_attempts;
        const categoryTranslation = job.translation_entity_type === "category_label_draft";
        const categoryRetryBlocked = categoryTranslation && (job.outcome_state === "unknown_outcome" ||
          job.translation_status === "running" || job.translation_status === "unknown_outcome");
        const queueRetryBlocked = job.lease_active === true || categoryRetryBlocked;
        return <details className="card" key={job.id+"-"+job.attempts}>
        <summary><span className="code">#{job.id}</span> · {categoryTranslation ? say("类目翻译", "Category translation") : (zh ? jobNames[job.type]??job.type : job.type)} · <Tag>
          {categoryRetryBlocked ? (zh ? "类目翻译：待核对" : "Category translation: needs review")
            : job.lease_active === true ? (zh ? "正在执行" : "In progress")
            : job.attempts>=maxAtt ? say("自动重试已耗尽", "Automatic attempts exhausted") : say("等待自动重试", "Waiting for automatic retry")}
        </Tag></summary>
        <p className="small muted" style={{margin:"8px 0"}}>{categoryTranslation
          ? (zh ? "类目翻译可能已发往供应商。正在处理或结果不明时，不可从通用队列重排。"
            : "The translation may already have reached the provider. The standard queue cannot reschedule an active or unverified delivery.")
          : (zh && jobSafetyNotes[job.type]) || say("先核对该作业的失败原因和处理状态，再决定是否重排。", "Review the reason for failure and the current outcome before rescheduling.")}</p>
        <Table headers={zh ? ["已尝试", "最近错误码", "下一自动重试", "关联订单"] : ["Attempts", "Last error", "Next automatic retry", "Related order"]} rows={[[
          `${job.attempts} / ${maxAtt}`,job.last_error??"—",categoryRetryBlocked
            ? (zh ? "不安排重发" : "No resend scheduled") : job.lease_active === true ? say("正在执行", "In progress") : job.attempts>=maxAtt ? say("等待人工恢复", "Awaiting manual recovery") : stamp(job.next_attempt_at),
          job.order_number?<Link href={"/admin/orders/"+job.order_number}>{job.order_number}</Link>:"—",
        ]]}/>
        {categoryRetryBlocked && <p className="small"><a href="#worker-pool-outcomes">{zh
          ? "查看运行池与外部结果核对" : "Review worker queues and provider outcomes"}</a></p>}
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
    <Panel title="邮件投递状态与退信抑制监测">
      <StatusBanner tone="info" title="发送语义严格区分（禁止将「通道受理」等同于「客户收妥」）">
        <strong>submitted</strong> 仅表示平台已交第三方邮件提供商受理，<strong>不保证送达收件箱</strong>；仅当收到收件方网关送达回执后才会升格为 <strong>delivered</strong>。
      </StatusBanner>
      <div className="admin-toolbar" style={{marginTop:10}}>
        <label>投递状态筛选<select value={emailState} onChange={e=>setEmailState(e.target.value)}>
          <option value="">全部投递状态</option>
          <option value="unknown">发信超时未知 (unknown)</option>
          <option value="deferred">延后待重试 (deferred)</option>
          <option value="bounced">硬退信 (bounced)</option>
          <option value="complained">垃圾投诉 (complained)</option>
          <option value="submitted">已交第三方待确认送达 (submitted)</option>
          <option value="delivered">网关确认已送达 (delivered)</option>
          <option value="queued">本地排队中 (queued)</option>
        </select></label>
        <div className="actions">
          <button type="button" className="button sm" onClick={email.reload}>刷新邮件状态</button>
        </div>
      </div>
      {email.data&&!email.data.rows.length&&<Empty>当前筛选条件下没有邮件投递记录。</Empty>}
      {email.data?.rows.map((row:Row)=><details className="card" key={row.id}>
        <summary><span className="code">{row.masked_email}</span> · {jobNames[row.template]??row.template} · 尝试 #{row.attempt} · <BizTag dict={EMAIL_STATE_ZH} value={row.state}/>{row.suppressed&&<> · <Tag tone="red">地址已抑制 ({row.delivery_state})</Tag></>}</summary>
        <Table headers={["关联订单","第三方 MessageID","邮箱地址健康度","错误码","状态语义","更新时间"]} rows={[[
          row.order_public_no?<Link className="code nowrap" href={"/admin/orders/"+row.order_public_no}>{row.order_public_no}</Link>:"—",
          <span key="m" className="code">{row.provider_message_id??"—"}</span>,
          row.delivery_state,
          row.error_code??"—",
          row.state==="submitted"?"已交发信渠道，尚未确认客户端收箱":row.state==="delivered"?"收件方网关确认已妥投":row.state,
          stamp(row.updated_at),
        ]]}/>
        {row.can_retry&&<Form label="新建下一投递尝试 (attempt + 1)" run={async fields=>{
          try {
            await request("/staff/admin/email-deliveries/"+row.id+"/retry","POST",{attempt:row.attempt,reason:text(fields,"reason")});
            setRetriedEmail(row.id);email.reload();
          } catch(e) {
            if(e instanceof RequestError&&e.code==="STAFF_REAUTH_REQUIRED")setReauth(true);
            throw e;
          }
        }}><label>核查结论与重发原因<textarea name="reason" required minLength={4} maxLength={1000}/></label></Form>}
      </details>)}
    </Panel>
    {scheduled&&<p className="notice" role="status">{say(`作业 #${scheduled} 已重新排队，处理结果请刷新核对。`, `Job #${scheduled} has been queued. Refresh to check the outcome.`)}</p>}
    {retriedEmail&&<p className="notice" role="status">邮件记录 {retriedEmail} 已创建新投递尝试并加入队列。</p>}
    {reauth&&<p className="notice"><Link href="/staff/login?next=%2Fadmin%2Foperations">重新验证员工身份后继续</Link></p>}
    <div id="worker-pool-outcomes"><WorkerPoolRuntimePanel overview={workerOverview} reloadQueues={reloadQueues}/></div>
    <SystemHealthAndRecoveryPanel/>
    <LaunchReadinessAndRehearsalPanel/>
  </>;
}

function SystemHealthAndRecoveryPanel() {
  const health=useLoad("/staff/admin/system-health");
  const h=health.data;
  const counts=h?.counts??{};
  const checks=h?.checks??{};
  const runs=h?.recovery_runs??h?.recent_recovery_runs??[];
  const statusTone=(status:string|undefined)=>
    status==="operational"?"green":status==="degraded"?"yellow":status==="unavailable"?"red":"gray";
  const statusLabel=(status:string|undefined)=>
    status==="operational"?"正常 (Operational)":status==="degraded"?"降级/待迁 (Degraded)":status==="unavailable"?"不可用 (Unavailable)":"未知/未实测 (Unknown)";
  const checkRows=[
    ["数据库连通与延迟", checks.database?.status, `${checks.database?.database_name??"—"} · 延迟 ${checks.database?.latency_ms??0} ms`],
    ["数据库迁移版本", checks.migrations?.status, `已应用 ${checks.migrations?.applied_count??0} 个 · 最新 ${checks.migrations?.latest_migration??"—"}`],
    ["不可变审计/冻结触发器", checks.immutable_triggers?.status, `${checks.immutable_triggers?.count??(h?.immutable_triggers??[]).length} / ${checks.immutable_triggers?.expected??5} 个`],
    ["Outbox 异步作业队列", checks.outbox_queue?.status, `待跑 ${checks.outbox_queue?.pending_count??counts.pending_jobs_count??0} · 重试中 ${checks.outbox_queue?.retrying_count??counts.failed_jobs_count??0} · 已耗尽 ${checks.outbox_queue?.exhausted_count??counts.exhausted_jobs_count??0}`],
    ["私有媒体存储后端", checks.media_storage?.status, `${checks.media_storage?.backend??"postgres_private_files_legacy"} · ${checks.media_storage?.object_count??counts.private_files_count??0} 文件 (${checks.media_storage?.total_bytes??counts.private_files_bytes??0} B)`],
    ["真实备份与隔离恢复", checks.backup_restore?.status, checks.backup_restore?.last_verified_at?`最近实测 ${stamp(checks.backup_restore.last_verified_at)} · ${checks.backup_restore.last_backup_reference??"—"}`:"尚未执行带 manifest SHA-256 实证的隔离恢复（手工登记不计为通过）"],
  ];
  return <Panel title="分层系统健康、备份校验与真实隔离恢复">
    <p className="muted">按库连通/迁移/不可变触发器/Outbox/媒体存储/真实隔离恢复六层分别评估状态（禁止仅凭触发器数宣布健康）。生产环境人工登记演练不修改活跃会话/用户并记为未验证。</p>
    {health.error&&<ErrorBlock error={health.error}/>}
    {h&&<>
      <div className="metric-strip" aria-label="系统健康与备份">
        <div className="metric"><span>综合状态 / 就绪度</span><strong><Tag tone={statusTone(h.overall_status)}>{statusLabel(h.overall_status)}</Tag></strong><small>存活 {h.liveness??"operational"} · 就绪 {h.readiness??(h.healthy?"operational":"unavailable")}</small></div>
        <div className="metric"><span>订单 / 已发布报告</span><strong>{counts.orders_count??0} / {counts.reports_count??0}</strong><small>收款记录 {counts.payments_count??0}</small></div>
        <div className="metric"><span>待执行 / 失败 / 耗尽</span><strong>{counts.pending_jobs_count??0} / {counts.failed_jobs_count??0} / {counts.exhausted_jobs_count??0}</strong><small>审计事件 {counts.audit_count??0}</small></div>
        <div className="metric"><span>恢复记录 / 隔离实证</span><strong>{runs.length}</strong><small>实证状态：<Tag tone={statusTone(checks.backup_restore?.status)}>{statusLabel(checks.backup_restore?.status)}</Tag></small></div>
      </div>
      <div style={{marginBottom:16}}>
        <Table
          headers={["健康检查维度","实时状态","核验依据与阈值"]}
          rows={checkRows.map(([name,st,detail])=>[
            <strong key={String(name)}>{name}</strong>,
            <Tag key={String(name)+"-st"} tone={statusTone(typeof st==="string"?st:undefined)}>{statusLabel(typeof st==="string"?st:undefined)}</Tag>,
            detail,
          ])}
        />
      </div>
      <div className="ops-columns">
        <div>
          <Form label="登记隔离备份恢复证据（需独立环境与清单哈希）" run={async f=>{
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
              <label>演练环境<input name="environment" defaultValue="staging-drill" required/></label>
              <label>备份快照编号<input name="backup_reference" placeholder="pg-dump-20261127" required/></label>
            </div>
            <div className="grid two">
              <label>实测 RPO（秒）<input name="rpo_seconds" type="number" defaultValue="0" min={0} required/></label>
              <label>实测 RTO（秒）<input name="rto_seconds" type="number" defaultValue="45" min={0} required/></label>
            </div>
            <div className="grid two">
              <label>恢复清单 SHA-256（可选，实证必填）<input name="manifest_sha256" placeholder="64位十六进制哈希"/></label>
              <label>Dump 文件 SHA-256（可选，实证必填）<input name="dump_sha256" placeholder="64位十六进制哈希"/></label>
            </div>
            <label>隔离目标库指纹（可选，不可与当前主库同名）<input name="environment_fingerprint" placeholder="qcw_restore_isolated"/></label>
            <label>需重放撤销的会话 ID（逗号分隔，仅隔离演练有效）<input name="revoked_session_ids"/></label>
            <label>恢复核验说明<textarea name="notes" rows={2}/></label>
          </Form>
        </div>
        <div>
          <Table headers={["演练编号","证据层级 / 环境 / 快照","状态","RPO / RTO","重放与对账摘要","时间"]} rows={runs.map((r:Row)=>{
            const m=r.reconciliation??r.replay_manifest??{};
            const rec=m.payment_handover_reconciliation??{};
            const mode=m.evidence_mode??(m.verified?"isolated_test_drill":"manual_registration_unverified");
            return [
              <strong key="id" className="code">{r.id.slice(0,8)}</strong>,
              <span key="env"><span className="code">{mode}</span> · {m.environment??"staging-drill"} · <span className="code">{m.backup_reference??"—"}</span></span>,
              <Tag key="st" tone={m.production_verified?"green":m.verified?"blue":"yellow"}>{m.production_verified?"real_verified":m.verified?"test_drill":"unverified"}</Tag>,
              <span key="rt">{m.rpo_seconds??0}s / {m.rto_seconds??0}s</span>,
              <span key="rep">重放会话 {m.replayed?.sessions_revoked??0} · 已付收费 {rec.paid_charges_verified??0} · 交接批次 {rec.shipments_handed_over_verified??0}</span>,
              stamp(r.finished_at??r.started_at),
            ];
          })} empty="暂无恢复演练记录。"/>
        </div>
      </div>
    </>}
  </Panel>;
}

const scenarioLabels:Record<string,string>={
  set_1_standard:"第 1 组：入仓建档 → 标准质检 → 报告发布 → 处置与交接",
  set_2_weak_network:"第 2 组：移动端/手持端弱网与上传重试、扫码回读与库位移动",
  set_3_return_retain:"第 3 组：退回商家、留样与合包/拆包发运",
  set_4_recovery_alerts:"第 4 组：退件实收、作业失败告警与恢复",
  three_carrier_30_items:"第 5 组：三承运商、30 件包裹与回执留痕实仓演练",
};

const gateLabels:Record<string,string>={
  warehouse_address:"唯一启用默认公共收件仓址",
  legal_terms:"4 类协议与须知均存在已发布生效版本",
  shipping_rates:"当前生效运费版本已正式发布",
  catalog_purity:"至少有一项正式可售服务，目录仅开放已准入品类",
  legal_entity_configured:"香港法律主体与客服邮箱已配置",
  recovery_drill_verified:"备份恢复与对账演练已验证",
  rehearsal_sets_completed:"实仓演练须独立复核，手工登记不作签收",
  no_exhausted_jobs:"无耗尽重试的积压后台作业",
  oidc_configured:"Google / Microsoft OIDC 正式回调已就绪",
  email_live:"正式发信通道已启用",
  stripe_live:"Stripe Live 密钥、Webhook 与收款开关已就绪",
  kuaidi100_live:"快递100 正式查询与 HTTPS 回调已就绪",
};

function LaunchReadinessAndRehearsalPanel() {
  const readiness=useLoad("/staff/admin/launch-readiness");
  const d=readiness.data;
  return <><Panel title="实仓演练归档与生产上线门禁">
    <p className="muted">登记实仓与预发布演练草稿（不计入独立验收）、香港运营主体配置、在途订单/批次/库存预检，以及生产上线门禁逐项签署（缺任一项即锁定为预发布 staging_only）。</p>
    {readiness.error&&<ErrorBlock error={readiness.error}/>}
    {d&&<>
      <div className="metric-strip" aria-label="上线门禁摘要">
        <div className="metric"><span>当前生效运行模式</span><strong>{d.effective_mode==="production"?"正式生产 (production)":"预发布保护 (staging_only)"}</strong><small>{d.all_gates_satisfied?"上线门禁全部满足":"缺 "+d.missing_gates.length+" 项维持预发布"}</small></div>
        <div className="metric"><span>演练登记</span><strong>{d.rehearsal_coverage.registration_count} 条</strong><small>待独立核验，不代表现场通过</small></div>
        <div className="metric"><span>在途订单 / 批次</span><strong>{d.in_flight_summary.in_flight_orders} / {d.in_flight_summary.in_flight_batches}</strong><small>在库实物 {d.in_flight_summary.stored_items} 件</small></div>
        <div className="metric"><span>香港运营主体</span><strong>{d.legal_entity?.entity_name??"待配置"}</strong><small>BR: {d.legal_entity?.br_number??"—"}</small></div>
      </div>

      <Table
        headers={["上线门禁项","门禁代码","当前状态"]}
        rows={Object.entries(d.gates as Record<string,boolean>).map(([k,ok])=>[
          gateLabels[k]??k,
          <span className="code">{k}</span>,
          <Tag>{ok?"已就绪 (PASS)":"待补齐 (HOLD)"}</Tag>,
        ])}
      />

      <div className="ops-columns">
        <div>
          <Form label="登记演练草稿" run={async f=>{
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
            <label>演练场景<select name="scenario" defaultValue="set_1_standard">
              {Object.entries(scenarioLabels).map(([k,v])=><option key={k} value={k}>{v}</option>)}
            </select></label>
            <div className="grid two">
              <label>环境隔离标识<select name="environment" defaultValue="staging">
                <option value="staging">预发布隔离演练 (staging)</option>
                <option value="real_warehouse">实仓现场演练 (real_warehouse)</option>
              </select></label>
              <label>报备照片/PDF 数量<input name="media_count" type="number" defaultValue="0" min={0} required/></label>
            </div>
            <label>涉及承运商编码（逗号分隔）<input name="carrier_codes" placeholder="sf,yto,zto"/></label>
            <p className="muted">登记后仍需独立复核人核对候选版本、班次、设备、实际操作人及原件。通过状态不能手工填写。</p>
            <label>单号、包裹号、运单号与回执归档说明<textarea name="notes" rows={2} required minLength={4}/></label>
          </Form>

          <Form label="配置香港法律主体信息" run={async f=>{
            await request("/staff/admin/legal-entity","POST",{
              entity_name:text(f,"entity_name"),
              entity_address:text(f,"entity_address"),
              br_number:text(f,"br_number"),
              support_email:text(f,"support_email"),
            });
            readiness.reload();
          }}>
            <div className="grid two">
              <label>香港公司法定名称<input name="entity_name" defaultValue={d.legal_entity?.entity_name??"QC Warehouse Limited"} required/></label>
              <label>商业登记证号码 (BR No.)<input name="br_number" defaultValue={d.legal_entity?.br_number??""} placeholder="HK-BR-00000000" required/></label>
            </div>
            <div className="grid two">
              <label>香港注册/运营地址<input name="entity_address" defaultValue={d.legal_entity?.entity_address??""} required/></label>
              <label>官方客服与法务邮箱<input name="support_email" type="email" defaultValue={d.legal_entity?.support_email??"support@qcwarehouse.com"} required/></label>
            </div>
          </Form>
        </div>

        <div>
          <Form label="签署上线决定与首单开放控制" run={async f=>{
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
              <label>目标发布模式<select name="target_mode" defaultValue={d.signoff?.target_mode??"staging_only"}>
                <option value="staging_only">维持预发布 (staging_only)</option>
                <option value="production">申请开放正式生产 (production)</option>
              </select></label>
              <label>回退负责人与紧急联络方式<input name="rollback_contact" defaultValue={d.signoff?.rollback_contact??"ops-lead@qcwarehouse.com"} required/></label>
            </div>
            <div className="grid two">
              <label>真实小额付款/退款留证号（选填）<input name="live_penny_test_ref" defaultValue={d.signoff?.live_penny_test_ref??""}/></label>
              <label><input type="checkbox" name="first_order_invite_enabled" defaultChecked={Boolean(d.signoff?.first_order_invite_enabled)}/> 允许受邀客户首单跟进</label>
            </div>
            <label>门禁核对与签署结论<textarea name="notes" rows={2} required minLength={4} defaultValue={d.signoff?.notes??""}/></label>
          </Form>

          <Table
            headers={["演练场景","环境","证据数 / 承运商","复验 / 结论","归档摘要","时间"]}
            rows={(d.rehearsal_runs??[]).map((r:Row)=>[
              scenarioLabels[r.scenario]??r.scenario,
              <Tag>{r.environment}</Tag>,
              <span>{r.media_count} 份 · {(r.carrier_codes??[]).join(",")||"—"}</span>,
              <Tag>{r.reported_passed?"历史自报，未独立核验":"登记草稿，未独立核验"}</Tag>,
              r.notes,
              stamp(r.recorded_at),
            ])}
            empty="尚未登记实仓或预发布演练记录。"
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
                  ? (zh ? "记录类目翻译外部状态（不重发）" : "Record category translation outcome (no resend)")
                  : "外部状态对账与授权（禁止盲目重放）"} idempotent={categoryTranslation} run={async (f, key) => {
                  await request(`/staff/admin/jobs/${j.id}/reconcile-unknown`, "POST", {
                    external_status: text(f, "external_status"),
                    operator_approved_replay: !categoryTranslation && f.get("operator_approved_replay") === "on",
                    evidence_note: text(f, "evidence_note"),
                  }, key);
                  if (categoryTranslation) setOpMsg(zh
                    ? `已记录队列项 #${j.id} 的外部结果，未重发翻译或核销费用。`
                    : `Recorded the provider outcome for queue entry #${j.id}. Translation was not resent and charges were not reconciled.`);
                  reloadQueues();
                }}>
                  <label>{!categoryTranslation || zh ? "外部实际状态" : "Actual provider outcome"}
                    <select name="external_status" defaultValue={categoryTranslation ? "" : "confirmed_applied"} required>
                      {categoryTranslation && <option value="" disabled>{zh ? "请选择已核对的状态" : "Select the verified outcome"}</option>}
                      <option value="confirmed_applied">{!categoryTranslation || zh ? "外部已确认完成（confirmed_applied）" : "Provider confirmed completion"}</option>
                      <option value="confirmed_not_sent">{!categoryTranslation || zh ? "外部确认未执行（confirmed_not_sent）" : "Provider confirmed no execution"}</option>
                      {!categoryTranslation && <option value="still_unknown">仍未明（still_unknown）</option>}
                    </select>
                  </label>
                  {!categoryTranslation && <label><input type="checkbox" name="operator_approved_replay" /> 人工已复核并显式批准安全重放</label>}
                  <label>{!categoryTranslation || zh ? "对账凭据说明" : "Provider evidence note"}<input name="evidence_note" required minLength={4} maxLength={1000} /></label>
                </Form>
              ) : categoryCancellationBlocked ? (
                <p className="small muted">{zh ? "翻译仍在处理中或外部结果尚未确认，不能取消此队列项。"
                  : "This queue entry cannot be cancelled while translation is active or the provider outcome is unknown."}</p>
              ) : (
                <Form label={categoryTranslation && !zh ? "Cancel this stalled queue entry" : "受控取消该滞留/死信作业"} run={async (f) => {
                  await request(`/staff/admin/jobs/${j.id}/cancel`, "POST", {
                    reason: text(f, "reason"),
                    expected_attempts: j.attempts,
                  });
                  reloadQueues();
                }}>
                  <label>{categoryTranslation && !zh ? "Reason and audit note" : "取消原因与审计说明"}<input name="reason" required minLength={4} /></label>
                </Form>
              )}
            </details>;
          })}
        </>
      )}
    </Panel>
  );
}
