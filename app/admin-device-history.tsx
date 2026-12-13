"use client";

import Link from "next/link";
import {useState} from "react";
import {ErrorBlock, Table, Tag, useLoad, useWorkspaceStamp, type Row} from "./ui";
import type {FacilityContext} from "./admin-facilities";
import {deviceModes,facilityReadError} from "./admin-facility-feedback";

const filters=[
  ["","全部记录","All"],
  ["awaiting_upload","待上传","Awaiting upload"],["uploaded_unverified","待核实","Verification pending"],
  ["scanning","扫描中","Scanning"],["processing","处理中","Processing"],["ready","已就绪","Ready"],
  ["quarantined","已隔离","Quarantined"],["failed","失败","Failed"],["cancelled","已取消","Cancelled"],
];
const labels=[...filters,...deviceModes,
  ["maintenance","维护","Maintenance"],["fault_report","故障登记","Fault report"],["fault_resolved","故障排除","Fault resolution"],
  ["pc_remote_mobile","电脑遥控手机拍摄","PC-controlled mobile capture"],["mobile_local_capture","手机直接拍摄","Mobile capture"],
  ["pc_camera_capture","电脑相机拍摄","PC camera capture"],["gallery_file_import","相册或文件导入","Gallery or file import"],
  ["customer_attachment","客户附件","Customer attachment"],["legacy_migration","历史迁移","Legacy migration"],["system_derived","系统派生","System derivative"],
  ["receiving_outer","入库外包装","Receiving: outer packaging"],["receiving_open","入库开箱","Receiving: unpacking"],
  ["unmatched_package","待认领包裹","Unidentified package"],["inspection_shot","质检拍摄","Inspection capture"],
  ["inspection_measurement","质检测量","Inspection measurement"],["inspection_defect","质检缺陷","Inspection defect"],
  ["comparison_group","样品比较","Sample comparison"],["golden_sample_baseline","确认样基准","Golden sample baseline"],
  ["stocktake","盘点","Stocktake"],["storage_move","移库","Inventory movement"],["incident","异常","Incident"],
  ["packing_dispatch","打包发运","Packing and dispatch"],["after_sales","售后","After-sales"],["customer_reference","客户参考材料","Customer reference"],
  ["auth_request","接入申请","Access request"],["control_lease","设备控制租约","Control lease"],["calibration","校准与维护","Calibration & maintenance"],
  ["approved","已批准","Approved"],["rejected","已拒绝","Rejected"],["pending","待审核","Pending"],["active","有效","Active"],
  ["released","已释放","Released"],["expired","已过期","Expired"],["revoked","已撤销","Revoked"],
  ["passed","通过","Passed"],["open","未处理","Open"],["resolved","已恢复","Resolved"],
  ["device_test","设备测试","Equipment test"],["photo","照片","Photo"],["video","视频","Video"],["document","文档","Document"],
];

export function DeviceHistory({ctx,deviceId}:{ctx:FacilityContext; deviceId:string}) {
  const {l}=ctx, stamp=useWorkspaceStamp();
  const label=(key:string)=>{
    const value=labels.find(r=>r[0]===key);
    return value?l(value[1],value[2]):key;
  };
  const [page,go]=useState(1), [filter,select]=useState(""), [tests,toggle]=useState(false);
  const query=new URLSearchParams({page:String(page),page_size:"8",include_device_test:String(tests)});
  if(filter)query.set("processing_state",filter);
  const {data,error,reload,denied,refreshing}=useLoad("/staff/admin/media/devices/"+deviceId+"/history?"+query);
  const invalid=data && (data.device?.id!==deviceId || data.device?.warehouse_id!==ctx.site.id ||
    !data.storage || !data.sync_counts || !Array.isArray(data.events) || !Array.isArray(data.media?.items) || !data.media?.view_capabilities);
  const testsDenied=!!data && ((tests && data.media?.view_capabilities?.can_view_device_tests!==true)
    || (!tests && Array.isArray(data.media?.items) && data.media.items.some((m:Row)=>m.source_type==="device_test" || m.evidence_purpose==="device_test")));
  if(error || denied || testsDenied || invalid)return <>
    <ErrorBlock error={facilityReadError(l,denied || testsDenied)}/>
    {tests && (denied || testsDenied) ?
      <button type="button" className="button" onClick={()=>{go(1);toggle(false);}}>{l("返回非测试记录","Back to non-test records")}</button> :
      <button type="button" className="button" onClick={reload}>{l("重新核对设备历史","Retry history")}</button>}
  </>;
  if(!data || refreshing)return <p role="status">{l("正在核实设备与证据…","Checking device and evidence…")}</p>;
  const {device,sync_counts:counts,storage,media}=data;
  const uncertain=l("未核实","Not verified");
  const cost=storage.estimated_monthly_cost_cents;
  const expense=storage.cost_basis==="restricted"?l("费用由有权人员核对","Cost restricted to authorized staff"):
    storage.cost_basis!=="estimated_rate_card" || !Number.isFinite(cost) || !storage.currency ?l("缺少已核实资源或适用费率，费用未知","Cost unknown: no complete verified inventory and rates"):
    storage.currency+" "+(cost>0 && cost<1?"< 0.01":(cost/100).toFixed(2));
  return <section style={{overflowWrap:"anywhere"}}>
    <h3>{l("责任人与控制历史","Accountability and control history")}</h3>
    <p>{l("登记","Registered")} · {device.registered_by_name||uncertain} · {stamp(device.created_at)}<br/>
      {device.approved_at && <>{l("授权","Approved")} · {device.approved_by_name||uncertain} · {stamp(device.approved_at)}<br/></>}
      {device.revoked_at && <>{l("撤销","Revoked")} · {device.revoked_by_name||uncertain} · {stamp(device.revoked_at)}<br/></>}
      {l("工位","Station")} · {device.station_code || l("未绑定","Unassigned")} · {l("授权代次","Authorization generation")} {device.auth_generation}
    </p>
    <details><summary>{l("申请、控制租约和维护（最近 40 条）","Requests, control leases and service (last 40)")}</summary>
      <Table headers={[l("操作人 · 事件","Operator · event"),l("发起时间","Start"),l("状态 · 结束","Status · end")]}
        rows={data.events.map((e:Row)=>[
          <div className="cell-stack" key="actor">{e.operator_name||uncertain}<small>{label(e.event_source)}</small></div>,
          stamp(e.at),<div className="cell-stack" key="result">{label(e.status)} {e.approver_name}
            {e.ended_at ? <small>{stamp(e.ended_at)}</small> : e.expires_at && <small>{l("到期","Expires")} · {stamp(e.expires_at)}</small>}
            {e.detail && <small>{e.event_source==="control_lease" ? <span translate="no">{e.detail}</span> : label(e.detail)}</small>}</div>
        ])} empty={l("暂无控制或审批记录。","No controls or decisions yet.")}/>
    </details>

    <h3>{l("设备证据与同步","Device evidence and synchronization")}</h3>
    <p>{l("仅统计有权查看的非测试记录。设备撤销不会改写原拍摄人或恢复设备权限。","Counts exclude tests. Revocation preserves authorship; viewing history does not reactivate devices.")}</p>
    <div className="actions">
      {([["",counts.total_records],["awaiting_upload",counts.awaiting_upload_count],["ready",counts.ready_count],
        ["quarantined",counts.quarantined_count],["failed",counts.failed_count]] as [string,number][]).map(([value,n])=>
        <button type="button" key={value} className={"button sm"+(!tests&&value===filter?" primary":"")}
          onClick={()=>{go(1);toggle(false);select(value);}}>{label(value)} · {n}</button>)}
    </div>
    {Boolean(counts.awaiting_upload_count||counts.quarantined_count||counts.failed_count)&&
      <p className="notice warning">{l("待传先核实原设备和本地文件。迟到、隔离或失败记录须逐件核查，不得作为已验收证据。","Verify pending originals on the source device. Late, failed or quarantined captures are not accepted evidence.")}</p>}
    <div className="form">
      <label>{l("同步状态","Sync status")}<select value={filter} onChange={e=>{go(1);select(e.target.value);}}>
        {filters.map(([id,zh,en])=><option key={id} value={id}>{l(zh,en)}</option>)}</select></label>
      {media.view_capabilities.can_view_device_tests && <label className="check">
        <input type="checkbox" checked={tests} onChange={e=>{go(1);toggle(e.target.checked);}}/>{l("同时显示设备测试（不作为业务证据）","Include equipment tests (not business evidence)")}</label>}
      <button className="button" type="button" onClick={reload}>{l("刷新同步情况","Refresh sync status")}</button>
    </div>
    <p>{l("符合条件","Matches")} · {media.total}</p>
    {media.items.map((m:Row)=><article className="card" key={m.id} style={{padding:12,marginBottom:10}}>
      <div className="row">
        <Link href={m.detail_path}>{l("核查证据","Inspect evidence")} · {label(m.media_kind)}</Link>
        <Tag tone={m.late_submission_flag || m.processing_state==="quarantined"?"yellow":"gray"}>{label(m.processing_state)}</Tag>
      </div>
      <p>{label(m.evidence_purpose)} · {label(m.source_type)}
        {m.late_submission_flag && l(" · 迟到待核"," · Late submission")}
        {m.quarantine_reason && " · "+m.quarantine_reason}</p>
      <p>{l("原拍摄人","Photographer")} · {m.capture_author_name||uncertain}
        {m.command_issuer_name && <><br/>{l("指令人","Command issuer")} · {m.command_issuer_name}</>}<br/>
        {l("上传人","Uploader")} · {m.uploader_name||uncertain}</p>
      <small>{l("实际拍摄","Captured")} · {m.actual_captured_at?stamp(m.actual_captured_at):l("时间未知","Time unknown")}
        {m.clock_skew_flagged && l(" · 时钟偏差"," · Clock skew")}<br/>
        {l("服务端收到","Received")} · {stamp(m.server_received_at)} · {m.original_size_bytes} B</small>
    </article>)}
    <div className="actions">
      {page>1 && <button type="button" className="button" onClick={()=>go(page-1)}>{l("上一页","Previous")}</button>}
      {page*media.page_size<media.total && <button type="button" className="button" onClick={()=>go(page+1)}>{l("下一页","Next")}</button>}
    </div>
    <details><summary>{l("存储用量与月费估算","Storage and estimated monthly cost")}</summary>
      <p>{l("按本设备可见的原件和衍生件逐实例去重计量，不按引用次数累加。","Originals and derivatives are deduplicated per storage instance, not counted by citations.")}
        {storage.includes_device_tests && l("包括设备测试。"," Includes equipment tests.")}</p>
      <p>{l("已核实体积","Verified size")} · {storage.measured_bytes===null?uncertain:storage.measured_bytes+" B"} · {l("待核实对象","Unverified objects")} {storage.unverified_objects}</p>
      <p>{l("估算月存储费","Estimate per month")} · {expense}</p>
      {storage.cost_basis==="estimated_rate_card" && storage.rate_basis?.map((r:Row)=><p className="muted" key={r.instance_key}>
        {r.instance_key} · {r.bytes} B · {r.rate_version} · {stamp(r.effective_from)} {l("起生效","effective")} · {r.currency} {Number(r.storage_gb_month_cents)/100} / GiB / {l("月","month")}</p>)}
      <small>{l("不含流量、操作和其他费用，不代表供应商账单。","Storage only. Excludes transfer and operations; not a provider invoice.")}</small>
    </details>
  </section>;
}
