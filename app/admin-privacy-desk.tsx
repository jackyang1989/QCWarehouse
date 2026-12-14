"use client";

import Link from "next/link";
import { useState } from "react";
import { useLocale } from "./locale-context";
import { ErrorBlock, Form, ModalDrawer, Panel, Table, Tag, checked, request, text, useLoad, useWorkspaceStamp, type Row } from "./ui";

type Translate = (zh: string, en: string) => string;
const stages: Record<string, [string, string]> = {
  received: ["已受理", "Received"], identity_verification_pending: ["待核实身份", "Awaiting identity"],
  investigating: ["核查中", "Investigating"], obligations_blocking: ["有未结义务", "Obligations open"],
  approval_pending: ["待独立审批", "Awaiting approval"], processing: ["执行中", "Processing"],
  completed: ["完成", "Completed"], partially_retained: ["已执行，有保留项", "Executed with retention"],
  withdrawn: ["已撤回", "Withdrawn"], failed_retryable: ["待恢复", "Retry required"],
};
const labels: typeof stages = {
  ...stages,
  access_export: ["访问与导出", "Access and export"], rectification: ["资料更正", "Correction"],
  erasure_closure: ["删除与关户", "Erasure and closure"], consent_withdrawal: ["撤回授权", "Withdraw consent"],
  approved: ["已批，待执行", "Approved, ready to execute"], pending: ["待执行", "Pending"],
  manual_action_required: ["待人工核实", "Manual check"], retained_legal_exception: ["按规则保留", "Retained"],
  skipped: ["不适用", "Not applicable"], running: ["执行中", "Running"], failed: ["失败", "Failed"],
  generating: ["生成中", "Preparing"], queued: ["排队中", "Queued"], ready: ["可由客户下载", "Ready for owner"],
  revoked: ["已撤销", "Revoked"], expired: ["已失效", "Expired"], closed: ["已关闭", "Closed"],
  active: ["正常", "Active"], restricted: ["受限", "Restricted"], legal_retain: ["依法保留", "Legal retention"],
  auto_erase: ["自动清理", "Automatic erasure"], deidentify: ["去标识化", "De-identification"],
  manual_external: ["外部复核", "External review"], open: ["处理中", "Open"], resolved: ["已解决", "Resolved"],
  waiting_internal: ["待内部处理", "Waiting for staff"], waiting_customer: ["待客户回复", "Waiting for customer"],
  customer_account_closure: ["账户关闭", "Account closure"], customer_session_revocation: ["会话撤销", "Session revocation"],
  report_share_revocation: ["报告分享撤销", "Share revocation"], payment_link_revocation: ["支付链接失效", "Payment links"],
  privacy_deidentification: ["个人资料去标识", "Profile de-identification"], ai_cache_purge: ["翻译缓存失效", "Translation cache"],
  whatsapp_consent_revocation: ["WhatsApp 授权撤销", "WhatsApp consent"], media_controlled_delete: ["受控媒体清理", "Media removal"],
};
const nameOf = (s: string, l: Translate) => labels[s] ? l(...labels[s]) : s || "—";
const stageOf = (r: Row) => r.status === "approval_pending" && r.approved_by ? "approved" : r.status;
const finished = ["completed", "partially_retained", "withdrawn"];
function stageTag(s: string, l: Translate) {
  const tone = ["failed_retryable","failed","obligations_blocking"].includes(s) ? "red" :
    ["completed","ready"].includes(s) ? "green" : ["approved","received","running"].includes(s) ? "blue" :
      ["withdrawn","expired","revoked","skipped"].includes(s) ? "gray" : "yellow";
  return <Tag tone={tone}>{nameOf(s, l)}</Tag>;
}

export function AdminPrivacyDesk({ actor }: { actor: Row }) {
  const { locale } = useLocale();
  const l: Translate = (zh, en) => locale.startsWith("zh") ? zh : en;
  const stamp = useWorkspaceStamp();
  const [filter, setFilter] = useState({ status: "all", q: "", page: 1 });
  const [selected, select] = useState<Row>();
  const queue = useLoad("/staff/privacy/requests?" + new URLSearchParams({ ...filter, page: String(filter.page) }));
  const detail = useLoad(selected ? "/staff/privacy/requests/" + selected.id : null);
  const policiesLoad = useLoad("/staff/privacy/policies");
  const rows: Row[] = queue.data?.rows ?? [];
  const policies: Row[] = policiesLoad.data?.policies ?? [];
  const total = Number(queue.data?.total ?? 0);
  const policy = (r: Row) => !finished.includes(r.status) && Date.parse(r.reply_due_at) < Date.now()
    ? <Tag tone="red">{l("已逾期", "Overdue")}</Tag> : null;
  const reload = () => { queue.reload(); detail.reload(); policiesLoad.reload(); };
  return <>
    <div className="page-head row">
      <div><h1>{l("隐私请求与关户", "Privacy requests and closure")}</h1>
        <p className="muted">{l("优先处理较早的未结申请。关联工单关闭不代表隐私请求完成。", "Oldest active requests first. Closing a ticket does not complete a privacy request.")}</p></div>
      <div className="head-actions"><Link className="button sm" href="/admin/tickets">{l("客服工单", "Support cases")}</Link>
        <button className="button sm" type="button" onClick={reload}>{l("刷新", "Refresh")}</button></div>
    </div>
    <Panel title={l("正式申请", "Formal requests")} subtitle={l("答复日期按现行 30 天规则计算。", "Reply dates use the current 30-day policy.")}
      badge={<Tag tone="blue">{l("匹配", "Matches")} {total}</Tag>}>
      <form className="admin-toolbar" onSubmit={e => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        setFilter({ q: text(data, "q"), status: text(data, "status"), page: 1 });
      }}>
        <label>{l("申请编号或收件码", "Request or receiving code")}<input type="search" name="q" maxLength={80}/></label>
        <label>{l("阶段", "Stage")}<select name="status">
          <option value="all">{l("全部阶段", "All stages")}</option>
          {Object.keys(stages).map(s => <option key={s} value={s}>
            {s === "approval_pending" ? l("待审批或待执行", "Approval or execution") : nameOf(s,l)}</option>)}
        </select></label>
        <button className="button primary sm" type="submit">{l("查询", "Search")}</button>
        <button className="button sm" type="reset" onClick={()=>setFilter({ q:"", status:"all", page:1 })}>{l("重置", "Reset")}</button>
      </form>
      {queue.error ? <ErrorBlock error={queue.error}/> : !queue.data ? <p role="status">{l("读取队列…","Loading…")}</p> :
        <Table headers={[l("申请 / 收件码","Request / receiving code"),l("类型","Type"),l("身份核验","Identity"),l("当前阶段","Stage"),l("答复期限","Reply due"),l("处理","Action")]}
          empty={l("没有匹配的隐私申请。","No matching privacy requests.")}
          rows={rows.map(r => [
            <div key="ref"><strong>{r.public_no}</strong><br/><small>{r.receiving_code ?? "—"}</small></div>,
            nameOf(r.request_kind,l),r.identity_verified_at ? l("已核验","Verified") : l("未核验","Not verified"),
            stageTag(stageOf(r),l),<div key="due">{stamp(r.reply_due_at)} {policy(r)}</div>,
            <button key="open" type="button" className="button sm" onClick={()=>select(r)}>{l("查看与处理","Review")}</button>,
          ])}/>}
      {(filter.page>1 || total>25) && <div className="actions">
        <button className="button sm" disabled={filter.page<=1} onClick={()=>setFilter({...filter,page:filter.page-1})}>{l("上一页","Previous")}</button>
        <span>{filter.page} / {Math.max(1,Math.ceil(total/25))}</span>
        <button className="button sm" disabled={filter.page*25>=total} onClick={()=>setFilter({...filter,page:filter.page+1})}>{l("下一页","Next")}</button>
      </div>}
    </Panel>
    <Panel
      title={l("数据保留与法定保全策略矩阵", "Data retention & legal-hold policy matrix")}
      subtitle={l("展示各类业务数据导出/擦除模式及最短法定留存天数。", "Read-only catalog of exportability, erasure modes, and statutory retention periods.")}
    >
      {policiesLoad.error ? <ErrorBlock error={policiesLoad.error} /> : !policiesLoad.data ? (
        <p role="status">{l("正在读取保留策略…", "Loading retention policies…")}</p>
      ) : (
        <Table
          headers={[
            l("分类编码", "Category"),
            l("数据范围", "Scope"),
            l("可导出", "Exportable"),
            l("擦除模式", "Erasure Mode"),
            l("保留天数", "Retention Days"),
            l("法律批准", "Legal Approval"),
          ]}
          empty={l("暂无保留策略目录。", "No retention policies registered.")}
          rows={policies.map((p: Row) => [
            <span key="c" className="code">{String(p.category_code ?? "")}</span>,
            String(locale.startsWith("zh") ? (p.title_zh ?? p.title_en ?? "") : (p.title_en ?? p.title_zh ?? "")),
            p.exportable ? <Tag key="ex" tone="green">{l("是", "Yes")}</Tag> : <Tag key="ex" tone="gray">{l("否", "No")}</Tag>,
            <Tag key="em" tone={p.erasable_mode === "legal_retain" ? "yellow" : "blue"}>{String(p.erasable_mode ?? "")}</Tag>,
            p.default_retention_days != null ? `${p.default_retention_days}d` : l("永久/业务驱动", "Indefinite"),
            p.requires_legal_approval ? l("需审批", "Required") : l("标准流程", "Standard"),
          ])}
        />
      )}
    </Panel>
    <ModalDrawer open={!!selected} onClose={()=>select(undefined)} wide title={selected?.public_no}
      subtitle={selected && nameOf(selected.request_kind,l)}>
      {detail.error ? <><ErrorBlock error={detail.error}/><button className="button sm" onClick={reload}>{l("重新读取","Retry")}</button></> :
        detail.data ? <PrivacyCase key={selected?.id} data={detail.data} actor={actor} l={l} refresh={reload}/> :
          <p role="status">{l("正在核对客户义务…","Checking current obligations…")}</p>}
    </ModalDrawer>
  </>;
}

const impactLabels: Record<string, [string,string]> = {
  sessions:["会话","Sessions"],report_shares:["报告分享","Report shares"],business_shares:["商业报告分享","Commercial shares"],
  payment_links:["支付链接","Payment links"],drafts:["估价草稿","Estimate drafts"],wa_contacts:["WhatsApp 授权","WhatsApp consents"],
  ai_jobs:["翻译任务","Translation jobs"],storage_objects_total:["存储对象","Stored files"],
  report_cited_objects:["报告引用","Report citations"],legal_hold_objects:["保全锁定","Legal hold"],
};

export function PrivacyCase({ data, actor, l, refresh }: { data: Row; actor: Row; l: Translate; refresh: () => void }) {
  const r = data.request;
  const obs = data.live_obligations;
  const stamp = useWorkspaceStamp();
  const [notice,setNotice] = useState("");
  const [checking,setChecking] = useState(false);
  const hasAdmin = actor.roles?.includes("super_admin");
  const erase = r.request_kind === "erasure_closure";
  const exportCase = r.request_kind === "access_export";
  const restricted = erase && !obs.can_close_immediately;
  const partial = erase && (restricted || r.impact_snapshot?.retention_only === true || r.obligations_snapshot?.can_close_immediately === false);
  const done = finished.includes(r.status);
  const tasks: Row[] = data.tasks;
  const policies: Row[] = data.policies;
  const title = (p: Row) => l(p.title_zh,p.title_en);
  const taskTitle = (t: Row) => {
    const p=policies.find(x=>x.category_code===t.task_category);
    return p ? title(p) : t.task_category;
  };
  const act = async (action: string, body: Row, key?: string) => {
    setNotice("");
    const out = await request("/staff/privacy/requests/" + r.id + "/" + action,"POST",body,key);
    const state = out.request?.status;
    setNotice(action==="approve" ? l("独立审批已记录，尚未执行。","Approval recorded. Execution is separate.") :
      action.startsWith("tasks/") ? l("人工核实记录已保存。","Manual evidence recorded.") :
      l("最新处理结果：","Updated: ") + nameOf(state,l));
    setChecking(false);
    refresh();
  };
  const identity = r.identity_verified_at ? stamp(r.identity_verified_at) : l("未核验","Not verified");
  const scope = erase ? (partial ? l("只按保留范围执行，不关户、不清除身份与履约证据。","Retention only. Keep the account, identity and fulfillment evidence.") :
      l("受控去标识并关户，撤销登录、分享和付款链接；财务与审计记录依法保留。","De-identify and close the account. Revoke access, shares and payment links. Keep protected ledgers and audit evidence.")) :
    exportCase ? l("仅为客户本人生成私有档案，工作人员不接收文件。","Prepare a private archive for the owner. No staff download.") :
    r.request_kind==="rectification" ? l("核实关联工单中的更正结果。不能代替实际资料更正，也不会清除地址。","Verify the correction in the linked case. This does not edit records or erase addresses.") :
      l("撤回适用的消息授权，处理 WhatsApp、翻译缓存和待执行队列。","Withdraw applicable messaging consent and address WhatsApp, translation cache and queues.");
  return <>
    <div className="actions">
      {stageTag(stageOf(r),l)}
      <span>{l("收件码","Receiving code")} <strong>{r.receiving_code ?? "—"}</strong></span>
      {r.linked_ticket_id && <Link className="button sm" href={"/admin/tickets/"+r.linked_ticket_id}>
        {l("原工单","Support case")} {r.linked_ticket_public_no} · {nameOf(r.linked_ticket_state,l)}
      </Link>}
      <button type="button" className="button sm" onClick={refresh}>{l("重查实时义务","Refresh live checks")}</button>
    </div>
    {notice && <p className="notice" role="status">{notice}</p>}
    <div className="admin-kv-grid">
      {[[l("客户状态","Account"),nameOf(r.account_status,l)],[l("身份核验","Identity"),identity],
        [l("受理时间","Received"),stamp(r.created_at)],[l("答复期限","Reply due"),stamp(r.reply_due_at)]].map(([k,v]) =>
          <div className="kv-card" key={k}><span className="k">{k}</span><strong>{v}</strong></div>)}
    </div>
    {r.requested_note && <p style={{overflowWrap:"anywhere"}}><strong>{l("客户说明：","Customer note: ")}</strong>{r.requested_note}</p>}
    <div className="admin-split-detail">
      <div className="admin-detail-main">
        <h3>{l("当前未结义务","Open obligations")}</h3>
        <p className="muted">{stamp(obs.evaluated_at)} · {l("已授权的零费用记录不阻断关户：","Authorized zero-fee records excluded: ")}{obs.zero_fee_authorized_count}</p>
        {obs.blocking_obligations.length ? obs.blocking_obligations.map((b: Row) =>
          <p key={b.category}><Tag tone="red">{b.count}</Tag> {l(b.summary_zh,b.summary_en)}</p>) :
          <p><Tag tone="green">{l("当前无业务阻断","No current business blockers")}</Tag></p>}
        <p className="notice">{scope}</p>
        {r.reviewed_at && <details>
          <summary>{l("核查时的影响范围","Impact at review")}</summary>
          <div className="inline-workbench-grid">{Object.entries(impactLabels).map(([k,v]) =>
            <div key={k}>{l(...v)} <strong>{r.impact_snapshot?.[k] ?? "—"}</strong></div>)}</div>
        </details>}
        <details>
          <summary>{l("保留期限与法务要求","Retention and legal requirements")}</summary>
          {policies.map(p => <div key={p.category_code} className="card">
            <strong>{title(p)}</strong><p>{nameOf(p.erasable_mode,l)} · {p.default_retention_days ?
              p.default_retention_days + l(" 天"," days") : l("按适用政策","Per applicable policy")}
              {p.requires_legal_approval && <Tag tone="yellow">{l("需法务审批","Legal approval required")}</Tag>}</p>
            <small>{p.policy_basis_note}</small>
          </div>)}
        </details>
      </div>
      <div className="admin-detail-side">
        <h3>{l("核查与执行","Review and execution")}</h3>
        {r.reviewed_at && <p>{l("已核查","Reviewed")} · {stamp(r.reviewed_at)}<br/>{r.review_note}</p>}
        {r.approved_at && <p>{l("已独立批准","Approved independently")} · {stamp(r.approved_at)}<br/>{r.approval_note}</p>}
        {r.executed_at && <p>{l("执行记录","Executed")} · {stamp(r.executed_at)}</p>}
        {r.status === "withdrawn" && <p>{l("申请人已撤回。","Withdrawn by owner.")}</p>}
        {!r.approved_by && !done && !["processing","failed_retryable"].includes(r.status) &&
          <details open={r.status!=="approval_pending" || restricted} key={r.updated_at}>
            <summary>{l("核实身份与保留范围","Review identity and retention")}</summary>
            <Form idempotent label={l("保存核查","Save review")} run={async (fields,key)=>{
              const verified = checked(fields,"verified");
              await act("review",{note:text(fields,"note"),mark_identity_verified:verified,
                identity_verification_method:verified ? text(fields,"method") : undefined,
                allow_partial_retention_review:checked(fields,"partial")},key);
            }}>
              {!r.identity_verified_at && <>
                <label><input name="verified" type="checkbox" checked={checking} onChange={e=>setChecking(e.target.checked)}/>
                  {l("已按批准流程完成线下身份核验","Identity verified via approved offline process")}</label>
                {checking && <label>{l("核验方式（不要录入证件号码）","Method only, no identity numbers")}
                  <input name="method" minLength={2} maxLength={80} required/></label>}
              </>}
              {restricted && <label><input name="partial" type="checkbox"/>
                {l("仅提交不影响未结义务的部分处理，不授权关户","Submit for limited processing only, without closure")}</label>}
              <label>{l("核查依据（不含证件、密钥等敏感原文）","Basis of review, without documents or secrets")}
                <textarea name="note" required minLength={2} maxLength={1000}/></label>
            </Form>
          </details>}
        {r.status==="approval_pending" && !r.approved_by &&
          (!hasAdmin || actor.id===r.reviewed_by ? <p>{l("等待另一位有权超管独立审批。","An independent administrator must approve.")}</p> :
            restricted && !r.impact_snapshot?.retention_only ?
              <p className="notice">{l("新增未结义务，须重审。","New obligations require a fresh review.")}</p> :
              <Form idempotent label={l("独立批准（需 MFA）","Approve independently (MFA)")} run={(f,k)=>act("approve",{note:text(f,"note")},k)}>
                <label>{l("审批依据","Approval basis")}<textarea name="note" minLength={2} maxLength={1000} required/></label>
                <label><input type="checkbox" required/>{l("已核实身份、处理范围和适用法务依据","Identity, scope and legal basis reviewed")}</label>
              </Form>)}
        {!!r.approved_by && !done && hasAdmin && ["approval_pending","processing","failed_retryable"].includes(r.status) &&
          <Form idempotent label={r.status==="failed_retryable" ? l("恢复未完成步骤（MFA）","Retry unfinished steps (MFA)") :
            l("按批准范围执行（MFA）","Execute approved scope (MFA)")} run={async (f,k)=>{
              if(text(f,"confirmation")!==r.public_no) throw new Error(l("申请编号不符。","Request number does not match."));
              await act("execute",{close_account_if_eligible:erase && !partial},k);
            }}>
            <label>{l("确认执行范围，输入申请编号","Confirm scope with request number")} {r.public_no}
              <input name="confirmation" required autoComplete="off" /></label>
            <label><input type="checkbox" required/>{scope}</label>
          </Form>}
        {!!r.approved_by && !done && !hasAdmin && <p>{l("等待有权超管受控执行。","Awaiting administrator execution.")}</p>}
      </div>
    </div>
    {exportCase && <section>
      <h3>{l("本人私有档案","Owner's private archive")}</h3>
      <Table headers={[l("生成状态","Status"),l("发起","Queued"),l("到期","Expires"),l("下载次数","Downloads")]}
        empty={l("尚无关联档案。审批并执行后才会排队。","No linked archive yet. Approve and execute to queue.")}
        rows={data.archives.map((b: Row)=>[stageTag(b.status,l),stamp(b.created_at),stamp(b.expires_at),b.download_count])}/>
      <p className="muted">{l("仅限客户本人在账户隐私页领取或撤销。归档失败或过期，请客户在该页重新申请。","Only the account owner may download in account privacy settings. If preparation fails or the archive expires, ask the customer to request another there.")}</p>
    </section>}
    {tasks.length>0 && <section>
      <h3>{l("逐项结果与保留证据","Task results and retention")}</h3>
      <Table headers={[l("处理类别","Category"),l("结果","Result"),l("处理 / 保留","Affected / retained"),l("执行时间","Executed")]}
        rows={tasks.map(t=>[taskTitle(t),stageTag(t.status,l),t.affected_count+" / "+t.retained_count,stamp(t.executed_at)])}/>
      {tasks.filter(t=>t.status==="failed").map(t=><p key={t.id} className="notice error">
        {taskTitle(t)} · {l("执行失败，查看审计后恢复。已完成项不重复执行。","Failed. Review audit evidence before retrying. Completed steps are skipped.")}</p>)}
      {tasks.filter(t=>t.status==="manual_action_required").map(t=><div className="card" key={t.id}>
        <strong>{taskTitle(t)}</strong>
        <ul>{t.verification_evidence?.checklist?.map((v: Row)=>
          <li key={v.processor}><strong>{v.processor}</strong> · {v.owner}: {v.action}</li>)}</ul>
        <p>{l("只登记已完成的外部核实，不会调用外部渠道。","Record completed external checks only. No external service is called.")}</p>
        <Form idempotent label={l("登记人工核实（MFA）","Record evidence (MFA)")} run={(f,k)=>act("tasks/"+t.id+"/manual-complete",{
          completion_note:text(f,"completion_note"),external_ref:text(f,"external_ref") || undefined},k)}>
          <label>{l("核实依据及结论","Evidence and outcome")}<textarea name="completion_note" required minLength={4} maxLength={800}/></label>
          <label>{l("外部凭据编号（如适用）","Reference if applicable")}<input name="external_ref" maxLength={120}/></label>
          <label><input type="checkbox" required/>{l("已逐项核对并取得适用责任方依据","Evidence checked for all applicable processors")}</label>
        </Form>
      </div>)}
    </section>}
    {data.revocations.length>0 && <section>
      <h3>{l("撤销记录与恢复保护","Revocations and restore protection")}</h3>
      <Table headers={[l("类别","Category"),l("已写入","Recorded"),l("已有回放记录","Replay recorded"),l("最后写入","Last recorded")]}
        rows={data.revocations.map((v:Row)=>[nameOf(v.entity_type,l),v.affected,v.replayed,stamp(v.recorded_at)])}/>
      <small>{l("写入撤销记录并不代表已完成备份恢复演练。","Recording revocations does not establish a successful restore drill.")}</small>
    </section>}
  </>;
}
