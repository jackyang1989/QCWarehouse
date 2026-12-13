"use client";

import Link from "next/link";
import { deviceModes as modes, facilityReadError, type FacilityText } from "./admin-facility-feedback";
import { useState } from "react";
import { Field, Form, Panel, Select, Table, Tag, text, useLoad, useWorkspaceStamp, type Row } from "./ui";
import type { FacilityContext } from "./admin-facilities";
import {DeviceHistory} from "./admin-device-history";

type EquipmentProps = {
  ctx:FacilityContext; isDevicePage:boolean; editing:boolean; devices:Row[]; requests:Row[]; stations:Row[];
  policy?:Row; candidates:Row[]; skills:Row[];
};
const tools = [["camera","相机","Camera"],["scanner","扫码枪","Scanner"],["scale","电子秤","Scale"],["printer","打印机","Printer"],["workstation_terminal","工位终端","Terminal"]];
const types = [["A_receiving","A · 收货","A · Receiving"],["B_inspection_shoot","B · 质检拍摄","B · Inspection"],["C_pack_handover","C · 包装交接","C · Handover"]];
const ownership = [["warehouse_owned","仓库自有","Warehouse-owned"],["shared_terminal","共享终端","Shared terminal"],["temp_mobile","临时移动设备","Temporary mobile device"]];
const states = [["active","有效","Active"],["maintenance","维护","Maintenance"],["disabled","停用","Disabled"],["pending","待审批","Pending"],["approved","已批准","Approved"],
  ["pending_approval","待审批","Pending"],["rejected","已拒绝","Rejected"],["revoked","已撤销","Revoked"],["preregistered","预登记","Preregistered"],
  ["online","在线","Online"],["offline","离线","Offline"],["fault","故障","Fault"],["calibration_expired","校准过期","Calibration expired"],
  ["expired","已过期","Expired"],["pending_exam","待考核","Pending exam"],["suspended","已暂停","Suspended"],["cancelled","已取消","Cancelled"]];
function words({l}: FacilityContext) {
  const options = (list:string[][])=>list.map(([id,zh,en])=>({id,label:l(zh,en)}));
  const label = (list:string[][],code:string)=> options(list).find(c=>c.id===code)?.label || code || "—";
  const state = (code:string)=><Tag key={code}>{label(states,code)}</Tag>;
  return {options,label,state};
}

export function Equipment(props: EquipmentProps) {
  const {ctx,isDevicePage,devices,requests,stations,policy,skills,editing} = props;
  const {l,site,name,edit,actor,superAdmin} = ctx;
  const {label,state} = words(ctx);
  const stamp = useWorkspaceStamp();
  const [query,setQuery] = useState("");
  const [pending,onlyPending] = useState(false);
  const action=(op:string,title:FacilityText,r?:Row)=><button key={op} type="button" className="button sm" onClick={()=>edit(title,op,r)}>{l(...title)}</button>;
  const station=(r:Row)=>!r.workstation_id ? l("未绑定工位","Not assigned") :
    stations.find(s=>s.id===r.workstation_id)?.station_code || l("工位待核实","Station not verified");
  const archived = site.status==="archived" || ctx.detail.warehouse.status==="archived";
  const matches=(r:Row)=>[r.device_code,r.model,r.manufacturer,r.applicant,station(r)].join(" ").toLowerCase().includes(query.trim().toLowerCase());
  if (editing) return <EquipmentForm {...props}/>;
  if (!isDevicePage) return <>
    <Panel title={l("作业工位","Workstations")} badge={!archived && action("station",["新建工位","New station"])}>
      <Table headers={[l("工位","Station"),l("区域 · 类型","Zone · use"),l("所需设备","Required equipment"),l("已绑定且已获批","Assigned and approved"),l("状态","State"),l("操作","Action")]}
        rows={stations.map(r=>[name(r)+" · "+r.station_code,(ctx.detail.zones.find((z:Row)=>z.id===r.zone_id)?.zone_code || "—")+" · "+label(types,r.station_type),
          r.required_device_roles.map((code:string)=>label(tools,code)).join(" / ") || "—",
          devices.filter(d=>d.workstation_id===r.id && d.approval_status==="approved").map(d=>d.device_code).join(" / ") || "—",
          state(r.status),!archived && action("stationStatus",["调整状态","Change status"],r)])}
        empty={l("暂无工位，请按收货、质检或交接业务建站。","No stations. Set up receiving, inspection or handover.")}/>
    </Panel>
    <Capability ctx={ctx} skills={skills}/>
    <Panel title={l("质检资质","Inspector certifications")} subtitle={l("仅显示你有权审核的员工和自己的记录。资质作用于员工，不仅限于本仓。","Your records and authorized staff. Certifications apply across the employee’s entire scope.")}
      badge={props.candidates.length>0 && action("grant",["登记资质","Certify inspector"])}>
      <Table headers={[l("员工","Employee"),l("技能","Skill"),l("品类 · 服务","Category · service"),l("有效期至","Valid until"),l("状态","State"),l("操作","Action")]}
        rows={skills.map(r=>[r.display_name,r.skill_code,[r.category_code,r.service_code].filter(Boolean).join(" · ")||"—",stamp(r.valid_until),state(r.status),
          actor.id!==r.user_id && r.status!=="revoked" && <div className="actions" key="skill">{action("grant",["复审","Review"],r)}{action("revokeSkill",["撤销","Revoke"],r)}</div>])}
        empty={l("暂无授权范围内的资质记录。","No certifications available in scope.")}/>
    </Panel>
  </>;
  const waiting = requests.filter(r=>r.request_status==="pending");
  return <>
    {!archived && !stations.some(s=>s.status==="active") && <p className="notice">
      {l("本仓暂无可用工位。可先登记未绑定的设备；如需固定工位，请先","No active station here. You can register unassigned equipment, or ")}
      <Link href={"/admin/workstations?site="+encodeURIComponent(site.warehouse_code)}>{l("创建或启用工位","create or activate a station")}</Link>{l("。",".")}
    </p>}
    <Panel title={l("设备准入策略","Device access policy")} badge={superAdmin && !archived && action("policy",["配置本仓策略","Configure policy"])}>
      <p>{label(modes,policy?.mode)} · {policy?.warehouse_id==="*"?l("继承全局默认","Inherited default"):l("本仓覆盖","Site override")} · {l("最长租约","Maximum lease")} {policy?.max_lease_minutes} {l("分钟","min")}</p>
      <p>{l("授权不代表设备在线；故障和过期校准会阻断可用性。","Approval is distinct from connectivity. Faults and expired calibration block availability.")}</p>
      <div className="actions">
        <input type="search" placeholder={l("搜索设备、工位、申请人","Device, station or applicant")} aria-label={l("设备筛选","Filter devices")} value={query} onChange={e=>setQuery(e.target.value)}/>
        {!archived && policy?.mode==="preregistered_only" && action("pre",["预登记设备","Preregister"])}
        {!archived && action("request",["申请设备授权","Request access"])}
      </div>
    </Panel>
    <Panel title={l("接入申请","Access requests")+" · "+waiting.length+" "+l("待审批","pending")}
      badge={<label className="checkrow"><input type="checkbox" checked={pending} onChange={e=>onlyPending(e.target.checked)}/>{l("只看待审批","Pending only")}</label>}>
      <Table headers={[l("设备 · 工位","Device · station"),l("用途 · 归属","Use · ownership"),l("申请人 · 时间","Applicant · date"),l("裁定","Decision"),l("操作","Action")]}
        rows={(pending?waiting:requests).filter(matches).map(r=>[r.device_code+" · "+station(r),label(tools,r.device_role)+" · "+label(ownership,r.ownership_type),
          (r.applicant || l("申请人待核实","Applicant not verified"))+" · "+stamp(r.created_at),<div key="decision" className="cell-stack">{state(r.request_status)}<small>{r.approver} {r.decision_note}</small></div>,
          r.request_status==="pending" && !archived ? (r.requested_by===actor.id ? l("等待他人审核","Await another reviewer") : action("decision",["审批","Review"],r)) : stamp(r.decision_at)])}
        empty={l("没有匹配的申请。","No matching requests.")}/>
    </Panel>
    <Panel title={l("设备档案与维护","Devices and maintenance")}>
      <Table headers={[l("设备 · 工位","Device · station"),l("型号","Model"),l("授权","Access"),l("连接","Connection"),l("校准到期","Calibration due"),l("操作","Action")]}
        rows={devices.filter(matches).map(r=>[r.device_code+" · "+station(r),[label(tools,r.device_role),r.manufacturer,r.model].filter(Boolean).join(" · "),
          state(r.approval_status),state(r.online_status),stamp(r.calibration_due_at),
          <div key="actions" className="actions">{action("detail",["档案","Details"],r)}
            {!archived && r.approval_status==="approved" && action("log",["校准 / 故障","Service"],r)}
            {!archived && !["revoked","rejected"].includes(r.approval_status) && action("revoke",["撤销","Revoke"],r)}</div>])}
        empty={l("没有匹配的设备。","No matching devices.")}/>
    </Panel>
  </>;
}

function EquipmentForm({ctx,stations,policy,candidates}:EquipmentProps) {
  const [log,setLog] = useState("calibration:passed");
  const [decision,decide] = useState("");
  const stamp = useWorkspaceStamp();
  const {l,site,editor,save} = ctx;
  const {options} = words(ctx);
  const {title,record:r,operation:op} = editor!;
  if(op==="stationStatus") return <Form idempotent label={title} run={(f,key)=>save("/staff/workstations/"+r.id+"/status",{status:text(f,"status")},key,"PATCH")}>
    <p>{r.station_code}</p><Select name="status" label={l("状态","Status")} choices={options(states.slice(0,3))} value={r.status}/>
  </Form>;
  if (op==="station") return <Form idempotent label={title} run={(f,key)=>save("/staff/workstations",{
    warehouse_id:site.id, station_code:text(f,"code"), name_zh:text(f,"zh"), name_en:text(f,"en"), station_type:text(f,"type"),
    zone_id:text(f,"zone")||null, required_device_roles:f.getAll("tools"),
  },key)}>
    <label>{l("工位编号","Station code")}<input name="code" required pattern="[A-Za-z0-9._\-]{2,60}"/></label>
    <small>{l("2–60 位，可用英文字母、数字、点、下划线和短横线。","Use 2–60 letters (A–Z), digits, periods, underscores or hyphens.")}</small>
    <Field name="zh" label={l("中文名","Chinese name")}/><Field name="en" label={l("英文名","English name")}/>
    <Select name="type" label={l("作业类型","Work type")} choices={options(types)}/>
    <Select name="zone" label={l("库区","Zone")} choices={ctx.detail.zones.filter((z:Row)=>z.status==="active").map((z:Row)=>({id:z.id,label:ctx.name(z)}))} required={false}/>
    <p>{l("所需设备","Required equipment")}</p>
    <div className="actions">{options(tools).map(t=><label className="check" key={t.id}><input name="tools" type="checkbox" value={t.id}/>{t.label}</label>)}</div>
  </Form>;
  const when = (f:FormData,field:string)=>{
    const input = text(f,field);
    if (!input) return null;
    const date = new Date(input);
    if (!Number.isFinite(date.getTime())) throw new Error(l("请核对日期和时间。","Check the date and time."));
    return date.toISOString();
  };
  const reason = <label>{l("原因与依据","Reason and evidence")}<textarea name="reason" required minLength={4} maxLength={500}/></label>;
  if (op==="grant") return <Form idempotent label={title} run={(f,key)=>save("/staff/inspector-skills",{
    user_id:r.user_id || text(f,"person"),skill_code:r.skill_code || text(f,"skill"),category_code:text(f,"category")||null,
    service_code:text(f,"service")||null,status:text(f,"status"),evidence_note:text(f,"reason"),
    valid_until:when(f,"until") || r.valid_until || null,
  },key,"PUT")}>
    {r.id ? <p>{r.display_name} · {r.skill_code} · {stamp(r.valid_until)}</p> : <>
      <Select name="person" label={l("质检员","Inspector")} choices={candidates.map(u=>({id:u.id,label:[u.display_name,u.employee_no].filter(Boolean).join(" · ")}))}/>
      <Field name="skill" label={l("技能编码（小写）","Skill code (lowercase)")}/>
    </>}
    <Field name="category" label={l("适用品类编码","Category code")} required={false} value={r.category_code??""}/>
    <Field name="service" label={l("服务编码","Service code")} required={false} value={r.service_code??""}/>
    <Select name="status" label={l("考核状态","Certification")} choices={options(states.filter(([id])=>["pending_exam","active","suspended"].includes(id)))} value={r.status}/>
    <Field type="datetime-local" name="until" label={l("新有效期（留空保留原时限）","New expiry (blank keeps the existing date)")} required={false}/>{reason}
  </Form>;
  if (op==="revokeSkill" || op==="revoke") return <Form idempotent label={title} run={(f,key)=>
    save((op==="revoke"?"/staff/devices/":"/staff/inspector-skills/")+r.id+"/revoke",{reason:text(f,"reason")},key)}>
    <p className="notice warning">{op==="revoke" ? r.device_code+" · "+l("将立即撤销设备授权和控制租约，取消待执行命令。","Revokes access and control leases and cancels pending commands immediately.") :
      r.display_name+" · "+r.skill_code+" · "+l("该员工将不再符合此技能要求。","This employee will no longer match this skill.")}</p>{reason}
    <label className="check"><input type="checkbox" required/>{l("确认撤销","Confirm revocation")}</label>
  </Form>;
  if (op==="policy" && ctx.superAdmin && policy) return <Form idempotent label={title} run={(f,key)=>save("/staff/device-access-policies",{
    warehouse_id:site.id,mode:text(f,"mode"),max_lease_minutes:Number(text(f,"minutes")),allow_owner_self_confirm:policy.allow_owner_self_confirm,
  },key,"PUT")}>
    <p className="notice">{l("仅覆盖本仓，不改变已有设备授权。保留现有自有设备确认规则：","Only this site changes. Existing grants remain intact. Current owner confirmation policy: ")}
      {policy.allow_owner_self_confirm?l("允许明确确认","Explicit confirmation"):l("关闭","Off")}</p>
    <Select name="mode" label={l("登记方式","Registration mode")} choices={options(modes)} value={policy.mode}/>
    <Field name="minutes" type="number" min={1} max={1440} value={policy.max_lease_minutes} label={l("租约上限（分钟）","Maximum lease (minutes)")}/>
    <label className="check"><input type="checkbox" required/>{l("已核对本仓准入规则，不授权个人设备自行接入","Reviewed the site policy; no personal-device access granted")}</label>
  </Form>;
  if (op==="pre" || op==="request") return <Form idempotent label={title} run={(f,key)=>save(op==="pre"?"/staff/devices/preregister":"/staff/device-requests",{
    warehouse_id:site.id,workstation_id:text(f,"station") || null,device_code:text(f,"code"),device_role:text(f,"role"),
    hardware_fingerprint:text(f,"instance"),ownership_type:text(f,"owner"),manufacturer:text(f,"manufacturer")||null,model:text(f,"model")||null,
  },key)}>
    <p className="notice">{l("仅登记已获准的设备实例。预登记和申请均不代表准入或在线。请勿填写私人手机标识。","Register approved instances only, never a personal identifier. Registration alone does not grant access.")}</p>
    <label>{l("设备资产编号","Asset code")}<input name="code" required pattern="[A-Za-z0-9._\-]{3,60}"/></label>
    <small>{l("3–60 位，可用英文字母、数字、点、下划线和短横线。","Use 3–60 letters (A–Z), digits, periods, underscores or hyphens.")}</small>
    <Select name="station" label={l("关联工位","Workstation")} choices={stations.filter(s=>s.status==="active").map(s=>({id:s.id,label:ctx.name(s)+" · "+s.station_code}))} required={false}/>
    <Select name="role" label={l("设备用途","Device role")} choices={options(tools)}/>
    <Select name="owner" label={l("归属","Ownership")} choices={options(ownership)}/>
    <Field name="manufacturer" label={l("厂商","Manufacturer")} required={false}/><Field name="model" label={l("型号","Model")} required={false}/>
    <label>{l("受控客户端提供的实例标识（不使用 IMEI 或 MAC）","Instance identifier from managed client (no IMEI or MAC)")}
      <input type="password" autoComplete="off" name="instance" minLength={8} maxLength={200} required/></label>
  </Form>;
  if (op==="decision" && r.request_status==="pending" && r.requested_by!==ctx.actor.id) return <Form idempotent label={title} run={async (f,key)=>{
    const payload:Row = {decision:text(f,"decision"), note:text(f,"reason")};
    if (decision==="approve") {
      const keyFile = f.get("handoff");
      if (!(keyFile instanceof File) || !keyFile.size || keyFile.size>8192) throw new Error(l("请选择受控设备的公钥文件。","Choose the managed device public key."));
      payload.handoff_public_key = await keyFile.text();
    }
    await save("/staff/device-requests/"+r.id+"/decide", payload, key);
  }}>
    <p>{r.device_code} · {r.applicant} · {stamp(r.created_at)}</p>
    <p>{words(ctx).label(tools,r.device_role)} · {words(ctx).label(ownership,r.ownership_type)} · {stations.find(s=>s.id===r.workstation_id)?.station_code || "—"}</p>
    <label>{l("裁定","Decision")}<select name="decision" value={decision} required onChange={e=>decide(e.target.value)}>
      <option value="">{l("请选择","Choose")}</option><option value="approve">{l("批准","Approve")}</option><option value="reject">{l("拒绝","Reject")}</option>
    </select></label>
    {decision==="approve" && <>
      <p className="notice warning">{l("仅授权已核对的设备。用受控客户端的公钥加密交接，不上传私钥。交接失败时立即撤销，不重复签发。","Verify the device first. Only the managed client’s public key can seal this handoff. Never submit a private key. Revoke if handoff fails.")}</p>
      <label>{l("设备公钥（RSA，PEM）","Device public key (RSA PEM)")}<input type="file" name="handoff" accept=".pem,.pub" required/></label>
      <label className="check"><input type="checkbox" required/>{l("已核对设备归属、工位、用途与公钥","Verified ownership, station, purpose and public key")}</label>
    </>}{reason}
  </Form>;
  if (op==="detail") return <>
    <p>{r.device_code} · {r.manufacturer} {r.model}</p>
    <p>{l("授权时间","Approved")} {stamp(r.approved_at)} · {l("最近校准","Last calibration")} {stamp(r.last_calibrated_at)}</p>
    {r.revoked_at && <p>{l("撤销","Revoked")} {stamp(r.revoked_at)} · {r.revocation_reason}</p>}
    <Table headers={[l("记录时间","When"),l("类型 · 结果","Type · result"),l("操作人","Operator"),l("说明","Notes")]}
      rows={(r.recent_logs || []).map((m:Row)=>[stamp(m.created_at),serviceLabel(ctx,m.log_type+":"+m.outcome),m.recorded_by_name,m.notes||"—"])}
      empty={l("暂无维护记录。","No service history.")}/>
    <DeviceHistory ctx={ctx} deviceId={r.id} key={r.id}/>
  </>;
  if (op==="log") return <Form idempotent label={title} run={(f,key)=>{
    const [log_type,outcome] = log.split(":");
    return save("/staff/devices/"+r.id+"/calibration",{
      log_type,outcome,notes:text(f,"reason"),next_due_at:when(f,"due"),
      measured_params:Object.fromEntries(["tare_g","gross_g","net_g","tolerance_g"].filter(k=>text(f,k)).map(k=>[k,Number(text(f,k))])),
    },key);
  }}>
    <p>{r.device_code} · {l("故障登记将使设备不可用，修复后需重新验证在线状态。","A fault removes the device from service. Revalidate connectivity after repair.")}</p>
    <label>{l("维护事项与结果","Service event")}<select name="log" value={log} onChange={e=>setLog(e.target.value)}>
      {options(logKinds).map(c=><option key={c.id} value={c.id}>{c.label}</option>)}
    </select></label>
    {log==="calibration:passed" && <Field name="due" type="datetime-local" label={l("下次校准日期","Next calibration due")}/>}
    {r.device_role==="scale" && log.startsWith("calibration:") && <div className="grid">
      {options([["tare_g","皮重","Tare"],["gross_g","毛重","Gross"],["net_g","净重","Net"],["tolerance_g","允差","Tolerance"]]).map(c=>
        <Field key={c.id} name={c.id} type="number" step="any" min={0} label={c.label+" (g)"}/>)}
    </div>}{reason}
  </Form>;
  return null;
}

const logKinds = [["calibration:passed","校准通过","Calibration passed"],["calibration:failed","校准失败","Calibration failed"],["maintenance:open","开始维护","Maintenance started"],
  ["maintenance:resolved","维护完成","Maintenance completed"],["fault_report:open","登记故障","Report fault"],["fault_resolved:resolved","故障已排除","Fault resolved"]];
const serviceLabel = (ctx:FacilityContext,code:string)=>code==="maintenance:passed"
  ? ctx.l("维护检查通过","Maintenance check passed") : words(ctx).label(logKinds,code);

function Capability({ctx,skills}: {ctx:FacilityContext;skills:Row[]}) {
  const {l} = ctx;
  // A check applies only to the submitted fields and the same loaded facility.
  const [selection,setSelection] = useState<{params:string;detail:Row;skill:string}>();
  const filter=selection?.detail===ctx.detail ? selection.params : "";
  const check = useLoad(filter ? "/staff/workstations/sellability-check?"+filter : null);
  const {options,label} = words(ctx);
  const reason = (code:string) => {
    const [cause, ...parts] = code.split(":");
    const value=parts.join(":");
    if (cause==="MISSING_ONLINE_AUTHORIZED_DEVICE" && value) return l("缺少已授权在线设备：","Missing authorized online devices: ")+value.split(",").map(v=>label(tools,v)).join(" / ");
    if (cause==="NO_CERTIFIED_ACTIVE_INSPECTOR" && value) return l("没有可用持证质检员：","No eligible certified inspector: ")+value;
    if (cause==="WAREHOUSE_FULFILLMENT_DISABLED") return l("本仓履约未启用","Fulfillment is disabled");
    if (cause==="NO_ACTIVE_WORKSTATION") return l("没有可用工位","No active station");
    return l("阻断原因待核实","Blocking reason not verified");
  };
  const result=check.data;
  const complete=result && typeof result.sellable==="boolean" && Array.isArray(result.blocking_reasons)
    && result.blocking_reasons.every((code:unknown)=>typeof code==="string")
    && result.sellable===(result.blocking_reasons.length===0) && Number.isInteger(result.matched_workstations_count)
    && Array.isArray(result.matched_devices) && Array.isArray(result.matched_inspectors)
    && (!result.sellable || (result.matched_workstations_count>0 && (!selection?.skill || result.matched_inspectors.length>0)));
  return <Panel title={l("本仓履约能力核对","Facility readiness")} subtitle={l("按所选设备与资质验证可售前提，不代表商品已上架。","Check equipment and skills, not listing publication.")}>
    <div onChangeCapture={()=>setSelection(undefined)}>
      <Form label={l("核对当前能力","Check readiness")} run={async f=>{
        const params = new URLSearchParams({warehouse_id:ctx.site.id,required_device_roles:f.getAll("tools").join(",")});
        const skill=text(f,"skill");
        if (skill) params.set("required_skill_code",skill);
        setSelection({params:params.toString(),skill,detail:ctx.detail});check.reload();
      }}>
        <div className="actions">{options(tools).map(t=><label className="check" key={t.id}><input name="tools" type="checkbox" value={t.id}/>{t.label}</label>)}</div>
        <Select name="skill" label={l("所需技能","Required skill")} choices={[...new Set<string>(skills.map(r=>r.skill_code))].map(id=>({id,label:id}))} required={false}/>
      </Form>
    </div>
    {filter && (check.refreshing ? <p role="status">{l("正在核对作业能力…","Checking readiness…")}</p> :
      check.error || check.denied || !complete ? <p role="alert">{facilityReadError(l,check.denied)}</p> :
      <div role="status" className={"notice "+(result.sellable?"success":"warning")}>
        {result.sellable ? l("当前选择的条件已满足。","Selected requirements met.") : result.blocking_reasons.map(reason).join(" · ")}
        <p>{l("可用工位","Active stations")} {result.matched_workstations_count} · {l("就绪设备","Ready devices")} {result.matched_devices.length}
          {selection?.skill && <> · {l("匹配人员","Eligible inspectors")} {result.matched_inspectors.length}</>}</p>
      </div>)}
  </Panel>;
}
