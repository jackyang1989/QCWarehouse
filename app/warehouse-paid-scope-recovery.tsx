"use client";

import Link from "next/link";
import { useState } from "react";
import { useLocale } from "./locale-context";
import { Action, ErrorBlock, Panel, request, Tag, useLoad, type Row } from "./ui";

export function PaidScopeRecovery({ taskId, refresh }: { taskId: string; refresh: () => void }) {
  const { locale } = useLocale();
  const zh = locale === "zh-CN";
  const copy = (cn:string,en:string) => zh ? cn : en;
  const path = "/staff/inspection-tasks/" + taskId + "/paid-scope-recovery";
  const { data, error, reload, refreshing } = useLoad(path);
  const [notes, setNotes] = useState<Record<string,string>>({});
  const labels:Record<string,string> = {
    propose: copy("提交原始凭证","Submit original records"), approve: copy("独立复核通过","Approve after review"),
    withdraw: copy("撤回申请","Withdraw proposal"), reject: copy("退回核查","Reject proposal"),
    revoke: copy("撤销授权并阻断后续执行","Revoke and block further execution"),
    escalate: copy("登记阻断异常并转售后","Block and open a support case"),
  };
  const states:Record<string,string> = {
    unverified:copy("原始证据不足","Insufficient evidence"), recoverable:copy("待核对原件","Verify originals"),
    pending:copy("待异人复核","Independent review pending"), approved:copy("已补证","Evidence approved"),
  };
  if (error) return <><ErrorBlock error={error}/><button type="button" className="button sm" onClick={reload}>
    {copy("重新读取凭证","Reload original records")}</button></>;
  if (refreshing || !data?.items?.length) return null;
  return <Panel title={copy("已付范围核对","Recover original purchase scope")}
    subtitle={copy("只补登记原始凭证。原金额、范围及历史报告不变。写入需近期二次验证。",
      "Only original records can restore scope. Payment, purchase terms and past reports do not change. Recent MFA required.")}>
    {data.items.map((item:Row) => {
      const code = String(item.module_code);
      const evidence = item.evidence;
      const note = notes[code] ?? "";
      const available = Object.keys(labels).filter(k => item.allowed[k]);
      return <div key={code} className="card" style={{padding:12,overflowWrap:"anywhere"}}>
        <div className="row between">
          <strong>{data.public_no} · {code === "M02" ? copy("量测点位","Measurements") : copy("视频片段","Video clips")}</strong>
          <Tag tone={item.status === "approved" ? "green" : "yellow"}>{states[item.status]}</Tag>
        </div>
        {item.source_task_id && <p>
          {copy("这笔申请来自同一委托的另一项任务。请回原任务处理。","This request belongs to another task for the same purchase. Review it on the original task.")}
          {" "}<Link className="button sm" href={"/wh/task/"+item.source_task_id}>
            {copy("打开原补证任务","Open original review task")}
          </Link>
        </p>}
        {evidence?.scope ? <>
          <p>{copy("实付","Paid")} USD {(evidence.paid_cents/100).toFixed(2)} · {copy("本加项","This add-on")} USD {(evidence.module_cents/100).toFixed(2)}</p>
          <ol>{code === "M02" ? evidence.scope.points.map((pt:Row) =>
            <li key={pt.point_id}>{zh ? pt.name_zh : pt.name_en} ({pt.unit}) · {pt.method_en}</li>) :
            evidence.scope.map((clip:Row) => <li key={clip.code}>{clip.demonstration} · {clip.max_duration_sec}s · {clip.min_width} × {clip.min_height}</li>)}</ol>
          <details><summary>{copy("查看售前凭证与校验摘要","Original record references and checksums")}</summary>
            <dl className="def">
              <dt>{copy("已接受报价","Accepted quote")}</dt><dd>{evidence.quote_id}</dd>
              <dt>{copy("原付款分摊","Payment allocation")}</dt><dd>{evidence.allocation_id}</dd>
              <dt>{copy("订单摘要","Order hash")}</dt><dd>{evidence.order_hash}</dd>
              <dt>{copy("冻结报价摘要","Frozen quote hash")}</dt><dd>{evidence.quote_hash}</dd>
              <dt>{copy("证据摘要","Evidence hash")}</dt><dd>{item.expected_hash}</dd>
            </dl>
          </details>
        </> : <p role="status">{copy("原单和已付凭证无法相互印证。暂停检测，转售后核查，不能套用今天的模板。",
          "The paid records do not corroborate the original scope. Pause work and ask support to verify the order.")}</p>}
        {item.history.length > 0 && <details open><summary>{copy("补证记录","Review history")}</summary>
          {item.history.map((entry:Row) => <p key={entry.id} className="small">
            <strong>{labels[entry.action]}</strong> · {entry.actor_name} · {new Date(entry.created_at).toLocaleString(locale)}
            <br/>{entry.note}{entry.ticket_no && <> · {copy("售后单","Case")} {entry.ticket_no}</>}
          </p>)}
        </details>}
        {available.length > 0 && <>
          <label>{copy("核查意见（至少四个字符）","Review notes (at least 4 characters)")}
            <textarea rows={3} maxLength={1000} value={note} onChange={e=>setNotes(current=>({...current,[code]:e.target.value}))}/>
          </label>
          <div className="actions">{available.map(k =>
            <Action key={k} disabled={note.trim().length<4} primary={k === "approve" || k === "propose"} run={async () => {
              await request(path,"POST",{action:k,module_code:code,note:note.trim(),previous_id:item.previous_id,expected_hash:item.expected_hash});
              setNotes(current=>({...current,[code]:""}));
              reload();
              refresh();
            }}>{labels[k]}</Action>)}</div>
        </>}
      </div>;
    })}
  </Panel>;
}
