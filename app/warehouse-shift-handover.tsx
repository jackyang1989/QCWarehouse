"use client";

import Link from "next/link";
import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { shiftHandoverEntry } from "./warehouse-shift-entry";
import { useLocale } from "./locale-context";
import { readPersistedCapture, sha256HexOfBlob } from "./capture-local-store";
import { Action, ErrorBlock, Form, request, stamp, text, useLoad, type Row } from "./ui";
import styles from "./warehouse-shift.module.css";

const base="/staff/dispatch/shift-handover";
const words:Record<string,[string,string]>={
  inspection:["质检","Inspection"],receiving:["收货","Receiving"],stocktake:["盘点","Stocktake"],
  packing:["打包","Packing"],qa_review:["报告复核","Report review"],ticket:["工单","Case"],
  scheduled:["已排班","Scheduled"],on_leave:["请假","On leave"],completed:["已完成","Completed"],cancelled:["已撤销","Cancelled"],
  in_progress:["执行中","In progress"],assigned:["已指派","Assigned"],queued:["待指派","Unassigned"],
  handover_pending:["待接班","Pending acceptance"],paused:["已暂停","Paused"],accepted:["已接班","Accepted"],
  item:["实物","Item"],golden:["确认样","Reference sample"],package:["包裹","Parcel"],
  approved:["已授权","Approved"],revoked:["已撤销","Revoked"],online:["在线","Online"],offline:["离线","Offline"],
  connected:["已连接","Connected"],reconnecting:["重连中","Reconnecting"],disconnected:["断开","Disconnected"],
  active:["有效","Active"],unknown:["未核实","Unknown"],expired:["已过期","Expired"],issued:["已下发","Issued"],
  acknowledged:["已响应","Acknowledged"],uploading:["上传中","Uploading"],upload_failed:["上传失败","Upload failed"],
  upload_paused:["暂停上传","Paused"],upload_authorized:["已获上传许可","Upload authorized"],
  local_persisted:["仅本机保存","Local only"],server_verifying:["服务端核验中","Server verifying"],
  LATE_AFTER_HANDOVER:["交接后送达","Received after handover"],
  LATE_AFTER_REVOCATION:["执行权限撤销后送达","Received after access was revoked"],
  LATE_WHILE_PAUSED:["任务暂停期间送达","Received during a pause"],
  LATE_AFTER_LEASE_EXPIRY:["执行租约过期后送达","Received after the task lease expired"],
  STALE_EXECUTION_GENERATION:["已非当前执行版本","Superseded execution generation"],
  LATE_SUBMISSION_AT_AUTHORIZATION:["申请上传时已迟交","Already late at upload authorization"],
  EXECUTION_GENERATION_DRIFT:["任务执行版本已变化","Task generation changed"],
  STAFF_REVOKED:["员工授权已失效","Operator no longer authorized"],
  DEVICE_LEASE_REVOKED:["设备控制租约已撤销","Device lease revoked"],
  COMMAND_CANCELLED:["拍摄指令已取消","Capture cancelled"],
  COMMAND_EXPIRED:["拍摄指令已过期","Capture command expired"],
  DEVICE_REVOKED_OR_UNAPPROVED:["设备未获批准或已撤销","Device unapproved or revoked"],
  DEVICE_GENERATION_MISMATCH:["设备授权版本已变化","Device authorization changed"],
  WORK_ITEM_MISSING:["原派工记录缺失","Original work item missing"],
  INTEGRITY_FAILED:["文件完整性核验失败","File integrity check failed"],
  SIZE_MISMATCH:["文件大小不符","File size mismatch"],
  SHA256_MISMATCH:["文件摘要不符","SHA-256 mismatch"],
  MIME_MAGIC_MISMATCH:["文件类型不符","File type mismatch"],
  quarantined:["已隔离","Quarantined"],processing:["原件处理中","Processing"],ready:["原件已备妥","Ready"],
  photo:["照片","Photo"],video:["录像","Video"],failed:["失败","Failed"],awaiting_upload:["待上传","Awaiting upload"],
};
function useCopy(){
  const zh=useLocale().locale==="zh-CN";
  return {zh,t:(cn:string,en:string)=>zh?cn:en,state:(v:string)=>words[v]?.[zh?0:1]??v?.replaceAll("_"," ")??"—"};
}
type Page="work_page"|"recovery_page"|"uploads_page"|"commands_page";
type Change=(page:Page,delta:number)=>void;
type Done=(notice:string)=>void;

function Pages({data,name,change}:{data:Row;name:Page;change:Change}) {
  const {t}=useCopy();
  if(!data.more&&data.page===1)return null;
  return <div className={styles.row}>
    <button type="button" className="button sm" disabled={data.page===1} onClick={()=>change(name,-1)}>{t("上一页","Back")}</button>
    <small>{t("第 ","Page ")}{data.page}</small>
    <button type="button" className="button sm" disabled={!data.more} onClick={()=>change(name,1)}>{t("下一页","Next")}</button>
  </div>;
}

export function WarehouseShiftHandover() {
  const {t,zh,state}=useCopy();
  const entry=shiftHandoverEntry(useSearchParams());
  const [selection,setSelection]=useState<{entry:string;params:string}>();
  const params=selection?.entry===entry?selection.params:entry;
  const setParams=(next:string)=>setSelection({entry,params:next});
  const [view,setView]=useState("tasks");
  const [message,setMessage]=useState("");
  const {data:d,error,reload}=useLoad(base+"?"+params);
  const pick=(id:string)=>{
    const next=new URLSearchParams(params);
    next.set("warehouse_id",d!.warehouse.id);
    next.set("work_item_id",id);
    setMessage("");setParams(next.toString());
  };
  const page:Change=(name,delta)=>{
    const next=new URLSearchParams(params);
    next.set("warehouse_id",d!.warehouse.id);
    next.set(name,String(Number(next.get(name)??1)+delta));
    if(name==="work_page")next.delete("work_item_id");
    setParams(next.toString());
  };
  const done:Done=(notice)=>{
    setMessage(notice);
    const next=d?.warehouse?"warehouse_id="+d.warehouse.id:"";
    if(params===next) reload();else setParams(next);
  };
  const tasks=d?.tasks;
  return <div className={styles.desk}>
    <div className={styles.row+" "+styles.between}>
      <div><h1>{t("班次交接","Shift handover")}</h1>
        <p>{t("开班先看优先任务与设备。离岗前核对实物、录像和待传原件。","Check priorities and equipment at shift start. Reconcile items, recordings and originals before leaving.")}</p>
      </div>
      <button className="button" type="button" onClick={()=>done("")}>{t("刷新当班队列","Refresh shift")}</button>
    </div>
    {message&&<div className={styles.ok} role="status">{message}</div>}
    {error?<ErrorBlock error={error}/>:!d?<p role="status">{t("正在核对本班记录…","Loading shift…")}</p>:
      !d.warehouse?<div className={styles.hold}>{t("没有可访问的仓库，请核对岗位授权。","No warehouse is available. Check your assigned scope.")}</div>:<>
      <section className={styles.panel}>
        <div className={styles.row+" "+styles.between}>
          <h2>{d.warehouse.shift_date} · {d.supervisor?t("仓内交接","Warehouse shift"):t("我的交接","My shift")}</h2>
          <label>{t("当前仓库","Warehouse")}<select name="warehouse" value={d.warehouse.id} onChange={e=>{setMessage("");setParams("warehouse_id="+e.target.value);}}>
            {d.warehouses.map((w:Row)=><option key={w.id} value={w.id}>{zh?w.name_zh:w.name_en} · {w.warehouse_code}</option>)}
          </select></label>
        </div>
        <dl className={styles.counts}>
          <div><dt>{t("未结任务","Open work")}</dt><dd>{d.summary.work}</dd></div>
          <div><dt>{t("已逾期","Overdue")}</dt><dd>{d.summary.overdue}</dd></div>
          <div><dt>{t("等待接班","Pending handover")}</dt><dd>{d.summary.handovers}</dd></div>
          <div><dt>{t("待传或待核验","Upload or verify")}</dt><dd>{d.uploads.rows[0]?.total??0}</dd></div>
        </dl>
        <small>{t("按仓库当地日期汇总。仅含服务端已收到的任务和设备记录。未联网终端、未保存内容及实物仍须现场清点。","Warehouse local date. Server records only. Check offline devices, unsaved work and physical items in person.")}</small>
        {d.offline.pending>0&&<div className={styles.hold}>{t("离线同步异常","Offline conflicts")}: {d.offline.pending} · <Link href="/wh/mobile-capture">{t("回移动台核对","Review on mobile")}</Link></div>}
      </section>
      <div className={styles.menu} role="group" aria-label={t("班次工作区","Shift sections")}>
        {[
          ["tasks",t("任务交接","Handover")],
          ["equipment",t("排班与设备","Shifts & devices")+" · "+d.devices.length],
          ["commands",t("录像与未结指令","Capture commands")+" · "+(d.commands.rows[0]?.total??0)],
          ["uploads",t("待传原件","Pending originals")+" · "+(d.uploads.rows[0]?.total??0)],
          ...(d.supervisor?[["recovery",t("隔离复核","Quarantine")+" · "+(d.recovery.rows[0]?.total??0)]]:[]),
          ["history",t("交接历史","Shift history")],
        ].map(([key,label])=><button key={key} className={styles.choice} type="button" aria-pressed={view===key} onClick={()=>{setMessage("");setView(key);}}>{label}</button>)}
      </div>
      {view==="tasks"&&<div className={styles.board}>
        <aside className={styles.panel}>
          <h2>{t("待办与接班","Work queue")}</h2>
          <small>{t("优先显示指派给你的交接，再按期限和优先级排序。","Your incoming handovers first, then due date and priority.")}</small>
          {!tasks.rows.length&&<p>{t("当前范围没有未结任务。","No open work in this scope.")}</p>}
          <div className={styles.stack+" "+styles.queue}>
            {tasks.rows.map((w:Row)=><button type="button" key={w.id} className={styles.choice+" "+styles.task}
              aria-pressed={d.detail?.id===w.id} onClick={()=>pick(w.id)}>
              <strong>{state(w.task_domain)} · {w.public_no??w.business_code??(t("优先级 ","Priority ")+w.priority)}</strong>
              <span>{w.owner??t("未分配","Unassigned")}{w.target?" → "+w.target:""} · {state(w.dispatch_status)}</span>
              {w.deadline&&<small className={w.overdue?styles.alert:""}>{w.overdue?t("已逾期 ","Overdue "):t("截止 ","Due ")}{stamp(w.deadline)}</small>}
            </button>)}
          </div>
          <Pages data={tasks} name="work_page" change={page}/>
        </aside>
        {d.detail?<Work key={d.detail.id+":"+d.detail.execution_generation} w={d.detail} supervisor={d.supervisor} done={done}/>:
          <section className={styles.panel}><h2>{t("收班前清点","Before leaving")}</h2><p>{t("请继续核对设备、待传原件及未结指令。空队列不代表设备或现场已交清。","Check equipment, pending originals and commands. An empty task list is not a physical handover.")}</p></section>}
      </div>}
      {view==="equipment"&&<Equipment d={d} done={done}/>}
      {view==="commands"&&<section className={styles.panel}><h2>{t("录像与未结指令","Open capture work")}</h2>
        <div className={styles.hold}>{t("有开始而无停止回执的录像须在原机位复核，不能将断线当作结束。","A recording without a stop receipt needs a check at its source. A disconnect is not a stop receipt.")}</div>
        {!d.commands.rows.length&&<p>{t("未发现未结指令。","No open commands recorded.")}</p>}
        {d.commands.rows.map((c:Row)=><div className={styles.record} key={c.command_key}>
          <strong className={c.recording?styles.alert:""}>{c.recording?t("录像未确认停止","Unconfirmed stop"):state(c.command_status)} · {c.device_code} · {c.station_code}</strong>
          <p>{c.display_name} · {c.command_key} · {state(c.evidence_purpose)}</p>
          <small>{t("最新回执","Latest receipt")}: {c.event_type?state(c.event_type)+" · "+stamp(c.server_recorded_at):t("尚未收到","Pending")}</small>
        </div>)}
        <Pages data={d.commands} name="commands_page" change={page}/>
      </section>}
      {view==="uploads"&&<UploadQueue d={d} done={done} change={page}/>}
      {view==="recovery"&&d.supervisor&&<Recovery rows={d.recovery} done={done} change={page}/>}
      {view==="history"&&<section className={styles.panel}><h2>{t("最近 12 次交接处理","Last 12 handover decisions")}</h2>
        {!d.history.length&&<p>{t("暂无记录","No records yet.")}</p>}
        {d.history.map((h:Row,i:number)=><div className={styles.record} key={i}>
          <strong>{state(h.status)} · {h.public_no??state(h.task_domain)} · {h.previous??t("未指派","Unassigned")} → {h.target}</strong>
          <p>{h.reason}</p><small>{stamp(h.accepted_at)} · {h.completed_by} · {h.station_code} · {t("交接版本","Generation")} {h.to_generation}</small>
        </div>)}
      </section>}
    </>}
  </div>;
}

function Work({w,supervisor,done}:{w:Row;supervisor:boolean;done:Done}) {
  const {t,state}=useCopy();
  const pre=w.preflight;
  const incoming=w.handover_id;
  const qaReturn=w.qa_return_handover_required===true;
  const scans:Row[]=Array.isArray(w.frozen_objects)?w.frozen_objects:[];
  const assignment=t("未指派","Unassigned");
  return <section className={styles.panel}>
    <div className={styles.row+" "+styles.between}>
      <h2>{state(w.task_domain)} · {w.public_no??w.business_code??state(w.dispatch_status)}</h2>
      {w.inspection_task_id&&<Link className="button sm" href={"/wh/task/"+w.inspection_task_id}>{t("查看质检任务","Open inspection")}</Link>}
    </div>
    <p>{w.owner??assignment} · {w.station_code??t("未指定工位","No station")} · {t("执行版本","Generation")} {w.execution_generation}</p>
    {w.required_skill_code&&<small>{t("所需技能","Required skill")}: {w.required_skill_code}</small>}
    <h3>{t("交接预检","Preflight")}</h3>
    <dl className={styles.counts}>
      <div><dt>{t("已存结果","Saved results")}</dt><dd>{pre.result_count}</dd></div>
      <div><dt>{t("执行租约","Active leases")}</dt><dd>{pre.active_leases}</dd></div>
      <div><dt>{t("未结指令","Commands")}</dt><dd>{pre.open_commands}</dd></div>
      <div><dt>{t("待传 / 隔离","Pending / held")}</dt><dd>{pre.pending_uploads} / {pre.quarantined}</dd></div>
    </dl>
    {pre.last_autosave&&<p>{t("最近自动保存","Last autosave")}: {stamp(pre.last_autosave)}</p>}
    {!!(pre.open_commands||pre.pending_uploads||pre.quarantined)&&<div className={styles.hold}>
      {t("还有未结拍摄或待核验原件。请到原设备核对，换班不会更改证据作者或将文件自动转入新任务。","Capture or verification is pending. Check the source device. A handover never transfers authorship or rebinds a file.")}</div>}
    {pre.objects.length?<ul className={styles.info}>{pre.objects.map((o:Row)=>
      <li key={o.kind+o.code}><strong>{state(o.kind)} {o.code}</strong> · {o.location??t("需现场核位","Verify location")}
        {o.label_pending&&<strong className={styles.alert}> · {t("标签未核验","Label not verified")}</strong>}
        {o.kind==="golden"&&<strong className={styles.alert}> · {t("已调出，核对封存状态","Checked out: confirm seal")}</strong>}</li>)}</ul>:
        <small>{t("没有可核对的关联实物码。现场物品与记录不一致时，请暂停并由主管核对。","No linked physical code. If the items differ, pause and ask a supervisor to check.")}</small>}
    {pre.attempts.length>0&&<details>
      <summary>{t("复核最近 12 条结果与尝试","Review last 12 results and attempts")}</summary>
      {pre.attempts.map((a:Row,i:number)=><div className={styles.record} key={i}>
        <strong>{a.item_key} · {a.component} · {state(a.status)}</strong>
        <small>{a.author} · {t("第 ","Attempt ")}{a.attempt} · {stamp(a.recorded_at)}</small>
      </div>)}
    </details>}
    {incoming?<div className={styles.stack}>
      <div className={styles.hold}><strong>{t("等待接班","Waiting for acceptance")} · {w.target} · {w.target_station??t("工位未指定","No station")}</strong>
        <p>{w.reason}</p><small>{stamp(w.requested_at)} · {t("交班时已保存","Saved at handover")}: {w.saved_count??"—"}</small></div>
      {w.can_accept&&<Form idempotent label={t("确认接班","Accept handover")} run={async(f,key)=>{
        await request("/staff/dispatch/handovers/"+incoming+"/accept","POST",{
          scanned_codes:f.getAll("scan").map(v=>String(v).trim()),notes:text(f,"notes")||null,
        },key);
        done(t("已接班。按当前工作台记录继续未完成项，已有结果署名不变。","Handover accepted. Continue outstanding work with existing authors preserved."));
      }}>
        {scans.map((o,i)=><label key={o.kind+o.code}>{t("扫描实物 ","Scan physical item ")}{i+1} / {scans.length}
          <input name="scan" autoComplete="off" required maxLength={128} onKeyDown={e=>{
            if(e.key==="Enter"){e.preventDefault();(e.currentTarget.form?.querySelectorAll<HTMLInputElement>("[name=scan]")[i+1])?.focus();}
          }}/></label>)}
        <label>{t("接班核对与待办","Acceptance notes")}<textarea name="notes" maxLength={500}/></label>
        <label className={styles.check}><input type="checkbox" name="reviewed" required/>
          {t("已核对实物、位置、原记录和未完成事项。","I checked custody, location, prior results and remaining work.")}</label>
      </Form>}
      {w.can_cancel&&<details><summary>{t("撤销这次交接","Cancel this handover")}</summary>
        <Form idempotent label={t("确认撤销交接","Confirm cancellation")} run={async(f,key)=>{
          const result=await request("/staff/dispatch/handovers/"+incoming+"/cancel","POST",{reason:text(f,"reason")},key);
          done(qaReturn && result.work_item?.dispatch_status==="paused"
            ? t("已撤销本次重派，任务仍暂停。请主管重新指定接手人并安排实物核验。","Reassignment cancelled. The task stays paused. A supervisor must select a delegate and arrange a physical check.")
            : t("交接已撤销。已重新核对原负责人的资格，不符合时退回待指派。","Cancelled. The previous operator was rechecked; unqualified work returns to the queue."));
        }}><label>{t("撤销原因","Reason")}<textarea name="reason" required minLength={2} maxLength={500}/></label></Form>
      </details>}
    </div>:<>
      {w.pause_reason&&<p className={styles.hold}>{qaReturn
        ? t("复核退回：待主管重派并扫码接班。","QA return: a supervisor must reassign the task and the delegate must scan to accept.")
        : w.pause_reason}</p>}
      <h3>{t("指定接班人","Select next operator")}</h3>
      <small>{qaReturn
        ? t("任务会保持暂停，直到接手人核验实物并扫码接班。","The task stays paused until the delegate verifies the physical items and scans to accept.")
        : t("提交后暂停当前执行权。请先保存本机工作，核实设备状态，说明剩余事项。接班时会重验岗位、排班和技能。","Submission pauses execution. Save local work, check equipment and describe remaining steps. Eligibility is rechecked at acceptance.")}</small>
      {qaReturn&&!supervisor?<div className={styles.hold}>{t("此任务须由主管发起复核退回重派。","Only a supervisor can reassign this returned task.")}</div>:
      !w.staff.length?<div className={styles.hold}>{t("没有可接班的在岗员工，请主管核对排班、仓库授权和技能。","No eligible replacement. Ask a supervisor to check shifts, scope and skills.")}</div>:
      <Form idempotent label={qaReturn?t("发起复核退回重派","Start QA-return reassignment"):t("暂停并发起交接","Pause and hand over")} run={async(f,key)=>{
        await request("/staff/dispatch/work-items/"+w.id+"/handovers","POST",{
          expected_generation:w.execution_generation,to_user_id:text(f,"person"),to_workstation_id:text(f,"station")||null,
          handover_type:qaReturn?"qa_return_reassign":text(f,"kind")||"relay",reason:text(f,"reason"),
        },key);
        done(t("交接已登记，旧执行权已暂停，等待接班确认。","Handover requested. Previous execution is paused until acceptance."));
      }}>
        <label>{t("接班员工","Next operator")}<select name="person" required defaultValue="">
          <option value="">{t("选择有资格的员工","Choose an eligible operator")}</option>
          {w.staff.map((a:Row)=><option key={a.id} value={a.id}>{a.display_name} {a.employee_no??""} · {a.minutes==null?t("未设班次","No shift set"):a.minutes+" min"}</option>)}
        </select></label>
        <label>{t("接班工位","Station")}<select name="station" defaultValue="">
          <option value="">{w.station_code?t("沿用原工位","Current station"):t("不指定工位","Unassigned station")}</option>
          {w.stations.map((s:Row)=><option key={s.id} value={s.id}>{s.station_code} · {t(s.name_zh,s.name_en)}</option>)}
        </select></label>
        {supervisor&&qaReturn&&<p>{t("交接方式：复核退回重派","Method: QA-return reassignment")}</p>}
        {supervisor&&!qaReturn&&<label>{t("交接方式","Method")}<select name="kind">
          <option value="relay">{t("换班接力","Shift relay")}</option><option value="reassign">{t("主管改派","Reassign")}</option>
          <option value="emergency_takeover">{t("紧急接管","Emergency takeover")}</option><option value="qa_return_reassign">{t("复核退回重派","QA return")}</option>
        </select></label>}
        <label>{t("交接原因、实物位置及后续事项","Reason, location and remaining work")}<textarea name="reason" required minLength={2} maxLength={500}/></label>
        <label className={styles.check}><input type="checkbox" name="saved" required/>{t("已核对现场情况、未保存操作及待传文件。","I checked the site, unsaved changes and pending uploads.")}</label>
      </Form>}
    </>}
  </section>;
}

function Equipment({d,done}:{d:Row;done:Done}) {
  const {t,state}=useCopy();
  const whId=d?.warehouse?.id?String(d.warehouse.id):"";
  const shiftDate=d?.warehouse?.shift_date?String(d.warehouse.shift_date):"";
  const shiftsLoad=useLoad(whId?`/staff/shifts?warehouse_id=${encodeURIComponent(whId)}&shift_date=${encodeURIComponent(shiftDate)}`:null);
  const roster:Row[]=Array.isArray(shiftsLoad.data?.shifts)?shiftsLoad.data.shifts:(d?.shifts??[]);
  const knownUsers=new Map<string,string>();
  for(const s of [...(d?.shifts??[]),...roster]){
    if(s?.user_id) knownUsers.set(String(s.user_id),String(s.display_name??s.shift_code??s.user_id));
  }
  const updateShiftStatus=async(shiftId:string,nextStatus:"scheduled"|"on_leave"|"completed"|"cancelled")=>{
    await request(`/staff/shifts/${shiftId}/status`,"PATCH",{status:nextStatus});
    shiftsLoad.reload();
    done(t(`排班状态已更新为 ${state(nextStatus)}。`,`Shift status updated to ${state(nextStatus)}.`));
  };
  return <div className={styles.board}>
    <section className={styles.panel}>
      <div className={styles.row+" "+styles.between}>
        <h2>{t("今日排班","Today's shifts")}</h2>
        <button type="button" className="button sm" onClick={shiftsLoad.reload}>{t("刷新排班","Refresh shifts")}</button>
      </div>
      {shiftsLoad.error&&<ErrorBlock error={shiftsLoad.error}/>}
      {!roster.length&&<p>{t("未记录本日排班，不能推定人员在岗。","No shift on record; presence is unverified.")}</p>}
      {roster.map((s:Row)=><div className={styles.record} key={s.id}>
        <strong>{(s.display_name||knownUsers.get(String(s.user_id))||String(s.user_id).slice(0,8))} · {s.shift_code}</strong>
        <p>{String(s.start_time??"").slice(0,5)} – {String(s.end_time??"").slice(0,5)} · {state(s.status)}</p>
        <small>{s.station_code??t("未绑定工位","No station")} · {s.available_minutes} min{s.notes?` · ${s.notes}`:""}</small>
        {d?.supervisor&&<div className={styles.row} style={{gap:6,marginTop:6,flexWrap:"wrap"}}>
          {(["scheduled","completed","on_leave","cancelled"] as const).filter(st=>st!==s.status).map(st=>(
            <Action sm key={st} run={()=>updateShiftStatus(String(s.id),st)}>{state(st)}</Action>
          ))}
        </div>}
      </div>)}
      {d?.supervisor&&whId&&<details style={{marginTop:10}}>
        <summary className="button sm">{t("登记或调整排班","Schedule or update shift")}</summary>
        <Form label={t("保存排班记录","Save shift record")} run={async f=>{
          await request("/staff/shifts","PUT",{
            warehouse_id:whId,
            user_id:text(f,"user_id"),
            workstation_id:text(f,"workstation_id")||null,
            shift_date:text(f,"shift_date"),
            shift_code:text(f,"shift_code"),
            start_time:text(f,"start_time"),
            end_time:text(f,"end_time"),
            available_minutes:Number(text(f,"available_minutes"))||480,
            status:text(f,"status"),
            notes:text(f,"notes")||undefined,
          });
          shiftsLoad.reload();
          done(t("排班记录已保存。","Shift record saved."));
        }}>
          <label>{t("员工 ID（可从下拉提示选择）","Staff User ID")}
            <input name="user_id" required list="qcw-shift-staff-list" placeholder="UUID"/>
          </label>
          <datalist id="qcw-shift-staff-list">
            {[...knownUsers.entries()].map(([uid,lbl])=><option key={uid} value={uid}>{lbl}</option>)}
          </datalist>
          {Array.isArray(d?.stations)&&d.stations.length>0&&<label>{t("默认工位（选填）","Workstation (optional)")}
            <select name="workstation_id" defaultValue="">
              <option value="">{t("不绑定固定工位","Any workstation")}</option>
              {d.stations.map((st:Row)=><option key={st.id} value={st.id}>{st.station_code} · {t(st.name_zh,st.name_en)}</option>)}
            </select>
          </label>}
          <label>{t("班次日期","Shift Date")}<input name="shift_date" type="date" required defaultValue={shiftDate}/></label>
          <label>{t("班次编码","Shift Code")}<input name="shift_code" required defaultValue="DAY-A" pattern="[A-Za-z0-9._-]+"/></label>
          <label>{t("开始时间 (HH:MM)","Start Time (HH:MM)")}<input name="start_time" required defaultValue="09:00"/></label>
          <label>{t("结束时间 (HH:MM)","End Time (HH:MM)")}<input name="end_time" required defaultValue="18:00"/></label>
          <label>{t("可用工时（分钟）","Available Minutes")}<input name="available_minutes" type="number" min={1} max={960} required defaultValue={480}/></label>
          <label>{t("排班状态","Shift Status")}
            <select name="status" defaultValue="scheduled">
              <option value="scheduled">{state("scheduled")}</option>
              <option value="on_leave">{state("on_leave")}</option>
              <option value="completed">{state("completed")}</option>
              <option value="cancelled">{state("cancelled")}</option>
            </select>
          </label>
          <label>{t("备注（选填）","Notes (optional)")}<input name="notes" maxLength={500}/></label>
        </Form>
      </details>}
    </section>
    <section className={styles.panel}><h2>{t("机位与设备","Stations and devices")}</h2>
      <small>{t("线上状态只反映设备回执。开班需试机，收班需在原终端确认录像停止与待传文件。","Telemetry is not a physical check. At shift start test the equipment. Before leaving, confirm recording has stopped and inspect pending files on the original device.")}</small>
      {!d.devices.length&&<p>{t("没有已接入或留有待传记录的设备。","No approved devices or pending originals recorded.")}</p>}
      {d.devices.map((a:Row)=><div className={styles.record} key={a.device_code}>
        <strong>{a.station_code} · {a.device_code} · {state(a.device_role)}</strong>
        <p>{state(a.approval_status)} · {state(a.online_status)} · {a.session_status?state(a.session_status):t("无活动会话","No active session")}</p>
        {a.calibration_due&&<p className={styles.alert}>{t("校准已到期","Calibration overdue")}</p>}
        {a.session_status&&<small>{t("控制","Control")}: {state(a.control_channel_state)} · {t("上传","Upload")}: {state(a.upload_channel_state)} · {stamp(a.last_control_ack_at)}</small>}
      </div>)}
      <Link href="/wh/mobile-capture">{t("检查移动终端","Check mobile terminal")}</Link>
    </section>
  </div>;
}

function UploadQueue({d,done,change}:{d:Row;done:Done;change:Change}) {
  const {t,state}=useCopy();
  return <section className={styles.panel}>
    <h2>{t("原件传输与取回","Original transfer and recovery")}</h2>
    <small>{t("只认服务端登记的原队列。断线不代表丢失或已上传；核验前不得删除设备原件。","Only registered queue entries are shown. A disconnect does not prove upload or loss. Keep originals until verified.")}</small>
    {!d.uploads.rows.length&&<p>{t("当前无已登记的待传文件。","No registered pending uploads.")}</p>}
    {d.uploads.rows.map((q:Row)=>{
      const inactive=q.approval_status!=="approved"||q.generation_changed||q.staff_unavailable||q.inactive_source;
      const canRecover=inactive&&q.matched_command&&!q.restricted_video&&(!q.evidence_id||q.processing_state==="awaiting_upload");
      const canVerify=q.evidence_id&&!["quarantined","awaiting_upload","cancelled"].includes(q.processing_state);
      const verify=async(id:string)=>request("/staff/capture/local-queue/"+q.id+"/verify-evidence","POST",{evidence_id:id});
      return <div key={q.id} className={styles.record}>
        <strong>{state(q.file_kind)} · {q.author} · {q.device_code} · {state(q.queue_state)}</strong>
        <p>{q.command_key??t("缺少原拍摄指令","Original command missing")} · {q.bytes_uploaded} / {q.file_size_bytes} B</p>
        <small>{stamp(q.updated_at)} · {q.local_storage_backend} · {state(q.approval_status)} · {q.capture_key}</small>
        {q.last_error_code&&<p className={styles.alert}>{q.last_error_code}</p>}
        {q.processing_state==="quarantined"&&<strong className={styles.alert}>{t("原件已隔离，请主管在隔离复核中处理。","Held for supervisor review.")}</strong>}
        {canVerify&&d.supervisor&&<div><Action sm run={async()=>{
          const result=await verify(q.evidence_id);
          done(result.queue_state==="ready_verified"?t("原件已核验，未删除本机文件。","Verified. The local file was not deleted."):t("服务端尚未核验完成，请稍后刷新。","Verification is pending. Check again later."));
        }}>{t("复核原件入库状态","Check archived original")}</Action></div>}
        {!canVerify&&!q.processing_state?.includes("quarantined")&&(
          !inactive?<small>{t("请从原终端继续传输。","Resume transfer on the original device.")}</small>:
          !q.matched_command||q.restricted_video?<div className={styles.hold}>{t("隔离保留：缺少匹配的原指令、会话或需专用录像授权，不能从此处代传。","Retain the original. No matching command / session, or dedicated video authorization is required.")}</div>:
          !d.supervisor?<p className={styles.alert}>{t("原授权失效，请交由本仓主管核验。","Authorization expired. Contact the warehouse supervisor.")}</p>:null)}
        {canRecover&&d.supervisor&&<details>
          <summary>{t("主管隔离取回","Recover into quarantine")}</summary>
          <small>SHA-256 · {q.expected_sha256}</small>
          <Form label={t("核对并传入隔离区","Verify and upload into quarantine")} run={async f=>{
            const file=f.get("original");
            const blob=file instanceof File&&file.size?file:await readPersistedCapture({
              captureKey:q.capture_key,mimeType:q.mime_type,sizeBytes:Number(q.file_size_bytes),sha256Hex:q.expected_sha256,
              backend:q.local_storage_backend==="opfs"?"opfs":"indexeddb",createdAtIso:q.updated_at,
            }).catch(()=>{throw new Error(t("未在本机找到对应原件，请从原设备选择已登记的文件。","Original not found on this device. Select the exact registered file."));});
            if(blob.size!==Number(q.file_size_bytes))throw new Error(t("文件大小不符。","File size mismatch."));
            const sha=await sha256HexOfBlob(blob);
            if(sha!==q.expected_sha256)throw new Error(t("文件摘要不符，未发起上传。","File hash mismatch. Upload not started."));
            const auth=await request(base+"/uploads/"+q.id+"/recover","POST",{sha256:sha,size_bytes:blob.size,reason:text(f,"reason")});
            if(!auth.upload?.url)throw new Error(t("未取得上传授权。","Upload authorization unavailable."));
            const put=await fetch(auth.upload.url,{method:"PUT",headers:auth.upload.headers,body:blob,signal:AbortSignal.timeout(60000)});
            if(!put.ok)throw new Error(t("原件上传失败，保留本机文件后重试。","Upload failed. Retain the file and retry."));
            const completed=await request("/evidence/"+auth.evidence_id+"/complete","POST",{});
            if(!completed.quarantined)throw new Error(t("未确认隔离结果，请停止并核查。","Quarantine not confirmed. Stop and check."));
            const result=await verify(auth.evidence_id);
            if(result.queue_state!=="quarantined")throw new Error(t("待传记录尚未匹配，请刷新复核。","Queue match pending. Refresh to review."));
            done(t("已传至隔离区。请核对原作者及任务，不会自动采纳或删除文件。","Held for review. Check authorship and task context. No automatic acceptance or deletion."));
          }}>
            <label>{t("原设备文件（留空则查本机原队列）","Original file (leave blank to check this device)")}<input name="original" type="file" accept={q.mime_type} required={q.local_storage_backend==="native_sandbox"}/></label>
            <label>{t("取回原因和原始文件来源","Reason and file origin")}<textarea name="reason" required minLength={4} maxLength={400}/></label>
            <label className={styles.check}><input type="checkbox" required/>{t("已核对设备、原拍摄人和拍摄指令。","I confirmed the device, original operator and command.")}</label>
          </Form>
        </details>}
      </div>;
    })}
    <Pages data={d.uploads} name="uploads_page" change={change}/>
  </section>;
}

function Recovery({rows,done,change}:{rows:Row;done:Done;change:Change}) {
  const {t,state}=useCopy();
  return <section className={styles.panel}>
    <h2>{t("主管隔离复核","Supervisor review")}</h2>
    <small>{t("原件与晚到记录分开处理。采纳后保留原始拍摄者，媒体仍须经过后台核验，不会自动用于报告。","Review originals separately from late records. Acceptance preserves authorship; processing and report inclusion remain separate.")}</small>
    {!rows.rows.length&&<p>{t("当前范围没有待复核记录。","No quarantined items in this scope.")}</p>}
    {rows.rows.map((r:Row)=><div key={r.kind+r.id} className={styles.record}>
      <strong>{r.kind==="media"?t("媒体原件","Original media"):t("晚到记录 · 非原件","Late record, not an original")} · {r.author??t("作者待核","Unknown operator")} · {stamp(r.created_at)}</strong>
      {r.inspection_task_id&&r.public_no
        ?<p><Link className="button sm" href={"/wh/task/"+r.inspection_task_id}>{t("核对原质检任务","Check original inspection")} · {r.public_no}</Link></p>
        :<p>{t("没有可核验的质检任务链接，请对照原始业务记录。","No verified inspection link. Check the original business record.")}</p>}
      <p>{[r.item_code,r.device_code,r.command_key,r.checkpoint_code,r.evidence_purpose,r.capture_key].filter(Boolean).join(" · ")}</p>
      <small>{r.generation!=null?t("原执行版本 ","Original generation ")+r.generation+" · ":""}
        {(r.quarantine_reason??"").split(";").filter(Boolean).map((reason:string)=>{
          const value=reason.trim(),code=value.split("(")[0];
          return state(code)+value.slice(code.length);
        }).join(t("；","; "))}</small>
      <small>SHA-256 · {r.digest}</small>
      {!r.can_accept&&<div className={styles.hold}>{t("完整性或原始上下文未核实，不能采纳。","Integrity or source context unverified. Acceptance blocked.")}</div>}
      <details>
        <summary>{t("核对并处理","Review and decide")}</summary>
        <Form idempotent label={t("提交复核决定","Record decision")} run={async(f,key)=>{
          const accept=text(f,"decision")==="accept",note=text(f,"note");
          if(r.kind==="media")await request("/staff/evidence/"+r.id+"/resolve-quarantine","POST",{
            decision:accept?"accept_preserving_author":"reject_reshoot",note,
          },key);
          else await request("/staff/dispatch/quarantined-evidence/"+r.id+"/resolve","POST",{
            resolution:accept?"accepted_preserving_author":"rejected_reshoot",note,
          },key);
          done(accept?t("已按原作者采纳。媒体处理完成后请复核入库状态。","Accepted under the original author. Verify archival after processing."):
            t("已退回重拍，保留原始记录。","Rejected for reshoot. The original record is retained."));
        }}>
          <label>{t("处理决定","Decision")}<select required name="decision" defaultValue="">
            <option value="">{t("请选择","Choose")}</option>
            {r.can_accept&&<option value="accept">{t("保留原始作者采纳","Accept with original author")}</option>}
            <option value="reject">{t("退回重拍","Reject for reshoot")}</option>
          </select></label>
          <label>{t("核验依据和后续处理","Verification basis and next steps")}<textarea name="note" required minLength={2} maxLength={400}/></label>
          <label className={styles.check}><input required type="checkbox"/>{t("已核对任务、实物、原作者和原始摘要。","I reviewed task, item, operator and original hash.")}</label>
        </Form>
      </details>
    </div>)}
    <Pages data={rows} name="recovery_page" change={change}/>
  </section>;
}
