"use client";

import Link from "next/link";
import { deviceModes, facilityReadError, facilityWriteError, type FacilityText } from "./admin-facility-feedback";
import { useSearchParams } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { useLocale } from "./locale-context";
import { ErrorBlock, Field, Form, ModalDrawer, Panel, RequestError, Select, Table, Tag, checked, request, text, useLoad, useWorkspaceStamp, type Row } from "./ui";
import { RegionPicker } from "./admin-region-desk";
import { Equipment } from "./admin-equipment";
import type { Locale } from "./admin-staff-desk";

const sitesPath = "/staff/warehouses";
type Query = ReturnType<typeof useLoad>;
type Change = (path:string, body:Row, key?:string, method?:string) => Promise<Row>;
export type FacilityContext = {
  l: Locale; site: Row; sites: Row[]; detail: Row; actor: Row; superAdmin: boolean;
  name: (r:Row)=>string; edit:(title:FacilityText,operation:string,record?:Row)=>void;
  editor?: {title:string; operation:string; record:Row}; save:Change; send: typeof request;
};

function Languages({l}: {l:Locale}) {
  return <div className="grid">
    <Field name="name_zh" label={l("中文名称","Chinese name")}/>
    <Field name="name_en" label={l("英文名称","English name")}/>
  </div>;
}

function writeFailure(error:unknown,l:Locale,reauth:(needed:boolean)=>void) {
  if (!(error instanceof RequestError)) return new Error(facilityWriteError(l));
  if (error.status===401 || error.code==="STAFF_REAUTH_REQUIRED") reauth(true);
  return new Error(facilityWriteError(l,error.code,error.status));
}

function Ready({queries,children,l,valid}: {queries:Query[]; children:ReactNode; l:Locale; valid:boolean}) {
  const denied = queries.some(q=>q.denied);
  if (denied || queries.some(q=>q.error) || (!valid && queries.every(q=>q.data)))
    return <><ErrorBlock error={facilityReadError(l,denied)}/><button className="button" onClick={()=>queries.forEach(q=>q.reload())}>{l("重新读取","Retry")}</button></>;
  if (!queries.every(q=>q.data)) return <p role="status">{l("正在读取本仓运营数据…","Loading facility data…")}</p>;
  const refreshing=queries.some(q=>q.refreshing);
  return <>
    {refreshing && <p role="status">{l("正在重新核对仓库数据…","Refreshing facility data…")}</p>}
    <div inert={refreshing || undefined} style={{display:"contents"}}>{children}</div>
  </>;
}

export function FacilityAdministration({actor,path}: {actor:Row;path:string}) {
  const {locale} = useLocale();
  const l: Locale = (zh,en)=>locale==="zh-CN"?zh:en;
  const name = (r:Row) => l(r.name_zh,r.name_en) || r.name_zh || r.name_en || "—";
  const query = useSearchParams();
  const sites = useLoad(sitesPath);
  const code = query.get("site");
  const [create, setCreate] = useState(false);
  const [reauth,setReauth] = useState(false);
  const [draft,setDraft] = useState("");
  const directoryAvailable = !sites.error && !sites.denied && Array.isArray(sites.data?.warehouses);
  const choices:Row[] = directoryAvailable ? sites.data!.warehouses : [];
  const current = code ? choices.find(w=>w.warehouse_code===code) : choices.find(w=>w.status==="active") ?? choices[0];
  const superAdmin = actor.roles.includes("super_admin");
  const sitePage = path==="/admin/warehouses";
  const title = path==="/admin/devices" ? l("设备准入与维护","Device access and maintenance") :
    path==="/admin/workstations" ? l("工位与作业资质","Workstations and qualifications") : l("自营仓库","Warehouse operations");
  const go = (value:string) => window.history.replaceState(null,"",path+(value ? "?site="+encodeURIComponent(value) : ""));
  const canCreate = directoryAvailable && sites.data?.can_create===true && superAdmin;
  useEffect(()=>{if (!canCreate) setCreate(false);},[canCreate]);
  const add = sitePage && canCreate && <button className="button primary" disabled={sites.refreshing} onClick={()=>{setCreate(true);setDraft("");setReauth(false);}}>{l("新建仓库","Create warehouse")}</button>;
  return <>
    <div className="page-head row"><div><h1>{title}</h1>
      <p>{sitePage ? l("按授权仓库管理收发能力、作业资源和异常。切换仓库后，操作仅针对当前选定仓库。","Manage capability and exceptions for one authorized warehouse at a time.") :
        path==="/admin/devices" ? l("先选有权操作的仓库，再核对工位、申请设备准入或处理校准与故障。","Select an authorized warehouse to review stations, request access or handle calibration and faults.") :
        l("先选有权操作的仓库，再设置作业工位、所需设备和质检资质。","Select an authorized warehouse to manage stations, required equipment and certifications.")}</p></div>
      <div className="actions">
        {sitePage ? superAdmin && <Link className="button" href="/admin/settings/regions">{l("行政区划","Regions")}</Link> :
          <Link className="button" href={"/admin/warehouses"+(current?"?site="+encodeURIComponent(current.warehouse_code):"")}>{l("管理仓库","Manage warehouses")}</Link>}{add}
      </div>
    </div>
    <Ready queries={[sites]} l={l} valid={directoryAvailable}>
      {draft && current?.status==="draft" && current.warehouse_code===draft && <p className="notice success" role="status">{draft} · {l("已创建仓库草稿。请绑定收件地址并创建库区。","Warehouse draft created. Assign a receiving address and add a zone.")}</p>}
      {choices.length ? <>
        <div className="form inline-form">
          <label>{l("当前仓库","Selected warehouse")}
            <select value={current?.warehouse_code || ""} onChange={e=>{setDraft("");go(e.target.value);}}>
              {!current && <option value="">{l("请选择有权操作的仓库","Select an authorized facility")}</option>}
              {choices.map(w=><option key={w.id} value={w.warehouse_code}>{name(w)} · {w.warehouse_code}</option>)}
            </select>
          </label>
          <button className="button" onClick={()=>sites.reload()}>{l("刷新仓库列表","Refresh directory")}</button>
        </div>
        {current ? <>
          <nav className="tabs">{[["/admin/warehouses",l("收发与库存","Operations")],["/admin/workstations",l("工位与资质","Workstations and skills")],["/admin/devices",l("设备授权与维护","Device access and maintenance")]].map(([to,label])=>
            <Link key={to} aria-current={path===to?"page":undefined} href={to+"?site="+encodeURIComponent(current.warehouse_code)}>{label}</Link>)}</nav>
          <Facility key={actor.id+current.id+path} {...{l,name,actor,path,site:current,sites:choices,superAdmin}} reloadSites={sites.reload}/>
        </> : <p className="notice warning">{l("原仓库不可用或不在当前授权范围，请重新选择。","The requested warehouse is unavailable. Choose an authorized facility.")}</p>}
      </> : <p className="notice">{!sitePage && canCreate ?
        l("还没有可选仓库。请先到“管理仓库”设置自营仓，再回来选择工位。","No sites yet. Set up a site under Manage warehouses, then return to select a station.") :
        canCreate ?
        l("暂无自营仓。先建草稿，绑定可投递收件地址并创建库区，核对后再启用。","Create a draft, assign a deliverable receiving address and add a zone before activation.") :
        l("当前没有可用仓库。请联系管理员核对员工档案和角色的仓库范围。","No assigned sites. Have an administrator review your profile and role scope.")}</p>}
    </Ready>
    {create && sitePage && canCreate && <ModalDrawer open title={l("创建自营仓草稿","Create a warehouse draft")} onClose={()=>setCreate(false)}>
      <p className="notice">{l("新仓默认不接单、不收在途、不履约、不发运。建仓后再设置地址与工作能力。","A draft accepts no orders, inbound transfers, fulfillment or dispatch.")}</p>
      <Form idempotent label={l("创建草稿","Create draft")} run={async(f,key)=>{
        try {
          const created = await request(sitesPath,"POST",{warehouse_code:text(f,"code").toUpperCase(),name_zh:text(f,"name_zh"),name_en:text(f,"name_en")},key);
          if (!created?.id || created.status!=="draft" || created.warehouse_code!==text(f,"code").toUpperCase()) {
            sites.reload();
            throw new Error();
          }
          setCreate(false); setDraft(created.warehouse_code); sites.reload(); go(created.warehouse_code);
        } catch(err) {
          if (err instanceof RequestError && err.code==="WAREHOUSE_SCOPE_DENIED") sites.reload();
          throw writeFailure(err,l,setReauth);
        }
      }}>
        <label>{l("仓库编码（3–24 位英文、数字、短横线）","Warehouse code (3–24 letters, digits or hyphens)")}<input name="code" pattern="[A-Za-z0-9\-]{3,24}" required/></label>
        <Languages l={l}/>
        <small>{l("中英文名称各填 2–120 个字符。","Use 2–120 characters for each name.")}</small>
        {reauth && <Link href="/staff/login?next=%2Fadmin%2Fwarehouses">{l("重新验证","Reauthenticate")}</Link>}
      </Form>
    </ModalDrawer>}
  </>;
}

function Facility({l,actor,site,sites,superAdmin,name,path,reloadSites}: Omit<FacilityContext,"edit"|"editor"|"save"|"detail"|"send"> & {path:string; reloadSites:()=>void}) {
  const base = sitesPath+"/"+site.id;
  const siteFilter = "?warehouse_id="+site.id;
  const storage = path==="/admin/warehouses", device = path==="/admin/devices";
  const detail = useLoad(base);
  const impact = useLoad(storage ? base+"/archive-impact" : null);
  const stock = useLoad(storage ? base+"/consumables" : null);
  const stations = useLoad(storage ? null : "/staff/workstations"+siteFilter);
  const devices = useLoad(storage ? null : "/staff/devices"+siteFilter);
  const policy = useLoad(device ? "/staff/device-access-policies"+siteFilter : null);
  const requests = useLoad(device ? "/staff/device-requests"+siteFilter : null);
  const skills = useLoad(!storage && !device ? "/staff/inspector-skills" : null);
  const queries = storage ? [detail,impact,stock] : [detail,stations,devices,...(device ? [policy,requests]:[skills])];
  const inSite = (rows?:Row[]) => Array.isArray(rows) && rows.every(r=>r?.warehouse_id===site.id);
  const sameWarehouse = detail.data?.warehouse?.id===site.id && Array.isArray(detail.data?.zones);
  const settings = policy.data?.policy;
  const validPolicy = ["*",site.id].includes(settings?.warehouse_id) && deviceModes.some(([mode])=>mode===settings?.mode)
    && Number.isInteger(settings?.max_lease_minutes) && typeof settings?.allow_owner_self_confirm==="boolean";
  const valid = sameWarehouse && (storage
    ? impact.data?.warehouse_id===site.id && stock.data?.warehouse_id===site.id
      && [detail.data?.bins,detail.data?.reservations,detail.data?.containers,detail.data?.transfers,
        stock.data?.consumables,stock.data?.movements].every(Array.isArray)
    : inSite(stations.data?.workstations) && inSite(devices.data?.devices) && (device
      ? inSite(requests.data?.requests) && validPolicy
      : Array.isArray(skills.data?.skills) && Array.isArray(skills.data?.candidates)));
  const [editing,setEditor] = useState<{title:FacilityText;operation:string;record:Row}>();
  const editor = editing && {...editing,title:l(...editing.title)};
  const [notice, notify] = useState<{title?:FacilityText;message:FacilityText}>();
  const [handoffWarning,setHandoffWarning] = useState(false);
  const [reauth,setReauth] = useState(false);
  const readFailed = queries.some(q=>q.denied || !!q.error) || (!valid && queries.every(q=>q.data));
  useEffect(()=>{if (readFailed) {setEditor(undefined);notify(undefined);}},[readFailed]);
  const refresh = () => { queries.forEach(q=>q.reload()); reloadSites(); };
  const edit: FacilityContext["edit"] = (title, operation, record={}) => { notify(undefined); setEditor({title,operation,record}); setReauth(false); };
  const send:typeof request = async (...args)=>{
    try {
      return await request(...args);
    } catch(err) {
      if(err instanceof RequestError && ["WAREHOUSE_SCOPE_DENIED","TRANSFER_ITEM_REVIEW_REQUIRED","TRANSFER_CONTAINER_CHANGED","TRANSFER_DISCREPANCY_OPEN"].includes(err.code ?? "")) refresh();
      if (args[1]===undefined || args[1]==="GET") throw new Error(facilityReadError(l,err instanceof RequestError && [401,403,404].includes(err.status ?? 0)));
      throw writeFailure(err,l,setReauth);
    }
  };
  const save: Change = async (url,body,key,method="POST")=>{
    const result = await send(url,method,body,key);
    if (!result || typeof result!=="object" || !Object.keys(result).length) {
      refresh();
      throw new Error(facilityWriteError(l));
    }
    if (body.handoff_public_key && result?.request_status==="approved") {
      setHandoffWarning(true);
      if (result.sealed_handoff) {
        const url = URL.createObjectURL(new Blob([Uint8Array.from(atob(result.sealed_handoff),c=>c.charCodeAt(0))],{type:"application/octet-stream"}));
        const link = document.createElement("a");
        link.href = url; link.download = result.device_code + ".oaep-sha256"; link.click();
        setTimeout(()=>URL.revokeObjectURL(url), 5000);
      }
    }
    const message:FacilityText = Array.isArray(result.added) && Array.isArray(result.skipped) ?
      [`新增库位 ${result.added.length}，已跳过重复编码 ${result.skipped.length}`,`New bins: ${result.added.length}, duplicate codes skipped: ${result.skipped.length}`] :
      result?.status==="discrepancy" ? ["收货差异已登记，需核对调拨单。","Receipt discrepancy recorded. Review the transfer."] :
      result?.transfer_no ? [result.transfer_no,result.transfer_no] :
      result?.request?.request_status==="pending" ? ["已提交申请，待审批。尚未授权。","Request submitted. Access is pending, not granted."] :
      result?.device?.approval_status==="preregistered" ? ["已预登记。仍需申请准入。","Preregistered. Access must still be requested."] :
      result?.request_status==="approved" ? ["已批准。请单独核实设备连接。","Approved. Check device connectivity separately."] :
      result?.request_status==="rejected" ? ["已拒绝设备申请。","Device request rejected."] :
      ["已保存。","Saved."];
    notify({title:editing?.title,message});
    setEditor(undefined); refresh();
    return result;
  };
  const ctx:FacilityContext = {l, actor, site, sites, name, superAdmin, detail:detail.data ?? {}, edit, editor, save, send};
  const common = <div className="actions">
    {notice && <span role="status" className="notice success">{[site.warehouse_code,notice.title && l(...notice.title),l(...notice.message)].filter(Boolean).join(" · ")}</span>}
    <button className="button sm" onClick={refresh}>{l("刷新本仓数据","Refresh facility")}</button>
  </div>;
  const content = (editing=false) => storage ?
    <Warehouse ctx={ctx} impact={impact.data!} consumables={stock.data!.consumables} movements={stock.data!.movements}/> :
    <Equipment editing={editing} ctx={ctx} stations={stations.data!.workstations} devices={devices.data!.devices} isDevicePage={device}
      policy={policy.data?.policy} requests={requests.data?.requests || []} skills={skills.data?.skills || []} candidates={skills.data?.candidates || []}/>;
  return <Ready queries={queries} l={l} valid={valid}>
    {common}
    {handoffWarning && <p role="alert" className="notice warning">{l("若未收到或无法导入加密交接文件，请立即撤销授权。重试不会再次签发。","Revoke access if the encrypted handoff was lost or could not be imported. Retries never reissue it.")}</p>}
    {valid && queries.every(q=>q.data && !q.error && !q.denied) && <>
      {content()}
      {editor && <ModalDrawer key={editor.operation} open onClose={()=>setEditor(undefined)} title={editor.title} subtitle={name(site)+" · "+site.warehouse_code}>
        {reauth && <Link className="button" href={"/staff/login?next="+encodeURIComponent(path+"?site="+site.warehouse_code)}>{l("重新验证员工身份","Reauthenticate")}</Link>}
        {storage ? <WarehouseForm ctx={ctx} impact={impact.data!}/> : content(true)}
      </ModalDrawer>}
    </>}
  </Ready>;
}

type Choices = [string,string,string][];
const zones:Choices = [
  ["receiving","收货","Receiving"],["unidentified","待认领","Unidentified"],["pending_qc","待质检","Awaiting QC"],
  ["in_progress","质检中","Inspection"],["pending_qa","待复核","Awaiting QA"],["normal_storage","常规存储","Storage"],
  ["golden_sample","确认样","Golden sample"],["quarantine","隔离","Quarantine"],["pending_pack","待打包","Packing"],["pending_handover","待交接","Handover"],
];
const containerTypes:Choices = [["tote","周转箱","Tote"],["carton","纸箱","Carton"],["pallet","托盘","Pallet"],["garment_rack","衣架","Garment rack"],["vault_box","保管箱","Secure box"]];
const stockKinds:Choices = [["carton","纸箱","Carton"],["polybag","袋","Polybag"],["label_roll","标签卷","Label roll"],["security_seal","封条","Seal"],["cushioning","缓冲材料","Cushioning"],["desiccant","干燥剂","Desiccant"],["other","其他","Other"]];
const adjustments:Choices = [["restock","补货","Restock"],["pack_consume","打包领用","Pack consumption"],["stocktake_adjust","盘点调整","Stocktake"],["damage_writeoff","报损","Damage"],["transfer_out","转出","Transfer out"],["transfer_in","转入","Transfer in"]];
const reserveKinds:Choices = [["inbound_advice","到货预报","Inbound advice"],["qc_task","质检任务","Inspection"],["golden_sample","确认样","Golden sample"],["dispatch_pack","打包作业","Packing"],["transfer","仓库调拨","Transfer"]];
const lifecycle:Choices = [
  ["draft","草稿","Draft"],["active","已启用","Active"],["paused","已暂停","Paused"],["archived","已归档","Archived"],
  ["disabled","已停用","Disabled"],["frozen","冻结","Frozen"],["in_transit","在途","In transit"],["received","已接收","Received"],
  ["discrepancy","收货差异","Receipt discrepancy"],["cancelled","已取消","Cancelled"],["dispatched","已调出","Dispatched"],["retired","已退役","Retired"],
];
const controls:Choices = [
  ["accept_new_orders","新单","New orders"],["accept_inbound_transit","在途收货","Inbound transit"],["allow_fulfillment","履约","Fulfillment"],["allow_dispatch","发运","Dispatch"],
];
export const choices = (list:Choices,l:Locale) => list.map(([id,zh,en])=>({id,label:l(zh,en)}));
export const describe = (list:Choices,l:Locale,code:string) => choices(list,l).find(c=>c.id===code)?.label || code || "—";

function Warehouse({ctx,impact,consumables,movements}: {ctx:FacilityContext;impact:Row;consumables:Row[];movements:Row[]}) {
  const {l,detail,name,superAdmin,edit,sites} = ctx;
  const {warehouse:w, zones:areas, bins, reservations, containers, transfers} = detail;
  const [page,setPage] = useState("summary");
  const [search,filter] = useState("");
  const stamp = useWorkspaceStamp();
  const archived = w.status==="archived";
  const selectable = sites.filter(s=>s.id!==w.id && (s.status==="active" || (s.status==="paused" && s.accept_inbound_transit)));
  const list:Row[] = bins.filter((b:Row)=>b.code.toLowerCase().includes(search.trim().toLowerCase()));
  const visible = (group:Choices,code:string)=>describe(group,l,code);
  const tag = (status:string)=><Tag key="status">{visible(lifecycle,status)}</Tag>;
  const action = (operation:string,title:FacilityText,record?:Row) => !archived && <button key={operation} className="button sm" type="button" onClick={()=>edit(title,operation,record)}>{l(...title)}</button>;
  const low = consumables.filter(s=>s.status==="active" && s.on_hand_qty<=s.reorder_threshold_qty);
  const inbound = transfers.filter((t:Row)=>t.inbound && ["dispatched","in_transit"].includes(t.status));
  const discrepancies = transfers.filter((t:Row)=>t.status==="discrepancy");
  const received = (t:Row) => !t.received_at ? "—" : t.received_item_count ??
    (!t.inbound && !t.partner_code ? l("受限","Restricted") : l("记录缺失","Not recorded"));
  const count = (n:number)=>n>0 ? " ("+n+")" : "";
  const addresses = (prefix:string) => {
    const address = [...(w[prefix+"_region_path_names_zh"] || []),w[prefix+"_detail_address"]].filter(Boolean).join(" ");
    if (address) return <span translate="no">{address}</span>;
    return w[prefix+"_address_snapshot_id"] ? l("快照地址待核实","Snapshot address unavailable") : l("尚未绑定","Unassigned");
  };
  const area = (b:Row)=>areas.find((a:Row)=>a.id===b.warehouse_zone_id);
  return <>
    <Panel title={name(w)} badge={tag(w.status)} subtitle={w.warehouse_code+" · "+w.timezone}>
      <div className="metric-strip">{[
        [l("容量","Capacity"),w.total_capacity_units,l("件","units")],
        [l("在库 / 预留","Held / reserved"),impact.occupied_items+" / "+ctx.site.reserved_units,l("含所有库区","Across zones")],
        [l("待收调拨","Incoming transfers"),inbound.length,l("待核实差异","Unresolved discrepancies")+" "+discrepancies.length],
        [l("耗材补货","Reorder"),low.length,l("已达或低于阈值","At or below threshold")],
      ].map(([label,n,detail])=><div className="metric" key={label}><span>{label}</span><strong>{n}</strong><small>{detail}</small></div>)}</div>
      <div className="actions">{controls.map(([id,zh,en])=><Tag key={id} tone={w[id]?"green":"gray"}>{l(zh,en)} · {w[id]?l("开放","On"):l("关闭","Off")}</Tag>)}</div>
      {w.status==="draft" && <p className="notice">
        {!w.receiving_address_snapshot_id && l("先绑定收件地址。","Assign a receiving address. ")}
        {!areas.some((a:Row)=>a.status==="active") && l("至少创建一个有效库区。","Create at least one active zone. ")}
        {l("由管理员检查收发能力并启用。","An administrator then reviews controls and activates the site.")}
      </p>}
      <div className="actions">{[
        ["summary",l("仓库与地址","Overview")],["bins",l("库区与库位","Zones and bins")],["containers",l("容器与调拨","Transfers")+count(inbound.length+discrepancies.length)],
        ["stock",l("耗材与流水","Supplies")+count(low.length)],
      ].map(([id,label])=><button key={id} aria-pressed={page===id} className={"button sm"+(page===id?" primary":"")} onClick={()=>setPage(id)}>{label}</button>)}</div>
    </Panel>
    {page==="summary" && <>
      <Panel title={l("收发能力与地址快照","Operating controls and address snapshots")} badge={superAdmin && action("controls",["调整运营状态","Change controls"])}>
        <Table headers={[l("用途","Purpose"),l("地址","Address"),l("截止时间","Cutoff"),l("管理","Action")]} rows={[
          [l("收件","Receiving"),addresses("receiving"),w.cutoff_receiving_time?.slice(0,5),superAdmin && action("receiving",["绑定收件地址","Assign receiving address"])],
          [l("发件","Dispatch"),addresses("dispatch"),w.cutoff_dispatch_time?.slice(0,5),superAdmin && action("dispatch",["绑定发件地址","Assign dispatch address"])],
        ]}/>
        <p>{l("每周工作日（周一为 1）","Working days (Monday = 1)")} · {w.working_days.join(" / ")}</p>
        <p>{l("服务品类","Categories")} · {w.supported_categories.join(" · ")}</p>
      </Panel>
      {!archived && <Panel title={l("停用影响","Archive impact")} subtitle={l("归档前必须解除以下依赖，归档时系统会再次核验。","Clear all dependencies before archiving. They are checked again on submission.")}>
        <div className="actions">
          <Tag>{l("在库实物","Items")} {impact.occupied_items}</Tag>
          <Tag>{l("有效预留","Reservations")} {impact.active_reservations}</Tag>
          <Tag>{l("使用中容器","Containers")} {impact.active_containers}</Tag>
          <Tag>{l("未结调拨","Open transfers")} {impact.open_transfers}</Tag>
          {superAdmin && impact.can_archive && action("archive",["归档仓库","Archive warehouse"])}
        </div>
      </Panel>}
    </>}
    {page==="bins" && <>
      <Panel title={l("库区与作业分区","Zones")} badge={action("zone",["新增库区","Add zone"])}>
        <Table headers={[l("库区","Zone"),l("类型","Use"),l("状态","State"),l("库位","Bins")]} rows={areas.map((a:Row)=>[
          name(a)+" · "+a.zone_code, visible(zones,a.zone_type),tag(a.status),a.status==="active" && action("batch",["批量建位","Create bins"],a),
        ])} empty={l("先按业务建立库区。","Create a zone to organize bins.")}/>
      </Panel>
      <Panel title={l("库位容量与冻结","Capacity and holds")} subtitle={l("按库位编码筛选，显示首 500 个库位。","Filter the first 500 bins by code.")}>
        <input type="search" aria-label={l("库位编码","Bin code")} placeholder={l("筛选库位编码","Filter bin code")} value={search} onChange={e=>filter(e.target.value)}/>
        <Table headers={[l("库位 · 库区","Bin · zone"),l("已用 / 预留 / 容量","Held / reserved / capacity"),l("状态","State"),l("操作","Action")]}
          rows={list.map(b=>[b.code+" · "+(area(b)?.zone_code || "—"),[b.occupied_units,b.reserved_units,b.capacity ?? "∞"].join(" / "),
            tag(!b.active?"disabled":b.frozen?"frozen":"active"),<div key="bin" className="actions">{action("bin",["调整","Manage"],b)}
              {["active","paused"].includes(w.status) && b.active && !b.frozen && (b.capacity==null || b.occupied_units+b.reserved_units<b.capacity) && action("reserve",["预留","Reserve"],b)}</div>])}
          empty={l("未找到匹配库位。","No matching bins.")}/>
      </Panel>
      <Panel title={l("有效预留","Active reservations")}>
        <Table headers={[l("库位","Bin"),l("业务单据","Business reference"),l("数量","Units"),l("到期","Expires"),l("操作","Action")]}
          rows={reservations.map((r:Row)=>[r.code,visible(reserveKinds,r.reference_type)+" · "+r.reference_id,r.quantity,stamp(r.expires_at),action("release",["解除预留","Release"],r)])}
          empty={l("暂无有效预留。","No active reservations.")}/>
      </Panel>
    </>}
    {page==="containers" && <>
      <Panel title={l("调拨与收货差异","Transfers and discrepancies")} badge={selectable.length>0 && ["active","paused"].includes(w.status) && action("transfer",["发起调拨","Dispatch transfer"])}>
        {!selectable.length && <p className="muted">{l("授权范围内没有其他可接收调拨的仓库。","No other authorized destination accepts transfers.")}</p>}
        {(containers.some((c:Row)=>c.item_review_required) || transfers.some((t:Row)=>t.transfer_review_required)) &&
          <p className="notice warning">{l("调拨单只记录数量。容器已有实物或在途归属不明时，须由发出仓核对物件、原库位及保管记录，不可凭数量直接跨仓迁移。","Transfer orders record counts only. If a container has attached items or an uncertain origin, the source site must verify the items, bins and custody records before a move.")}</p>}
        {discrepancies.length>0 && <p className="notice warning">{l("请按原调拨单核对实物、实收件数与交接人。差异未结的容器不可再次调出；登记差异不代表已调整库存。","Check physical units, counts and handlers against the original transfer. A disputed container cannot be redispatched. Recording a discrepancy does not adjust inventory.")}</p>}
        <Table headers={[l("单号 · 容器","Reference · container"),l("方向 · 对方仓","Direction · partner"),l("应收 / 实收","Expected / actual"),l("状态","State"),l("发出 / 签收","Dispatch / receipt"),l("操作","Action")]}
          rows={transfers.map((t:Row)=>[
            <div key="ref" className="cell-stack"><strong>{t.transfer_no}</strong><small>{t.container_code||"—"}</small></div>,
            (t.inbound?l("调入","Inbound"):l("调出","Outbound"))+" · "+(t.partner_code||l("受限","Restricted")),
            <div key="amount" className="cell-stack"><strong>{t.item_count} / {received(t)}</strong>{t.status==="discrepancy" && t.received_item_count!=null &&
              <small>{l("差异","Difference")} {t.received_item_count-t.item_count}</small>}</div>,tag(t.status),
            <div key="actors" className="cell-stack"><span>{t.dispatcher_name||"—"} · {stamp(t.dispatched_at)}</span>
              {t.received_at && <span>{t.recipient_name||"—"} · {stamp(t.received_at)}</span>}</div>,
            t.transfer_review_required ? l("待发出仓核实","Awaiting source check") :
            t.inbound && ["in_transit","dispatched"].includes(t.status) && action("receive",["核对收货","Receive"],t)])}
          empty={l("暂无调拨。","No transfers.")}/>
      </Panel>
      <Panel title={l("容器与嵌套关系","Containers and nesting")} badge={action("container",["新建容器","Create container"])}>
        <Table headers={[l("容器","Container"),l("类型 · 容量","Type · capacity"),l("库位 / 上级","Bin / parent"),l("状态","State"),l("操作","Action")]} rows={containers.map((c:Row)=>[
          c.container_code,visible(containerTypes,c.container_type)+" · "+c.capacity_units,
          (bins.find((b:Row)=>b.id===c.location_id)?.code || "—")+" / "+(containers.find((p:Row)=>p.id===c.parent_container_id)?.container_code || "—"),
          c.pending_discrepancy?<Tag key="hold">{l("有差异，禁止调出","Disputed · no dispatch")}</Tag>:
            c.item_review_required?<Tag key="contents">{l("实物待核，禁止调出","Verify contents · no dispatch")}</Tag>:tag(c.status),
          c.status==="active" && action("move",["移动或嵌套","Move or nest"],c),
        ])} empty={l("当前仓库没有容器。","No containers.")}/>
      </Panel>
    </>}
    {page==="stock" && <>
      <Panel title={l("耗材与补货","Supplies and reorder")} badge={action("sku",["新增耗材","Add supply"])}>
        <Table headers={[l("耗材","Supply"),l("类别","Category"),l("单价（分）","Unit cost (cents)"),l("现存 / 预警线","Stock / threshold"),l("操作","Action")]}
          rows={consumables.map(c=>[name(c)+" · "+c.sku_code,visible(stockKinds,c.category),c.unit_cost_cents,
            <Tag key="stock" tone={low.includes(c)?"yellow":"green"}>{c.on_hand_qty+" / "+c.reorder_threshold_qty+" "+c.unit_name}</Tag>,c.status==="active" && action("adjust",["出入库","Stock movement"],c)])}
          empty={l("暂无耗材。","No supplies.")}/>
      </Panel>
      <Panel title={l("最近 100 笔库存流水","Latest 100 stock movements")}>
        <Table headers={[l("时间","When"),l("耗材","Supply"),l("原因 · 单据","Reason · reference"),l("变动 / 余额","Change / balance"),l("经办人","Operator")]}
          rows={movements.map(m=>[stamp(m.created_at),m.sku_code,visible(adjustments,m.reason_code)+" · "+(m.reference_id||"—"),m.delta_qty+" / "+m.balance_after,m.actor_name])}
          empty={l("暂无库存流水。","No movements.")}/>
      </Panel>
    </>}
  </>;
}

function WarehouseForm({ctx,impact}: {ctx:FacilityContext;impact:Row}) {
  const {l,detail,site,sites,name,save,send,superAdmin} = ctx;
  const {operation:op,record:r,title} = ctx.editor!;
  const {warehouse:w,bins,containers} = detail;
  const base = sitesPath + "/" + site.id;
  const [state,setState] = useState<string>(w.status);
  const [kind,setKind] = useState("restock");
  const locations = bins.filter((b:Row)=>b.active && !b.frozen).map((b:Row)=>({id:b.id,label:b.code}));
  const parents = containers.filter((c:Row)=>c.status==="active" && c.id!==r.id && (op!=="transfer" || (!c.pending_discrepancy && !c.item_review_required))).map((c:Row)=>({id:c.id,label:c.container_code}));
  const targets = sites.filter(s=>s.id!==w.id && (s.status==="active" || (s.status==="paused" && s.accept_inbound_transit)));
  const note = <label>{l("备注","Note")}<textarea name="note" maxLength={300}/></label>;
  const reason = <label>{l("操作原因","Reason")}<textarea name="reason" minLength={4} maxLength={400} required/></label>;
  const simple = (url:string,body:(f:FormData)=>Row,children:ReactNode,method="POST") =>
    <Form idempotent label={title} run={(f,key)=>save(url,body(f),key,method)}>{children}</Form>;
  const numbers = (f:FormData, keys:string[])=>Object.fromEntries(keys.map(k=>[k,Number(text(f,k))]));
  const names = (f:FormData)=>({name_zh:text(f,"name_zh"),name_en:text(f,"name_en")});
  if (op==="zone") return simple(base+"/zones",f=>({...names(f),zone_code:text(f,"code").toUpperCase(),zone_type:text(f,"type"),is_ground_staging:checked(f,"staging")}),<>
    <Field name="code" label={l("库区编码","Zone code")}/><Languages l={l}/>
    <Select name="type" label={l("业务用途","Operational purpose")} choices={choices(zones,l)}/>
    <label className="check"><input type="checkbox" name="staging"/>{l("地面暂存区","Ground staging")}</label>
  </>);
  if (op==="batch") return simple(base+"/bins/batch",f=>({warehouse_zone_id:r.id,rack_code:text(f,"rack").toUpperCase(),
    ...numbers(f,["start_slot","end_slot","capacity","shelf_level"]),max_weight_g:text(f,"weight")?Number(text(f,"weight")):undefined}),<>
    <p className="notice">{name(r)} · {r.zone_code} · {l("一次最多创建 200 个库位，已存在的编码会跳过。","Up to 200 bins. Existing codes are skipped.")}</p>
    <div className="grid"><Field name="rack" label={l("货架编码","Rack code")}/><Field name="shelf_level" label={l("层","Level")} type="number" min={0} max={99} value={1}/></div>
    <div className="grid"><Field name="start_slot" label={l("起始格","First slot")} type="number" min={1} max={999} value={1}/>
      <Field name="end_slot" label={l("截止格","Last slot")} type="number" min={1} max={999}/></div>
    <Field name="capacity" label={l("每格容量（件）","Units per bin")} type="number" min={1} max={999}/>
    <Field name="weight" label={l("最大承重（克，可选）","Weight limit (grams, optional)")} type="number" min={100} max={10000000} required={false}/>
  </>);
  if (op==="bin") return simple("/staff/warehouse-bins/"+r.id,f=>({capacity:Number(text(f,"capacity")),active:checked(f,"active"),frozen:checked(f,"frozen")}),<>
    <p>{r.code} · {l("在库及预留合计","Held and reserved")}: {r.occupied_units+r.reserved_units}</p>
    <Field name="capacity" label={l("容量","Capacity")} type="number" min={Math.max(1,r.occupied_units+r.reserved_units)} max={999} value={r.capacity}/>
    <label className="check"><input name="active" type="checkbox" defaultChecked={r.active}/>{l("启用库位","Enabled")}</label>
    <label className="check"><input name="frozen" type="checkbox" defaultChecked={r.frozen}/>{l("冻结，阻止新入库","Freeze to prevent new placements")}</label>
  </>,"PATCH");
  if (op==="reserve") return simple("/staff/warehouse-reservations",f=>({location_id:r.id,reference_type:text(f,"type"),reference_id:text(f,"ref"),quantity:Number(text(f,"quantity")),
    expires_hours:text(f,"hours")?Number(text(f,"hours")):undefined}),<>
    <p>{r.code}</p><Select name="type" label={l("预留用途","Purpose")} choices={choices(reserveKinds,l)}/>
    <Field name="ref" label={l("关联业务单号","Business reference")}/>
    <Field name="quantity" label={l("预留件数","Units")} type="number" min={1} max={r.capacity!=null?r.capacity-r.reserved_units-r.occupied_units:999}/>
    <Field name="hours" label={l("有效小时数（可选）","Duration in hours (optional)")} type="number" min={1} max={720} required={false}/>
  </>);
  if (op==="release") return simple("/staff/warehouse-reservations/"+r.id+"/release",()=>({}),
    <p className="notice warning">{r.reference_id} · {r.code} · {l("解除后将释放容量","Capacity to be released")}: {r.quantity}</p>);
  if (op==="move" || op==="container") {
    const move = op==="move";
    return simple(move?"/staff/warehouse-containers/"+r.id+"/move":base+"/containers",f=>({
      ...(!move && {container_code:text(f,"code").toUpperCase(),container_type:text(f,"type"),capacity_units:Number(text(f,"capacity"))}),
      location_id:text(f,"location") || (move?null:undefined),parent_container_id:text(f,"parent") || (move?null:undefined),
    }),<>
      {move?<p>{r.container_code} · {l("清空上级容器可解除嵌套。","Clear the parent to unnest this container.")}</p>:<>
        <Field name="code" label={l("容器编码","Container code")}/><Select name="type" label={l("容器类型","Type")} choices={choices(containerTypes,l)}/>
        <Field name="capacity" label={l("容量（件）","Capacity (units)")} type="number" min={1} max={999}/>
      </>}
      <Select name="location" label={l("库位","Bin")} choices={locations} value={r.location_id ?? ""} required={false}/>
      <Select name="parent" label={l("上级容器","Parent container")} choices={parents} value={r.parent_container_id ?? ""} required={false}/>
    </>);
  }
  if (op==="transfer") return simple("/staff/warehouse-transfers",f=>({from_warehouse_id:site.id,to_warehouse_id:text(f,"destination"),
    container_id:text(f,"container")||undefined,item_count:Number(text(f,"count")),note:text(f,"note")}),<>
    <p className="notice warning">{l("确认即发出调拨，容器进入在途状态。对方仓须按实物核对收货。","Dispatch sends the container into transit. The destination must verify the physical receipt.")}</p>
    <Select name="destination" label={l("目的仓","Destination")} choices={targets.map(s=>({id:s.id,label:name(s)+" · "+s.warehouse_code}))}/>
    <Select name="container" label={l("调出容器","Container")} choices={parents} required={false}/>
    <small>{l("只列出未挂接实物且无待查差异的可用容器。不选容器不会迁移任何已登记实物。","Only containers without linked items or disputes are eligible. Leaving this blank never moves registered items.")}</small>
    <Field name="count" label={l("调出件数","Units sent")} type="number" min={1} max={10000}/>{note}
  </>);
  if (op==="receive") return simple("/staff/warehouse-transfers/"+r.id+"/receive",f=>({
    received_item_count:Number(text(f,"count")),destination_location_id:text(f,"location")||undefined,note:text(f,"note")}),<>
    <p className="notice">{r.transfer_no} · {l("调出件数","Expected")}: {r.item_count}. {l("实收不符将登记差异，相关容器将禁止再次调出。","A mismatch records a discrepancy and prevents redispatching the container.")}</p>
    <Field name="count" label={l("实际收到件数","Actual count")} type="number" min={0} max={10000}/>
    <Select name="location" label={l("收货库位","Receiving bin")} choices={locations} required={false}/>{note}
  </>);
  if (op==="sku") return simple(base+"/consumables",f=>({...names(f),sku_code:text(f,"code").toUpperCase(),category:text(f,"category"),
    unit_name:text(f,"unit"),...numbers(f,["unit_cost_cents","reorder_threshold_qty"])}),<>
    <Field name="code" label={l("耗材编码","Supply code")}/><Languages l={l}/>
    <Select name="category" label={l("分类","Category")} choices={choices(stockKinds,l)}/>
    <Field name="unit" label={l("计量单位","Unit")}/><Field name="unit_cost_cents" label={l("单价（分）","Unit cost (cents)")} type="number" min={0}/>
    <Field name="reorder_threshold_qty" label={l("补货预警线","Reorder threshold")} type="number" min={0}/>
  </>);
  if (op==="adjust") return simple("/staff/warehouse-consumables/"+r.id+"/adjust",f=>({
    delta_qty:Number(text(f,"qty"))*(["pack_consume","damage_writeoff","transfer_out"].includes(kind) || (kind==="stocktake_adjust" && text(f,"direction")==="minus")?-1:1),
    reason_code:kind,reference_id:text(f,"ref"),note:text(f,"note"),
  }),<>
    <p>{name(r)} · {r.sku_code} · {l("现存","On hand")} {r.on_hand_qty} {r.unit_name}</p>
    <label>{l("原因","Reason")}<select name="kind" value={kind} onChange={e=>setKind(e.target.value)}>{choices(adjustments,l).map(c=><option key={c.id} value={c.id}>{c.label}</option>)}</select></label>
    {kind==="stocktake_adjust" && <Select name="direction" label={l("调整方向","Adjustment")} choices={[{id:"plus",label:l("盘盈","Surplus")},{id:"minus",label:l("盘亏","Shortage")}]}/>}
    <Field name="qty" label={l("变动数量","Quantity")} type="number" min={1}/><Field name="ref" label={l("业务单号","Reference")}/>{note}
  </>);
  if (!superAdmin) return null;
  if (op==="archive" && impact.can_archive) return simple(base+"/archive",f=>({reason:text(f,"reason")}),<>
    <p className="notice warning">{l("归档后停止所有新业务，历史记录保留。","Archiving stops new operations and preserves history.")}</p>{reason}
    <label className="check"><input type="checkbox" required/>{l("我已核对该仓库的停用影响","I reviewed this warehouse's dependencies")}</label>
  </>);
  if (op==="controls") return simple(base+"/controls",f=>({
    status:state,reason:text(f,"reason"),cutoff_receiving_time:text(f,"receiving"),cutoff_dispatch_time:text(f,"dispatch"),
    working_days:f.getAll("day").map(Number),
    ...Object.fromEntries(controls.map(([id])=>[id,checked(f,id) && (state==="active" || id==="accept_inbound_transit")])),
  }),<>
    <label>{l("运营状态","Operating state")}<select name="status" value={state} onChange={e=>setState(e.target.value)}>
      {choices(lifecycle.slice(0,3),l).map(c=><option key={c.id} value={c.id}>{c.label}</option>)}
    </select></label>
    {state!=="active" && <p className="notice">{l("草稿和暂停状态只可保留在途收货。","Only in-transit receipts can remain open while inactive.")}</p>}
    {controls.map(([id,zh,en])=><label className="check" key={id}><input name={id} type="checkbox" defaultChecked={w[id]}
      disabled={state!=="active" && id!=="accept_inbound_transit"}/>{l(zh,en)}</label>)}
    <div className="grid"><Field type="time" label={l("收件截止","Receiving cutoff")} name="receiving" value={w.cutoff_receiving_time.slice(0,5)}/>
      <Field type="time" label={l("发件截止","Dispatch cutoff")} name="dispatch" value={w.cutoff_dispatch_time.slice(0,5)}/></div>
    <span>{l("工作日（至少一天）","Working days (at least one)")}</span>
    <div className="actions">{["Mon","Tue","Wed","Thu","Fri","Sat","Sun"].map((day,i)=><label key={day} className="check">
      <input type="checkbox" name="day" value={i+1} defaultChecked={w.working_days.includes(i+1)}/>{l("周"+"一二三四五六日"[i],day)}</label>)}</div>{reason}
  </>,"PATCH");
  if (op==="receiving" || op==="dispatch") return <Form idempotent label={title} run={async(f,key)=>{
    const version = text(f,"region_version_id");
    const current = await send("/regions/overview");
    if (!version || current.active_version?.id!==version) throw new Error(l("区划版本已变化。请重新搜索选择。","The active dataset changed. Search again."));
    // Distinct idempotency scopes: an interrupted bind reuses its original immutable snapshot on retry.
    const snap = await send("/addresses/snapshots","POST",{
      purpose:"warehouse_"+op,recipient_name:text(f,"recipient"),contact_phone_raw:text(f,"phone"),detail_address:text(f,"detail"),
      region_version_id:version,...Object.fromEntries(["province","prefecture","county","township"].map(level=>level+"_region_id").filter(k=>text(f,k)).map(k=>[k,text(f,k)])),
    },key);
    if (!snap?.id) throw new Error(l("未能核实地址快照，尚未绑定。请保持输入不变并重试。","Address snapshot not verified or assigned. Retry with the same inputs."));
    await save(base+"/controls",{[op+"_address_snapshot_id"]:snap.id,reason:text(f,"reason")},key,"PATCH");
  }}>
    <p className="notice">{l("按当前区划新建不可变地址快照。仅影响后续业务，不改写历史地址。","Create a new immutable snapshot for future operations only.")}</p>
    <RegionPicker address required/>
    <Field name="detail" label={l("详细地址","Street address")}/>
    <Field name="recipient" label={l("联系人","Contact name")}/><Field name="phone" label={l("联系电话","Phone")} type="tel"/>{reason}
  </Form>;
  return null;
}
