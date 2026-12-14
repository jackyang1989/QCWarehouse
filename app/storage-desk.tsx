"use client";

import Link from "next/link";
import { useLocale } from "./locale-context";
import { useEffect, useState } from "react";
import { Action, checked, CodeButton, Empty, ErrorBlock, Field, Form, MediaButton, ModalDrawer, Panel, Photo, request, Select, StaffObjectDrawer, type StaffObjectTarget, stamp, Table, Tag, text, upload, useLoad, useWorkspaceStamp, usd, type Row } from "./ui";
import { StatusBanner, WarehouseItemLifecycleTags } from "./admin-labels";

const ZONES_BILINGUAL: Record<string, { label_zh: string; label_en: string }> = {
  receiving: { label_zh: "收货区", label_en: "Receiving Zone" },
  queue: { label_zh: "待检区", label_en: "Awaiting Inspection Zone" },
  inspecting: { label_zh: "检查区", label_en: "Inspection Zone" },
  post_inspection: { label_zh: "检后存放区", label_en: "Post-Inspection Zone" },
  reference: { label_zh: "确认样区", label_en: "Golden Sample Zone" },
  unmatched: { label_zh: "未认领区", label_en: "Unclaimed Parcel Zone" },
  quarantine: { label_zh: "隔离区", label_en: "Quarantine Zone" },
};

const ACTION_LABELS: Record<string, { label_zh: string; label_en: string }> = {
  move: { label_zh: "常规移位", label_en: "Standard Move" },
  intake: { label_zh: "收货上架", label_en: "Intake Putaway" },
  quarantine: { label_zh: "异常隔离", label_en: "Quarantine" },
  stocktake_adjustment: { label_zh: "盘点调账", label_en: "Stocktake Adjustment" },
  stocktake_recovery: { label_zh: "盘点寻回", label_en: "Stocktake Recovery" },
  receive_return: { label_zh: "退回返仓", label_en: "Return Intake" },
  handover: { label_zh: "出库交接", label_en: "Outbound Handover" },
};

function zoneLabel(zone: string | undefined | null, isZh: boolean): string {
  if (!zone) return "—";
  const entry = ZONES_BILINGUAL[zone];
  return entry ? (isZh ? entry.label_zh : entry.label_en) : zone;
}

export function StorageLocations({warehouseLinks}:{warehouseLinks:[string,string][]}) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const zoneChoices = Object.entries(ZONES_BILINGUAL).map(([id, v]) => ({ id, label: isZh ? v.label_zh : v.label_en }));
  const api="/staff/admin/storage/locations";
  const {data,error,reload}=useLoad(api);
  const [query,setQuery]=useState("");
  const [status,setStatus]=useState("");
  const [result,setResult]=useState<{added:Row[];skipped:string[]}>();
  const [printedLoc,setPrintedLoc]=useState<{print_id:string;code:string}>();
  const [detailLocId,setDetailLocId]=useState<string>("");
  const locDetail=useLoad(detailLocId?`/staff/admin/storage/locations/${detailLocId}`:null);
  const locations:Row[]=data?.rows??[];
  const active=locations.filter(location=>location.active).length;
  const unconfiguredCapLocs=locations.filter(l=>l.active && (l.capacity===null || l.capacity===undefined));
  const congestedLocs=locations.filter(l=>l.active && ((l.capacity && l.occupied>=l.capacity) || (l.zone==="receiving" && l.occupied>=20)));
  const visible=locations.filter(location=>location.code.toUpperCase().includes(query.trim().toUpperCase())&&
    (!status||location.active===(status==="active")));
  return <>
    <div className="page-head row"><div><h1>{copy("库位管理与容量负载监控", "Storage Bins & Capacity Monitor")}</h1>
      <p className="muted">{copy("维护仓库物理分区、启用状态、容量上限与积压告警；点击任意库位可在下方全宽展开在位实物清单与移库流转记录。", "Manage warehouse physical zones, active states, capacity caps, and congestion alerts; click any bin to inspect stored items and movement logs.")}</p></div>
      <div className="head-actions">{warehouseLinks.filter(([href])=>href==="/wh/intake"||href==="/wh/storage").map(([href,name])=>
        <Link className="button sm" href={href} key={href}>{name}</Link>)}
        <button type="button" className="button sm" onClick={reload}>{copy("刷新库位", "Refresh Bins")}</button>
      </div></div>
    {error&&<><ErrorBlock error={error}/><button type="button" onClick={reload}>{copy("重试", "Retry")}</button></>}
    {!data&&!error&&<p role="status">{copy("正在读取库位…", "Loading bins...")}</p>}
    {data&&<>
      {(congestedLocs.length>0 || unconfiguredCapLocs.length>0)&&<StatusBanner tone="warning" title={copy("库位容量与收货暂存区积压巡检提示", "Bin Capacity & Receiving Staging Congestion Alert")}>
        {congestedLocs.length>0&&<span>{copy("检测到 ", "Detected ")}<strong>{congestedLocs.map(l=>copy(`${l.code}(${l.occupied}件)`, `${l.code}(${l.occupied} units)`)).join(isZh?"、":", ")}</strong>{copy(" 处于满载或收货暂存高积压状态，请及时安排拆包核身并移入待检货架；", " at capacity or high receiving staging congestion; schedule unpacking, SKU ID, and putaway promptly; ")}</span>}
        {unconfiguredCapLocs.length>0&&<span>{copy("当前有 ", "There are ")}<strong>{copy(`${unconfiguredCapLocs.length} 个功能区库位（${unconfiguredCapLocs.map(l=>l.code).join("、")}）`, `${unconfiguredCapLocs.length} functional zone bin(s) (${unconfiguredCapLocs.map(l=>l.code).join(", ")})`)}</strong>{copy("未设固定容量上限（开放式暂存区）。", " without fixed capacity caps (open staging areas).")}</span>}
      </StatusBanner>}
      <div className="metric-strip" aria-label={copy("库位概览", "Storage Bin Overview")}>
        <div className="metric"><span>{copy("库位档案总数", "Total Bins")}</span><strong>{locations.length}</strong><small>{copy(`已启用 ${active} 个 · 停用 ${locations.length-active} 个`, `Active ${active} · Inactive ${locations.length-active}`)}</small></div>
        <div className="metric"><span>{copy("全仓在位实物总数", "Total Stored Items")}</span><strong>{locations.reduce((sum,row)=>sum+row.occupied,0)}</strong><small>{copy("当前绑定库位的在库件数", "Units currently bound to bins")}</small></div>
        <div className="metric"><span>{copy("满载 / 暂存积压预警", "Full / Congested Alerts")}</span><strong>{congestedLocs.length}</strong><small>{congestedLocs.map(l=>l.code).join(", ")||copy("无积压库位", "No congested bins")}</small></div>
        <div className="metric"><span>{copy("开放式无上限暂存区", "Uncapped Staging Bins")}</span><strong>{unconfiguredCapLocs.length}</strong><small>{unconfiguredCapLocs.map(l=>l.code).join(", ")||copy("已全部设限", "All capped")}</small></div>
      </div>

      {detailLocId&&<Panel
        id="location-detail-workbench"
        title={locDetail.data?.location?copy(`库位全宽明细工作台 · ${locDetail.data.location.code}（${zoneLabel(locDetail.data.location.zone,true)}）`, `Bin Detail Workbench · ${locDetail.data.location.code} (${zoneLabel(locDetail.data.location.zone,false)})`):copy("正在加载库位详情…", "Loading bin details...")}
        subtitle={locDetail.data?.location?copy(`当前占用 ${locDetail.data.items?.length??0} 件 · 容量上限：${locDetail.data.location.capacity?`${locDetail.data.location.capacity} 件`:"开放式功能暂存区（无硬上限）"}`, `Occupied ${locDetail.data.items?.length??0} unit(s) · Capacity: ${locDetail.data.location.capacity?`${locDetail.data.location.capacity} units`:"Open staging zone (uncapped)"}`):""}
        badge={<button type="button" className="button sm" onClick={()=>setDetailLocId("")}>{copy("收起库位明细 ✕", "Collapse Bin Details ✕")}</button>}
      >
        {locDetail.error&&<ErrorBlock error={locDetail.error}/>}
        {!locDetail.data&&!locDetail.error&&<p role="status">{copy("正在读取当前在位实物及历史移库事件…", "Loading stored items and movement logs...")}</p>}
        {locDetail.data&&<div className="ops-columns">
          <div>
            <h3 style={{marginTop:0}}>{copy(`当前存放实物 (${(locDetail.data.items??[]).length})`, `Stored Items (${(locDetail.data.items??[]).length})`)}</h3>
            <Table
              headers={[copy("实物编码","Item Code"),copy("专属客户","Client"),copy("关联订单","Order"),copy("来源包裹","Source Parcel"),copy("保管与核身状态","Custody & ID"),copy("保管到期","Storage Due")]}
              rows={(locDetail.data.items??[]).slice(0,50).map((it:Row)=>[
                <Link key="c" className="code nowrap" href={`/wh/samples/${encodeURIComponent(it.code)}`}>{it.code}</Link>,
                <span key="rc" className="code">{it.receiving_code??copy("未认领","Unclaimed")}</span>,
                it.order_no?<Link key="o" className="code nowrap" href={`/admin/orders/${it.order_no}`}>{it.order_no}</Link>:copy("未绑单","Unassigned"),
                it.package_code?<Link key="p" className="code nowrap" href={`/wh/packages/${it.package_code}`}>{it.package_code}</Link>:"—",
                <WarehouseItemLifecycleTags key="st" item={it} compact/>,
                stamp(it.storage_until,true),
              ])}
              empty={copy("该库位当前为空置状态。", "This bin is currently empty.")}
            />
            {(locDetail.data.items?.length??0)>50&&<p className="muted small" style={{marginTop:8}}>{copy(`当前库位共存放 ${locDetail.data.items.length} 件实物，上方展示最新入库的 50 件。`, `Showing latest 50 of ${locDetail.data.items.length} items in this bin.`)}</p>}
          </div>
          <div>
            <h3 style={{marginTop:0}}>{copy(`近期移库流转记录 (${(locDetail.data.moves??[]).length})`, `Recent Bin Movements (${(locDetail.data.moves??[]).length})`)}</h3>
            <Table
              headers={[copy("时间","Time"),copy("动作","Action"),copy("实物码","Item Code"),copy("原库位 → 目标库位","From → To Bin"),copy("操作人","Operator")]}
              rows={(locDetail.data.moves??[]).map((mv:Row)=>[
                stamp(mv.created_at,true),
                mv.action,
                <Link key="i" className="code" href={`/wh/samples/${encodeURIComponent(mv.item_code)}`}>{mv.item_code}</Link>,
                `${mv.from_location??copy("收货入口","Receiving Intake")} → ${mv.to_location??"—"}`,
                mv.operator_name??"—",
              ])}
              empty={copy("暂无历史移库记录。", "No movement history recorded.")}
            />
          </div>
        </div>}
      </Panel>}

      <Panel title={copy("库位档案目录", "Bin Directory")} subtitle={copy("点击库位编码或「展开库位明细」可在上方全宽工作区查看该库位的全部实物与移库审计。", "Click a bin code or Expand Details to inspect all stored items and movement logs above.")}>
        <div className="form inline-form">
          <label>{copy("按库位码筛选","Filter by Bin Code")}<input type="search" value={query} onChange={e=>setQuery(e.target.value)} placeholder={copy("如 A-04 / R-01","e.g. A-04 / R-01")}/></label>
          <label>{copy("启用状态","Active Status")}<select value={status} onChange={e=>setStatus(e.target.value)}><option value="">{copy("全部","All")}</option><option value="active">{copy("启用","Active")}</option><option value="inactive">{copy("停用","Inactive")}</option></select></label>
        </div>
        {printedLoc&&<div className="notice" role="status" style={{marginBottom:10}}>
          <p>{copy("已生成库位标签 ","Generated bin label ")}<strong className="code">{printedLoc.code}</strong> · <a href={"/api/v1/staff/labels/"+printedLoc.print_id+"/file"} target="_blank" rel="noreferrer">{copy("打开库位标签 PDF","Open Bin Label PDF")}</a> · <a href={"/api/v1/staff/labels/"+printedLoc.print_id+"/preview.png"} target="_blank" rel="noreferrer">{copy("查看条码 PNG","View Barcode PNG")}</a></p>
          <img src={"/api/v1/staff/labels/"+printedLoc.print_id+"/preview.png"} alt={copy(`库位条码 ${printedLoc.code}`, `Bin barcode ${printedLoc.code}`)} style={{maxWidth:320,border:"1px solid #cbd5e1",borderRadius:6,marginTop:6}}/>
        </div>}
        <Table headers={[copy("库位编码","Bin Code"),copy("分区用途","Zone"),copy("占用件数","Occupied"),copy("容量上限与负载状态","Capacity & Load"),copy("启用状态","Status"),copy("备注","Notes"),copy("操作","Actions")]} rows={visible.map(location=>{
          const isFull = Boolean(location.capacity && location.occupied >= location.capacity);
          const isStagingCongested = location.zone === "receiving" && location.occupied >= 20;
          const isSelected = detailLocId === location.id;
          return [
            <button key="code" type="button" className="code-btn" onClick={()=>setDetailLocId(isSelected?"":location.id)}><strong>{location.code}</strong></button>,
            zoneLabel(location.zone, isZh),
            <strong key="occ">{copy(`${location.occupied} 件`, `${location.occupied} unit(s)`)}</strong>,
            <div key="cap" className="actions">
              <span>{location.capacity?copy(`${location.occupied} / ${location.capacity} 件`, `${location.occupied} / ${location.capacity} units`):copy("开放式暂存区","Open staging zone")}</span>
              {isFull&&<Tag tone="red">{copy("已满载","Full")}</Tag>}
              {isStagingCongested&&<Tag tone="yellow">{copy("暂存积压待移库","Staging congested")}</Tag>}
              {!location.capacity&&!isStagingCongested&&<Tag tone="outline">{copy("无硬上限","Uncapped")}</Tag>}
            </div>,
            <Tag key="act" tone={location.active?"green":"gray"}>{location.active?copy("已启用","Active"):copy("已停用","Inactive")}</Tag>,
            location.notes||"—",
            <div key="op" className="actions">
              <button type="button" className={`button sm nowrap${isSelected?"":" primary"}`} onClick={()=>setDetailLocId(isSelected?"":location.id)}>
                {isSelected?copy("收起明细","Collapse"):copy(`展开库位明细 (${location.occupied})`, `Expand (${location.occupied})`)}
              </button>
              <Action sm run={async()=>{
                const res=await request("/staff/labels/print","POST",{location_ids:[location.id],label_size:"shelf_100x60"});
                setPrintedLoc({print_id:res.print_id,code:location.code});
              }}>{copy("打印货架签","Print Shelf Label")}</Action>
              <Action sm disabled={location.active&&location.occupied>0} run={async()=>{
                if(location.active&&!window.confirm(copy(`停用库位 ${location.code}？`, `Deactivate bin ${location.code}?`)))return;
                await request(api+"/"+location.id+"/state","POST",{active:!location.active});reload();
              }}>{location.active?(location.occupied?copy("占用中","Occupied"):copy("停用","Deactivate")):copy("启用","Activate")}</Action>
            </div>,
          ];
        })} empty={copy("没有符合条件的库位。", "No storage bins match the filter.")}/>
      </Panel>

      <div className="ops-columns">
        <Panel title={copy("批量生成标准货架库位", "Batch Generate Shelf Bins")}>
          <p className="muted">{copy("按仓区、货架、层号和格位范围生成。已有编码将自动跳过。", "Generate bins by zone, rack, level, and slot range. Existing codes are skipped.")}</p>
          <Form label={copy("生成并添加库位", "Generate & Add Bins")} run={async f=>{
            const created=await request(api,"POST",{prefix:text(f,"prefix").toUpperCase(),zone:text(f,"zone"),rack:Number(text(f,"rack")),
              level:Number(text(f,"level")),start:Number(text(f,"start")),end:Number(text(f,"end")),capacity:Number(text(f,"capacity")),notes:text(f,"notes")});
            setResult(created);reload();
          }}>
            <div className="location-fields">
              <Field label={copy("仓区编码（单个英文字母）","Zone Prefix (single letter)")} name="prefix"/>
              <Select label={copy("仓区用途","Zone Purpose")} name="zone" choices={zoneChoices}/>
              <Field label={copy("货架号","Rack #")} name="rack" type="number" min={1} max={99}/>
              <Field label={copy("层号","Level #")} name="level" type="number" min={1} max={99}/>
              <Field label={copy("起始格位","Start Slot")} name="start" type="number" min={1} max={99}/>
              <Field label={copy("结束格位","End Slot")} name="end" type="number" min={1} max={99}/>
              <Field label={copy("每格容量（件）","Slot Capacity (units)")} name="capacity" type="number" min={1} max={999}/>
              <Field label={copy("备注","Notes")} name="notes" required={false}/>
            </div>
          </Form>
          {result&&<p className="notice" role="status">{copy(`新增 ${result.added.length} 个库位，跳过 ${result.skipped.length} 个已有编码。`, `Added ${result.added.length} bin(s); skipped ${result.skipped.length} existing code(s).`)}</p>}
        </Panel>
        <Panel title={copy("编码与库位管控规则", "Coding & Bin Governance Rules")}>
          <div className="location-example"><strong className="code">A-04-02-03</strong><small>{copy("A 区 · 04 架 · 02 层 · 03 格", "Zone A · Rack 04 · Level 02 · Slot 03")}</small></div>
          <ul className="location-rules">
            <li>{copy("已存在的编号保留原档案。", "Existing bin codes retain their original records.")}</li>
            <li>{copy("已占用的库位须先清空，才能停用。", "Occupied bins must be emptied before deactivation.")}</li>
            <li>{copy("收货、移位与退回入库均检查启用状态、分区用途与容量。", "Intake, moves, and return intake all enforce active state, zone purpose, and capacity.")}</li>
            <li>{copy("每个库位均可打印 100×60mm 标准 QR + Code-128 货架标签并支持扫码盘点。", "Each bin prints a 100×60mm QR + Code-128 shelf label supporting scan-based stocktakes.")}</li>
          </ul>
        </Panel>
      </div>
    </>}
  </>;
}

export function OverdueDisposalDesk() {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const disposals=useLoad("/staff/disposals");
  const [selectedIds,setSelectedIds]=useState<string[]>([]);
  const [switchOpen,setSwitchOpen]=useState(false);
  const [execCase,setExecCase]=useState<Row|null>(null);
  const [drawer,setDrawer]=useState<StaffObjectTarget|null>(null);
  const d=disposals.data;
  const prodEnabled=Boolean(d?.production_execution_switch?.enabled);
  const candidates:Row[]=d?.candidate_items??[];
  const activeCaseItemIds=new Set<string>(
    (d?.cases??[]).filter((c:Row)=>c.state!=="cancelled").flatMap((c:Row)=>c.item_ids??[])
  );
  const firstSelected=candidates.find(c=>selectedIds.includes(c.id));
  const lockedOrgKey=firstSelected?(firstSelected.org_id??"__unassigned__"):null;
  const toggleCandidate=(item:Row)=>{
    setSelectedIds(prev=>prev.includes(item.id)?prev.filter(x=>x!==item.id):[...prev,item.id]);
  };
  return <Panel title={copy("逾期与违禁件双人审批处置台", "Dual-Control Overdue & Prohibited Disposal Desk")}>
    <p className="muted">{copy("保管期届满或违禁隔离实物须立项生成快照哈希（list_hash），经独立审批人复核（禁止自审），并在正式法律/协议生产开关开启后方可执行处置。", "Overdue or prohibited items require a list_hash snapshot, independent dual-control approval (no self-approval), and an active production execution switch before execution.")}</p>
    {disposals.error&&<ErrorBlock error={disposals.error}/>}
    {d&&<>
      <div className="row" style={{justifyContent:"space-between",marginBottom:12}}>
        <div>
          <strong>{copy("生产处置执行门禁：", "Production Disposal Gate: ")}</strong> <Tag>{prodEnabled?copy("已开启","Enabled"):copy("默认关闭（仅预演与审批）","Disabled by default (dry-run & approval only)")}</Tag>
          <span className="muted"> · {copy(`逾期在库 ${d.overdue_items.length} 件 · 违禁/隔离 ${d.restricted_items.length} 件`, `Overdue in stock ${d.overdue_items.length} · Prohibited/quarantined ${d.restricted_items.length}`)}</span>
        </div>
        <button type="button" className="button sm" onClick={()=>setSwitchOpen(true)}>
          {prodEnabled?copy("关闭生产处置执行开关","Disable Production Switch"):copy("开启生产处置执行开关","Enable Production Switch")}
        </button>
      </div>
      <div className="ops-columns">
        <div>
          <h3 style={{marginTop:0}}>{copy(`01 / 勾选逾期或隔离实物立项 (${selectedIds.length} 件已选)`, `01 / Select Overdue or Quarantined Items (${selectedIds.length} selected)`)}</h3>
          <Table
            headers={[copy("选择","Select"),copy("实物编码","Item Code"),copy("来源包裹 / 客户","Parcel / Client"),copy("原因与保管截止","Reason & Storage Due"),copy("库位","Bin")]}
            rows={candidates.map((it:Row)=>{
              const inCase=activeCaseItemIds.has(it.id);
              const itemOrgKey=it.org_id??"__unassigned__";
              const orgMismatch=Boolean(lockedOrgKey && lockedOrgKey!==itemOrgKey && !selectedIds.includes(it.id));
              return [
                <input
                  key={it.id}
                  type="checkbox"
                  checked={selectedIds.includes(it.id)}
                  disabled={inCase||orgMismatch}
                  title={inCase?copy("已在处置单中","Already in a disposal case"):orgMismatch?copy("同一处置单仅限同一客户组织实物","Items in one case must belong to the same client org"):copy("选择此实物","Select item")}
                  onChange={()=>toggleCandidate(it)}
                />,
                <CodeButton key="code" code={it.code} onClick={()=>setDrawer({kind:"item",ref:it.code})}/>,
                <div key="pkg" className="cell-stack">
                  <span>{it.package_code?<CodeButton code={it.package_code} onClick={()=>setDrawer({kind:"package",ref:it.package_code})}/>:"—"}</span>
                  <small>{it.receiving_code??copy("未绑定客户","Unbound client")}</small>
                </div>,
                <div key="due" className="cell-stack">
                  <div className="actions">
                    {it.quarantined&&<Tag tone="red">{copy("隔离件","Quarantined")}</Tag>}
                    {it.overdue&&<Tag tone="yellow">{copy("保管逾期","Overdue")}</Tag>}
                    {inCase&&<Tag tone="outline">{copy("已立项","In Case")}</Tag>}
                  </div>
                  <small>{copy("截止：","Due: ")}{stamp(it.storage_until,true)}</small>
                </div>,
                it.location_code??"—",
              ];
            })}
            empty={copy("当前没有逾期或违禁隔离的在库实物。", "No overdue or prohibited/quarantined items currently in stock.")}
          />
          {selectedIds.length>0&&<div style={{marginTop:12}}>
            <Form label={copy(`为已选 ${selectedIds.length} 件实物创建处置审批单`, `Create Disposal Approval Case (${selectedIds.length} items)`)} run={async f=>{
              await request("/staff/disposals","POST",{
                ...(firstSelected?.org_id?{org_id:firstSelected.org_id}:{}),
                item_ids:selectedIds,
                reason:text(f,"reason"),
                legal_basis_version:text(f,"legal_basis_version")||"TOS-2026-V2",
                customer_authorized:checked(f,"customer_authorized"),
              });
              setSelectedIds([]);
              disposals.reload();
            }}>
              <div className="fields">
                <Field label={copy("适用协议/政策版本","Legal Basis / Policy Version")} name="legal_basis_version" value="TOS-2026-V2" required={false}/>
                <Field label={copy("立项说明与通知取证摘要","Case Basis & Notification Evidence")} name="reason"/>
              </div>
              <label className="check"><input type="checkbox" name="customer_authorized"/> {copy("已确认客户书面弃货授权或届满催告留证完备", "Customer written abandonment or expiry notice evidence verified")}</label>
            </Form>
          </div>}
        </div>
        <div>
          <h3 style={{marginTop:0}}>{copy(`02 / 处置审批单与双人复核 (${(d.cases??[]).length})`, `02 / Disposal Cases & Dual Review (${(d.cases??[]).length})`)}</h3>
          <Table headers={[copy("处置单 / 客户","Case / Client"),copy("状态","State"),copy("实物清单 / 哈希","Items / List Hash"),copy("政策版本","Policy Ver"),copy("双人复核与执行","Dual Review & Exec")]} rows={(d.cases??[]).map((c:Row)=>{
            const auth=c.authorization_snapshot??{};
            const pol=c.policy_snapshot??{};
            const codes:string[]=c.item_codes??[];
            const count=codes.length||(c.item_ids??[]).length;
            const execMediaIds:string[]=c.execution_evidence?.media_ids??[];
            return [
              <div key={c.id} className="cell-stack">
                <strong className="code">#{c.id.slice(0,8)}</strong>
                <small>{c.receiving_code??copy("未归属组织","Unassigned org")}</small>
              </div>,
              <Tag key="st">{c.state}</Tag>,
              <div key="items" className="cell-stack">
                <div className="actions">
                  <span>{copy(`${count} 件`, `${count} item(s)`)}</span>
                  {codes.slice(0,3).map(cd=><CodeButton key={cd} code={cd} onClick={()=>setDrawer({kind:"item",ref:cd})}/>)}
                  {codes.length>3&&<small className="muted">+{codes.length-3}</small>}
                </div>
                <small className="code">Hash: {(auth.list_hash??pol.list_hash??"").slice(0,12)}</small>
              </div>,
              <span key="pol">{pol.legal_basis_version??pol.legal_basis??"TOS-2026-V2"}</span>,
              <div key="act" className="actions">
                {c.state==="pending_approval"&&<Action sm run={async()=>{
                  await request(`/staff/disposals/${c.id}/approve`,"POST",{
                    revision:c.revision,
                    list_hash:auth.list_hash??pol.list_hash,
                    reason:"Independent dual-control approval verified",
                  });
                  disposals.reload();
                }}>{copy("独立审批通过","Independent Approve")}</Action>}
                {c.state==="approved"&&<button type="button" className="button sm primary" onClick={()=>setExecCase(c)}>{copy("登记执行归档","Record Execution")}</button>}
                {execMediaIds.length>0&&<MediaButton ids={execMediaIds} label={copy(`执行照片 (${execMediaIds.length})`, `Exec Photos (${execMediaIds.length})`)}/>}
              </div>,
            ];
          })} empty={copy("暂无处置审批单。", "No disposal cases.")}/>
        </div>
      </div>
    </>}
    <ModalDrawer
      open={switchOpen}
      onClose={()=>setSwitchOpen(false)}
      centered
      title={prodEnabled?copy("关闭生产处置执行门禁","Disable Production Disposal Gate"):copy("开启生产处置执行门禁","Enable Production Disposal Gate")}
      subtitle={copy("物理销毁/变卖属于不可逆高危操作，须核验正式协议条款版本与留痕原因。", "Physical destruction/liquidation is irreversible; legal terms version and audit basis are required.")}
    >
      <Form label={prodEnabled?copy("确认关闭执行开关","Confirm Disable Switch"):copy("确认开启执行开关","Confirm Enable Switch")} run={async f=>{
        await request("/staff/admin/disposal-execution-switch","POST",{
          enabled:!prodEnabled,
          legal_basis_version:text(f,"legal_basis_version")||"TOS-2026-V2",
          reason:text(f,"reason"),
        });
        setSwitchOpen(false);
        disposals.reload();
      }}>
        <Field label={copy("正式法律与客户协议条款版本号","Legal & Terms Version")} name="legal_basis_version" value="TOS-2026-V2"/>
        <Field label={copy("门禁变更审计原因","Gate Change Audit Reason")} name="reason" value={prodEnabled?copy("临时关闭生产物理处置执行开关","Temporarily disable production physical disposal switch"):copy("法务条款与通知留证已就绪，开启生产物理处置执行","Legal terms and notice proofs verified; enable production disposal execution")}/>
      </Form>
    </ModalDrawer>
    <ModalDrawer
      open={Boolean(execCase)}
      onClose={()=>setExecCase(null)}
      centered
      title={execCase?copy(`执行物理处置归档 · #${String(execCase.id).slice(0,8)}`, `Record Physical Disposal · #${String(execCase.id).slice(0,8)}`):""}
      subtitle={copy("请核对实物清单无误后选择处置方式，可同步上传现场销毁/交接照片。", "Verify item list, choose disposal method, and optionally upload site proof photos.")}
    >
      {execCase&&<Form label={copy("确认完成物理处置并归档","Confirm & Archive Physical Disposal")} run={async f=>{
        const file=f.get("photo");
        const mediaIds:string[]=[];
        if(file instanceof File && file.size>0) mediaIds.push(await upload(file,"attachment"));
        await request(`/staff/disposals/${execCase.id}/execute`,"POST",{
          revision:execCase.revision,
          method:text(f,"method")||"destroy",
          witness_note:text(f,"witness_note"),
          execution_note:text(f,"witness_note"),
          ...(mediaIds.length?{media_ids:mediaIds}:{}),
        });
        setExecCase(null);
        disposals.reload();
      }}>
        <Select label={copy("物理处置方式","Disposal Method")} name="method" value="destroy" choices={[
          {id:"destroy",label:copy("集中销毁 (destroy)","Destroy (destroy)")},
          {id:"liquidate",label:copy("合规变卖折抵 (liquidate)","Liquidate (liquidate)")},
          {id:"donate",label:copy("公益捐赠 (donate)","Donate (donate)")},
        ]}/>
        <Field label={copy("双人现场见证与执行记录","Dual-Witness Execution Note")} name="witness_note" value={copy("仓库主管与复核人双人现场核对清单并完成处置","Supervisor and reviewer jointly verified item list and executed disposal")}/>
        <Field label={copy("现场处置证据照片（可选）","Site Evidence Photo (Optional)")} name="photo" type="file" required={false}/>
      </Form>}
    </ModalDrawer>
    <StaffObjectDrawer target={drawer} onClose={()=>setDrawer(null)}/>
  </Panel>;
}

export function StocktakeReviewAndIncidentPanel() {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const stocktakes=useLoad("/staff/stocktakes");
  const incidents=useLoad("/staff/incidents");
  const [reviewSt,setReviewSt]=useState<Row|null>(null);
  const [proposeInc,setProposeInc]=useState<Row|null>(null);
  const [srvUsd,setSrvUsd]=useState("0.00");
  const [compUsd,setCompUsd]=useState("20.00");
  const [payoutInc,setPayoutInc]=useState<Row|null>(null);
  const [drawer,setDrawer]=useState<StaffObjectTarget|null>(null);
  const eligibleItems:Row[]=incidents.data?.eligible_items??[];
  return <div className="ops-columns">
    <Panel title={copy("盘点差异复核", "Stocktake Discrepancy Review")}>
      <p className="muted">{copy("盘点提交的缺失/错位差异须由独立主管或管理员复核，禁止盘点创建人自审。", "Submitted stocktake discrepancies must be reviewed by an independent supervisor or admin (creator cannot self-approve).")}</p>
      {stocktakes.error&&<ErrorBlock error={stocktakes.error}/>}
      <Table headers={[copy("盘点单","Stocktake"),copy("范围","Scope"),copy("状态","State"),copy("总数/匹配/差异","Total / Match / Diff"),copy("快照时间","Snapshot"),copy("独立复核","Independent Review")]} rows={(stocktakes.data?.rows??[]).map((st:Row)=>{
        const items:Row[]=st.items??[];
        const matched=items.filter(i=>i.state==="matched"||i.state==="adjusted").length;
        const disc=items.filter(i=>i.state==="investigating").length;
        return [
          <strong key={st.id} className="code">#{st.id.slice(0,8)}</strong>,
          st.scope?.zone?copy(`仓区: ${zoneLabel(st.scope.zone,true)}`, `Zone: ${zoneLabel(st.scope.zone,false)}`):copy("全仓","Full Warehouse"),
          <Tag key="st">{st.state}</Tag>,
          `${items.length} / ${matched} / ${disc}`,
          stamp(st.snapshot_at,true),
          st.state==="submitted"
            ?<button type="button" className="button sm primary" onClick={()=>setReviewSt(st)}>{copy(`复核差异 (${disc})`, `Review Diff (${disc})`)}</button>
            :"—",
        ];
      })} empty={copy("暂无盘点记录。", "No stocktake records.")}/>
    </Panel>
    <Panel title={copy("库内丢损与事故赔偿", "Warehouse Loss/Damage & Compensation")}>
      <p className="muted">{copy("服务费退回受原支付单可退余额约束，货值赔付独立立项审批并登记打款凭证。非财务/超管角色隐藏具体赔付金额。", "Service fee refunds are bounded by refundable balance; cargo compensation requires separate approval and payout proof. Amounts are hidden from non-finance/super-admin roles.")}</p>
      {incidents.error&&<ErrorBlock error={incidents.error}/>}
      <Form label={copy("登记库内异常事故", "Log Warehouse Incident")} run={async f=>{
        const file=f.get("evidence_photo");
        const evidenceIds:string[]=[];
        if(file instanceof File && file.size>0) evidenceIds.push(await upload(file,"attachment"));
        await request("/staff/incidents","POST",{
          item_code:text(f,"item_code").toUpperCase(),
          kind:text(f,"kind"),
          summary_en:text(f,"summary_en"),
          ...(text(f,"internal_note")?{internal_note:text(f,"internal_note")}:{}),
          ...(evidenceIds.length?{evidence_ids:evidenceIds}:{}),
        });
        incidents.reload();
      }}>
        <div className="fields">
          <label>{copy("关联实物编码（支持扫码或搜索）","Linked Item Code (scan or search)")}
            <input name="item_code" list="incident-eligible-items" placeholder={copy("例如 S-1001","e.g. S-1001")} required/>
          </label>
          <datalist id="incident-eligible-items">
            {eligibleItems.map(it=><option key={it.id} value={it.code}>{`${it.receiving_code??"—"} · ${it.order_no??copy("未委托","Unassigned")} · ${it.custody_state}`}</option>)}
          </datalist>
          <Select label={copy("事故类型","Incident Kind")} name="kind" choices={[
            {id:"loss",label:copy("库内缺失 (loss)","In-Warehouse Loss (loss)")},
            {id:"damage",label:copy("库内破损 (damage)","Physical Damage (damage)")},
            {id:"wrong_inspection",label:copy("质检重大差错 (wrong_inspection)","Major QC Error (wrong_inspection)")},
          ]}/>
        </div>
        <div className="fields">
          <Field label={copy("对客英文说明与取证摘要 (English)","Customer Summary & Proof (English)")} name="summary_en"/>
          <Field label={copy("内部交接备注（仅员工可见，可选）","Internal Handover Note (Staff only, optional)")} name="internal_note" required={false}/>
        </div>
        <Field label={copy("现场破损/异常证据照片（可选）","Incident Evidence Photo (Optional)")} name="evidence_photo" type="file" required={false}/>
      </Form>
      <Table headers={[copy("事故工单","Incident #"),copy("实物 / 订单","Item / Order"),copy("类型","Kind"),copy("状态","State"),copy("服务费退回 / 货值赔付","Fee Refund / Compensation"),copy("凭证与结案操作","Proof & Actions")]} rows={(incidents.data?.rows??[]).map((inc:Row)=>{
        const evIds:string[]=inc.evidence?.media_ids??[];
        const proofIds:string[]=inc.payment_proof?.proof_media_ids??[];
        return [
          <strong key={inc.id} className="code">{inc.ticket_no}</strong>,
          <div key="item" className="cell-stack">
            <span>{inc.item_code?<CodeButton code={inc.item_code} onClick={()=>setDrawer({kind:"item",ref:inc.item_code})}/>:"—"}</span>
            <small>{inc.order_no?<Link href={`/admin/orders/${inc.order_no}`}>{inc.order_no}</Link>:copy("未关联质检单","Unlinked to order")}</small>
          </div>,
          inc.resolution?.kind??"—",
          <Tag key="st">{inc.state}</Tag>,
          inc.resolution?.financial_restricted
            ?<span key="fin" className="muted">{copy("仅财务/超管可见","Finance / Super Admin only")}</span>
            :<div key="fin" className="cell-stack">
              <strong>{copy("退服务费 ","Fee Refund ")}{usd(inc.resolution?.service_refund_cents??0)} · {copy("赔货值 ","Cargo Comp ")}{usd(inc.resolution?.compensation_cents??0)}</strong>
              <small>{inc.payment_proof?copy(`已打款 (${inc.payment_proof.payout_reference??"已核销"})`, `Paid (${inc.payment_proof.payout_reference??"settled"})`):copy("待确认/待打款","Pending confirmation / payout")}</small>
            </div>,
          <div key="act" className="actions">
            {evIds.length>0&&<MediaButton ids={evIds} label={copy(`事故照 (${evIds.length})`, `Evidence (${evIds.length})`)}/>}
            {proofIds.length>0&&<MediaButton ids={proofIds} label={copy(`打款水单 (${proofIds.length})`, `Payout Receipt (${proofIds.length})`)}/>}
            {(inc.state==="open"||inc.state==="customer_rejected")&&<button type="button" className="button sm primary" onClick={()=>{
              setSrvUsd(((Number(inc.resolution?.service_refund_cents??0))/100).toFixed(2));
              setCompUsd(((Number(inc.resolution?.compensation_cents??2000))/100).toFixed(2));
              setProposeInc(inc);
            }}>{copy("拟定赔偿方案","Propose Settlement")}</button>}
            {inc.state==="proposed"&&<Action sm primary run={async()=>{
              await request(`/staff/incidents/${inc.id}/approve`,"POST",{reason:"Approved by independent reviewer"});
              incidents.reload();
            }}>{copy("独立审批","Independent Approve")}</Action>}
            {inc.state==="awaiting_payout"&&<button type="button" className="button sm primary" onClick={()=>setPayoutInc(inc)}>{copy("登记打款结案","Record Payout & Close")}</button>}
          </div>,
        ];
      })} empty={copy("暂无库内事故单。", "No warehouse incidents.")}/>
    </Panel>
    <ModalDrawer
      open={Boolean(reviewSt)}
      onClose={()=>setReviewSt(null)}
      centered
      title={reviewSt?copy(`复核盘点差异 · #${String(reviewSt.id).slice(0,8)}`, `Review Stocktake Diff · #${String(reviewSt.id).slice(0,8)}`):""}
      subtitle={copy("可批准差异生成库存调整记录，或退回仓库要求现场二次复盘。", "Approve discrepancy adjustments or return to warehouse for an on-site recount.")}
    >
      {reviewSt&&<Form label={copy("提交复核决定","Submit Review Decision")} run={async f=>{
        await request(`/staff/stocktakes/${reviewSt.id}/approve`,"POST",{
          decision:text(f,"decision"),
          reason:text(f,"reason"),
        });
        setReviewSt(null);
        stocktakes.reload();
      }}>
        <Select label={copy("复核决定","Review Decision")} name="decision" value="approve" choices={[
          {id:"approve",label:copy("批准差异调账并结案 (approve)","Approve adjustments & close (approve)")},
          {id:"recount",label:copy("退回要求现场重新复盘 (recount)","Return for site recount (recount)")},
        ]}/>
        <Field label={copy("复核意见与依据","Review Rationale")} name="reason" value={copy("主管核对监控与库位记录后确认盘点结果","Supervisor verified CCTV and bin records to confirm count")}/>
      </Form>}
    </ModalDrawer>
    <ModalDrawer
      open={Boolean(proposeInc)}
      onClose={()=>setProposeInc(null)}
      centered
      title={proposeInc?copy(`拟定事故赔偿方案 · ${proposeInc.ticket_no}`, `Propose Incident Settlement · ${proposeInc.ticket_no}`):""}
      subtitle={copy("直接输入美元（USD）金额，系统自动换算为美分并校验原单可退服务费上限。", "Enter USD amounts; converted to cents automatically and checked against refundable service fee cap.")}
    >
      {proposeInc&&<Form label={copy("提交赔偿方案待独立审批","Submit Settlement for Approval")} run={async f=>{
        const srvCents=Math.round(Number(srvUsd||"0")*100);
        const compCents=Math.round(Number(compUsd||"0")*100);
        await request(`/staff/incidents/${proposeInc.id}/propose`,"POST",{
          service_refund_cents:srvCents,
          compensation_cents:compCents,
          currency:"USD",
          summary_en:text(f,"summary_en"),
          ...(text(f,"internal_note")?{internal_note:text(f,"internal_note")}:{}),
        });
        setProposeInc(null);
        incidents.reload();
      }}>
        <div className="fields">
          <label>{copy("服务费退回金额 (USD)","Service Fee Refund (USD)")}
            <input type="number" min={0} step="0.01" value={srvUsd} onChange={e=>setSrvUsd(e.target.value)} required/>
          </label>
          <label>{copy("货值协商赔付金额 (USD)","Cargo Compensation (USD)")}
            <input type="number" min={0} step="0.01" value={compUsd} onChange={e=>setCompUsd(e.target.value)} required/>
          </label>
        </div>
        <p className="notice" style={{margin:0}}>
          {copy("折算预览：退还平台服务费 ","Preview: Refund service fee ")}<strong>{usd(Math.round(Number(srvUsd||"0")*100))}</strong> + {copy("独立货值赔付 ","Cargo compensation ")}<strong>{usd(Math.round(Number(compUsd||"0")*100))}</strong>
        </p>
        <Field label={copy("对客赔偿方案说明 (English)","Customer Settlement Summary (English)")} name="summary_en" value={proposeInc.resolution?.proposal_summary_en||"We sincerely apologize for the warehouse incident and propose the above resolution."}/>
        <Field label={copy("内部审批备注（可选）","Internal Approval Note (Optional)")} name="internal_note" required={false}/>
      </Form>}
    </ModalDrawer>
    <ModalDrawer
      open={Boolean(payoutInc)}
      onClose={()=>setPayoutInc(null)}
      centered
      title={payoutInc?copy(`登记赔付打款凭证 · ${payoutInc.ticket_no}`, `Record Settlement Payout · ${payoutInc.ticket_no}`):""}
      subtitle={payoutInc?copy(`客户已同意方案，核定应赔付货值：${usd(Number(payoutInc.resolution?.compensation_cents??0))}`, `Customer accepted proposal; approved compensation: ${usd(Number(payoutInc.resolution?.compensation_cents??0))}`):""}
    >
      {payoutInc&&<Form label={copy("确认打款入账并结案","Confirm Payout & Close Case")} run={async f=>{
        const file=f.get("proof_photo");
        const proofIds:string[]=[];
        if(file instanceof File && file.size>0) proofIds.push(await upload(file,"attachment"));
        await request(`/staff/incidents/${payoutInc.id}/resolve`,"POST",{
          payout_reference:text(f,"payout_reference"),
          payout_method:text(f,"payout_method")||"bank_transfer",
          paid_amount_cents:Number(payoutInc.resolution?.compensation_cents??0),
          currency:"USD",
          ...(proofIds.length?{proof_media_ids:proofIds}:{}),
          ...(text(f,"note")?{note:text(f,"note")}:{}),
        });
        setPayoutInc(null);
        incidents.reload();
      }}>
        <div className="fields">
          <Field label={copy("外部打款流水号 / 凭证编号","External Payout Reference")} name="payout_reference"/>
          <Select label={copy("打款渠道","Payout Method")} name="payout_method" value="bank_transfer" choices={[
            {id:"bank_transfer",label:copy("银行转账 (Bank Transfer)","Bank Transfer")},
            {id:"wire",label:copy("跨境电汇 (Wire)","Cross-border Wire")},
            {id:"paypal",label:copy("PayPal 企业付款","PayPal Business Payout")},
            {id:"other",label:copy("其他约定渠道","Other Agreed Channel")},
          ]}/>
        </div>
        <Field label={copy("打款水单截图（可选）","Payout Receipt Image (Optional)")} name="proof_photo" type="file" required={false}/>
        <Field label={copy("财务核销备注（可选）","Finance Reconciliation Note (Optional)")} name="note" value={copy("已按客户确认金额完成打款核销","Payout reconciled against customer-confirmed amount")} required={false}/>
      </Form>}
    </ModalDrawer>
    <StaffObjectDrawer target={drawer} onClose={()=>setDrawer(null)}/>
  </div>;
}

export function StorageMove({path="/wh/storage",actor}:{path?:string;actor?:Row}) {
  const { locale } = useLocale();
  const zh = locale === "zh-CN";
  const copy = (cn: string, en: string) => (zh ? cn : en);
  const stocktakeId=path.startsWith("/wh/stocktakes/")?path.slice("/wh/stocktakes/".length).toLowerCase():null;
  const stocktakePath=path==="/wh/stocktakes"||stocktakeId!==null;
  const [filterItem,setFilterItem]=useState("");
  const [filterLoc,setFilterLoc]=useState("");
  const [filterStaff,setFilterStaff]=useState("");
  const [filterAction,setFilterAction]=useState("");
  const [filterDays,setFilterDays]=useState("");
  const storageUrl=(()=>{
    if(stocktakePath) return null;
    const p=new URLSearchParams();
    if(filterItem.trim()) p.set("item",filterItem.trim());
    if(filterLoc.trim()) p.set("location",filterLoc.trim());
    if(filterStaff.trim()) p.set("staff",filterStaff.trim());
    if(filterAction.trim()) p.set("action",filterAction.trim());
    if(filterDays.trim()) p.set("days",filterDays.trim());
    const qs=p.toString();
    return "/staff/storage"+(qs?"?"+qs:"");
  })();
  const {data,error,reload}=useLoad(storageUrl);
  const [code,setCode]=useState("");
  const [prefilledLoc,setPrefilledLoc]=useState("");
  const [lockedTarget,setLockedTarget]=useState("");
  const [batchMoveCount,setBatchMoveCount]=useState(0);
  const [receipt,setReceipt]=useState("");
  useEffect(()=>{
    const qs=new URLSearchParams(location.search);
    const it=qs.get("item")??"";
    const loc=qs.get("location")??"";
    if(it) setCode(it);
    if(loc) { setPrefilledLoc(loc); setLockedTarget(loc); }
  },[]);
  const found=useLoad(!stocktakePath&&code?"/staff/items/by-code?"+new URLSearchParams({code}):null);
  const item=found.data?.item;
  const canMove=Boolean(!actor?.roles || actor.roles.some((r:string)=>["receiver","warehouse_admin"].includes(r)));
  const canManageLocations=Boolean(actor?.roles?.includes("super_admin"));
  if(stocktakePath) {
    return <>
      <div className="page-head row">
        <div><h1>{zh?"库存盘点与差异核销":"Stocktakes and reconciliation"}</h1>
          <p className="muted">{zh?"按仓区或全仓创建盘点快照，支持扫码实盘与主管独立复核；历史原始差异、批准调整及事故冻结永久留痕。":"Count by zone or warehouse. Scan physical items and route discrepancies for independent review. The original count, adjustments and holds remain on record."}</p></div>
        <div className="head-actions">
          {stocktakeId!==null&&<Link className="button" href="/wh/stocktakes">{zh?"全部盘点任务":"All stocktakes"}</Link>}
          <Link className="button" href="/wh/storage">{zh?"库位移转":"Move items"}</Link>
        </div>
      </div>
      <StocktakeWorkspace key={path} actor={actor} stocktakeId={stocktakeId}/>
    </>;
  }
  const refLocations=(data?.locations??[]).filter((row:Row)=>row.zone==="reference");
  const pendingRefTasks:Row[]=data?.pending_reference_tasks??[];
  return <>
    <div className="page-head row"><div><h1>{copy("样品库位移转与批量上架", "Sample Bin Move & Batch Putaway")}</h1>
      <p className="muted">{copy("逐件或连续扫码核对实物与目标货架，记录原库位、目标库位与操作员；确认样在此完成铅封并存入参考样专柜（REF_SAFE）。", "Verify items against target bins via single or continuous scanning; seal golden samples here into REF_SAFE.")}</p></div>
      <div className="head-actions">
        <Link className="button sm" href="/wh/samples">{copy("样品建档", "Sample Registry")}</Link>
        {canManageLocations&&<Link className="button sm" href="/admin/storage/locations">{copy("管理库位", "Manage Bins")}</Link>}
      </div></div>
    {error&&<><ErrorBlock error={error}/><button type="button" onClick={reload}>{copy("重试", "Retry")}</button></>}
    {!canMove&&<div className="notice" style={{marginBottom:12}}><strong>{copy("只读查看模式：", "Read-only mode: ")}</strong>{copy("库位移动与确认样铅封激活仅限收货员（receiver）或仓库主管（warehouse_admin）执行，当前账号仅可查阅库存位置与历史记录。", "Bin moves and golden sample seal activation are restricted to receiver or warehouse_admin roles.")}</div>}
    {pendingRefTasks.length>0&&<Panel
      title={copy(`确认样（Golden Sample）待铅封入专柜任务 (${pendingRefTasks.length})`, `Pending Golden Sample Safe Sealing (${pendingRefTasks.length})`)}
      subtitle={copy("客户已发起设为确认样申请。请现场核对样品、加施防拆铅封并扫码存入确认样专区（reference），完成后系统自动激活确认样并通知客户。", "Verify the sample, apply tamper-evident seal, and scan into the reference zone to activate the golden sample.")}
    >
      {pendingRefTasks.map((task:Row)=><div className="card" key={task.reference_id} style={{marginBottom:10}}>
        <div className="row between flexwrap" style={{marginBottom:8}}>
          <div>
            <Link className="code" href={`/wh/samples/${encodeURIComponent(task.item_code)}`}><strong>{task.item_code}</strong></Link> · {copy("当前位置","Current bin")} <span className="code">{task.current_location_code??copy("未上架","Unbinned")}</span> ({zoneLabel(task.current_zone, zh)}) · {copy("预分配铅封号","Pre-assigned seal")} <span className="code">{task.seal_code??copy("待录入","Pending entry")}</span>
            {task.condition_note&&<div className="small muted">{copy("封存说明：","Sealing note: ")}{task.condition_note}</div>}
          </div>
          <Tag tone="yellow">{copy("待铅封存入确认样专区", "Pending Reference Safe Seal")}</Tag>
        </div>
        {canMove?(refLocations.length>0?<Form key={`ref-${task.reference_id}-${task.item_revision}`} idempotent={true} label={copy("扫码铅封并存入确认样专区", "Scan Seal & Store in Reference Safe")} run={async f=>{
          const locId=text(f,"target_location_id");
          const targetLoc=refLocations.find((l:Row)=>l.id===locId);
          if(!targetLoc) throw new Error(copy("请选择已启用的确认样专区库位。", "Select an active golden sample reference bin."));
          const scannedItem=text(f,"scanned_item_code").trim();
          const scannedLocation=text(f,"scanned_location_code").trim();
          const sealCode=text(f,"seal_code").trim();
          const result=await request("/staff/storage/move","POST",{
            item_id:task.item_id,
            revision:task.item_revision,
            location_id:targetLoc.id,
            scanned_item_code:scannedItem,
            scanned_location_code:scannedLocation,
            seal_code:sealCode,
          });
          if(result.reference_activated)
            setReceipt(copy(`确认样 ${task.item_code} 已在 ${targetLoc.code} 封存，确认样已生效。`, `Golden sample ${task.item_code} sealed in ${targetLoc.code} and activated.`));
          reload();
          if(code===task.item_code) found.reload();
        }}>
          <div className="fields two">
            <Field label={copy("扫描样品条码确认", "Scan Item Barcode")} name="scanned_item_code"/>
            <Field label={copy("扫描已施加的防拆铅封", "Scan Applied Tamper Seal")} name="seal_code"/>
            <Select label={copy("目标确认样专柜库位 (REF_SAFE)", "Target Reference Safe Bin (REF_SAFE)")} name="target_location_id" value={refLocations[0]?.id} choices={refLocations.map((l:Row)=>({id:l.id,label:`${l.code} · ${zoneLabel(l.zone, zh)} (${l.occupied}/${l.capacity??"∞"})`}))}/>
            <Field label={copy("扫描目标货架标签", "Scan Target Shelf Label")} name="scanned_location_code"/>
          </div>
        </Form>:<p className="bad small">{copy("当前尚未启用用途为“确认样区 (reference)”的库位，请先由超级管理员在库位管理中启用确认样专柜。", "No active reference-zone bin exists yet; ask a super admin to enable one in Bin Management.")}</p>):<p className="small muted">{copy("当前角色仅查看确认样封存任务状态。", "Current role is view-only for sealing tasks.")}</p>}
      </div>)}
    </Panel>}
    <div className="ops-columns">
      <Panel title={copy("01 / 扫描或锁定目标库位", "01 / Scan Item or Lock Target Bin")}>
        {canMove&&<div style={{marginBottom:12,padding:10,border:"1px solid var(--line)",borderRadius:8,background:"#f8fafd"}}>
          <label className="small" style={{display:"grid",gap:6}}>
            <strong>{copy("连续上架锁定目标库位（可选 · 适合同批多件快速扫描移位）", "Continuous Putaway Lock Target Bin (optional for batch scans)")}</strong>
            <input
              value={lockedTarget}
              list="all-location-codes"
              placeholder={copy("输入或扫描目标货架码，例如 A-01-01-01", "Enter or scan target bin code, e.g. A-01-01-01")}
              onChange={e=>{setLockedTarget(e.target.value.toUpperCase());}}
            />
          </label>
          {lockedTarget&&<small className="muted">{copy("已锁定目标库位 ","Locked target bin ")}<strong className="code">{lockedTarget}</strong>{batchMoveCount>0?copy(` · 本次已连续上架 ${batchMoveCount} 件`, ` · ${batchMoveCount} moved in batch`):""}</small>}
        </div>}
        <Form label={copy("查询实物","Lookup Item")} run={async f=>{setCode(text(f,"item").trim().toUpperCase());setReceipt("");found.reload();}}>
          <label>{copy("扫描或输入实物编号","Scan or enter item code")}<input name="item" defaultValue={code} placeholder={copy("例如 S-XXXXXX 或 DSP-...","e.g. S-XXXXXX or DSP-...")} required/></label>
        </Form>
        {code&&!item&&!found.error&&<p role="status">{copy("正在读取实物…","Loading item...")}</p>}
        {found.error&&<ErrorBlock error={found.error}/>}
        {item&&!found.error&&<dl className="location-facts">
          <div><dt>{copy("实物编号","Item Code")}</dt><dd><Link className="code" href={`/wh/samples/${encodeURIComponent(item.code)}`}>{item.code}</Link></dd></div>
          <div><dt>{copy("核身 / 异常状态","Identity / Hold State")}</dt><dd><Tag tone={item.identity_state==="quarantined"?"red":item.identity_state==="identified"?"green":"yellow"}>{item.identity_state}</Tag>{item.handling_hold&&<> <Tag tone="red">{copy("冻结：","Hold: ")}{item.handling_hold}</Tag></>}</dd></div>
          <div><dt>{copy("原位置（系统记录）","Current Recorded Bin")}</dt><dd className="code">{item.location??copy("尚未登记","Unassigned")}{item.location_zone?` (${zoneLabel(item.location_zone, zh)})`:""}</dd></div>
          <div><dt>{copy("实收包裹","Received Parcel")}</dt><dd><Link className="code" href={`/wh/packages/${encodeURIComponent(item.package_code)}`}>{item.package_code}</Link></dd></div>
          {item.reference_sample_state&&<div><dt>{copy("确认样状态","Golden Sample State")}</dt><dd><Tag tone="yellow">{item.reference_sample_state}{item.reference_seal_code?` · ${item.reference_seal_code}`:""}</Tag></dd></div>}
        </dl>}
      </Panel>
      <Panel title={copy("02 / 目标库位校验与移位确认", "02 / Validate Target Bin & Confirm Move")}>
        {!item&&!found.error&&<Empty>{copy("请先扫描或查询实物编号。", "Scan or look up an item code first.")}</Empty>}
        {item&&!item.movable&&<Empty>{copy(`此实物当前不处于可移位的在库状态（${item.custody_state}）。`, `This item is not currently movable (${item.custody_state}).`)}</Empty>}
        {item&&item.handling_hold&&<Empty>{copy(`该实物当前处于「${item.handling_hold}」冻结管控中，须先完成盘点复核或事故结案后方可移位。`, `Item is frozen under hold "${item.handling_hold}"; resolve stocktake/incident before moving.`)}</Empty>}
        {item?.movable&&!item.handling_hold&&data&&!found.error&&canMove&&<Form key={item.id+"-"+item.revision+"-"+(lockedTarget||prefilledLoc)} idempotent={true}
          label={item.reference_sample_state==="pending_safe_storage"?copy("核对实物与封存","Verify Item & Seal"):copy("确认移位","Confirm Move")} run={async f=>{
          const targetCode=text(f,"target").trim().toUpperCase();
          const target=data.locations.find((row:Row)=>row.code.toUpperCase()===targetCode&&
            (row.code!==item.location||row.zone==="reference"&&item.reference_sample_state==="pending_safe_storage"));
          if(!target)throw new Error(copy("请选择可用的目标库位。", "Select an available target bin."));
          if(!checked(f,"confirmed"))throw new Error(copy("请勾选已现场扫描核对实物与货架标签。", "Confirm both item and bin labels were scanned on-site."));
          const scannedItem=text(f,"scanned_item_code").trim();
          const scannedLoc=text(f,"scanned_location_code").trim();
          const sealCode=text(f,"seal_code").trim();
          const result=await request("/staff/storage/move","POST",{
            item_id:item.id,
            revision:item.revision,
            location_id:target.id,
            ...(scannedItem?{scanned_item_code:scannedItem}:{}),
            ...(scannedLoc?{scanned_location_code:scannedLoc}:{}),
            ...(sealCode?{seal_code:sealCode}:{}),
          });
          setReceipt(result.reference_activated
            ? copy(`${item.code} 已在 ${target.code} 封存，确认样已生效。`, `${item.code} sealed at ${target.code}; golden sample activated.`)
            : copy(`${item.code} 已移至 ${target.code}（已完成实物与货架校验）。`, `${item.code} moved to ${target.code} (item & bin verified).`));
          if(target.code!==item.location)setBatchMoveCount(c=>c+1);
          setCode("");
          found.reload();reload();
        }}>
          <Field label={copy("扫描实物条码复核（须与左侧待移位件一致）","Re-scan Item Barcode (must match selected item)")} name="scanned_item_code" value={item.reference_sample_state==="pending_safe_storage"?"":item.code}/>
          {item.reference_sample_state==="pending_safe_storage"&&<><p className="small">{copy("分配的铅封编号 ","Assigned seal code ")}<span className="code">{item.reference_seal_code}</span></p>
            <Field label={copy("扫描已施加的防拆铅封（在确认样区封存时必填）","Scan Tamper-Evident Seal (required for reference safe)")} name="seal_code" required={false}/></>}
          <label>{copy("目标库位码（系统校验分区用途及容量）","Target Bin Code (zone & capacity checked)")}<input name="target" list="active-location-codes" defaultValue={lockedTarget||prefilledLoc} required/></label>
          <Field label={copy("目标货架标签复核扫入码（与目标库位一致）","Target Shelf Label Verification Scan")} name="scanned_location_code"
            value={item.reference_sample_state==="pending_safe_storage"?"":lockedTarget||prefilledLoc} required={false}/>
          <datalist id="active-location-codes">{data.locations.filter((row:Row)=>row.code!==item.location||
            row.zone==="reference"&&item.reference_sample_state==="pending_safe_storage").map((row:Row)=>
            <option key={row.id} value={row.code}>{`${zoneLabel(row.zone, zh)} · ${copy("占用","Occ")} ${row.occupied}/${row.capacity??"∞"}`}</option>)}</datalist>
          <datalist id="all-location-codes">{data.locations.map((row:Row)=>
            <option key={row.id} value={row.code}>{`${zoneLabel(row.zone, zh)} · ${copy("占用","Occ")} ${row.occupied}/${row.capacity??"∞"}`}</option>)}</datalist>
          <label className="check"><input name="confirmed" type="checkbox" required/>{copy("已现场扫描核对实物标签及目标货架标签","Verified item barcode and target shelf label on-site")}</label>
        </Form>}
        {!canMove&&item&&<Empty>{copy("当前角色无权提交库位变更操作。", "Current role cannot submit bin moves.")}</Empty>}
        {receipt&&<p className="notice" role="status">{receipt}</p>}
      </Panel>
    </div>
    <Panel title={copy("库内作业与移位历史", "Warehouse Storage & Movement History")}>
      <div className="fields four" style={{marginBottom:10}}>
        <label style={{display:"grid",gap:4}}>{copy("按实物编码筛选","Filter by Item")}<input value={filterItem} onChange={e=>setFilterItem(e.target.value)} placeholder="S- / DSP-"/></label>
        <label style={{display:"grid",gap:4}}>{copy("按库位筛选","Filter by Bin")}<input value={filterLoc} onChange={e=>setFilterLoc(e.target.value)} placeholder="A-01-..."/></label>
        <label style={{display:"grid",gap:4}}>{copy("按操作人筛选","Filter by Operator")}<input value={filterStaff} onChange={e=>setFilterStaff(e.target.value)} placeholder={copy("姓名","Name")}/></label>
        <label style={{display:"grid",gap:4}}>{copy("动作与时间范围","Action & Time Range")}
          <div className="actions">
            <select value={filterAction} onChange={e=>setFilterAction(e.target.value)}>
              <option value="">{copy("全部动作","All Actions")}</option>
              {Object.entries(ACTION_LABELS).map(([k,v])=><option key={k} value={k}>{zh?v.label_zh:v.label_en}</option>)}
            </select>
            <select value={filterDays} onChange={e=>setFilterDays(e.target.value)}>
              <option value="">{copy("全部时间","All Time")}</option>
              <option value="1">{copy("近 24 小时","Last 24 hours")}</option>
              <option value="7">{copy("近 7 天","Last 7 days")}</option>
              <option value="30">{copy("近 30 天","Last 30 days")}</option>
            </select>
          </div>
        </label>
      </div>
      {!data&&!error&&<p role="status">{copy("正在读取移位记录…", "Loading movement logs...")}</p>}
      {data&&<Table headers={[copy("实物码","Item"),copy("动作类型","Action"),copy("原位置","From"),copy("目标位置","To"),copy("操作员","Operator"),copy("时间","Time")]} rows={data.moves.map((row:Row)=>[
        <Link key="c" className="code" href={`/wh/samples/${encodeURIComponent(row.code)}`}>{row.code}</Link>,
        ACTION_LABELS[row.action]?(zh?ACTION_LABELS[row.action].label_zh:ACTION_LABELS[row.action].label_en):(row.action??"move"),
        row.origin??"—",row.destination??"—",row.operator,stamp(row.created_at),
      ])} empty={copy("暂无符合筛选条件的移位历史。", "No movement history matches these filters.")}/>}
    </Panel>
  </>;
}

function StocktakeWorkspace({actor,stocktakeId}:{actor?:Row;stocktakeId:string|null}) {
  const zh=useLocale().locale==="zh-CN";
  const say=(cn:string,en:string)=>zh?cn:en;
  const zoneLabels:Record<string,string>=Object.fromEntries(
    Object.entries(ZONES_BILINGUAL).map(([k,v])=>[k,zh?v.label_zh:v.label_en]),
  );
  const zoneChoices=Object.entries(ZONES_BILINGUAL).map(([id])=>({id,label:zoneLabels[id]}));
  const displayTime=useWorkspaceStamp();
  const detail=stocktakeId!==null;
  const {data,error,reload}=useLoad(detail?"/staff/stocktakes?"+new URLSearchParams({id:stocktakeId}):"/staff/stocktakes");
  // useLoad retains the last successful body on a reload error. Never show that
  // body (or the most recent count) in place of an unavailable snapshot.
  if(error) return <Panel title={detail?say("无法打开此盘点任务","Cannot open this stocktake"):say("暂时无法读取盘点任务", "Unable to load stocktakes")}>
    <ErrorBlock error={error}/>
    {detail&&<p>{say("记录不存在或不在当前仓库权限内时，不会打开其他盘点单。", "If the record is missing or outside your warehouse access, no other stocktake will be opened.")}</p>}
    <Action run={async()=>reload()}>{say("重新读取", "Retry")}</Action>
  </Panel>;
  if(!data) return <Panel title={say("库存盘点", "Stocktake")}><p>{say("正在读取盘点快照…", "Loading stocktake snapshot…")}</p></Panel>;
  const rows:Row[]=data.rows??[];
  const active=detail&&rows.length===1&&rows[0].id===stocktakeId?rows[0]:null;
  if(detail&&!active) return <Panel title={say("无法打开此盘点任务","Cannot open this stocktake")}><Empty>{say("未找到与通知一致的盘点快照，请核对任务或仓库权限。", "This snapshot does not match the notification. Check the task and warehouse access.")}</Empty></Panel>;
  const activeItems:Row[]=active?.items??[];
  const canCreateOrScan=Boolean(actor?.roles?.some((r:string)=>["receiver","warehouse_admin","super_admin"].includes(r)));
  const canApproveStocktake=Boolean(actor?.roles?.some((r:string)=>["warehouse_admin","super_admin"].includes(r)));
  const isSelfOperator=Boolean(active&&actor?.id&&(active.operator_id===actor.id||active.submitted_by===actor.id||activeItems.some((i:Row)=>i.requested_by===actor.id)));
  const needsScan=(it:Row)=>["pending","recount_required"].includes(it.state)||it.live_revision!==it.revision;
  const pending=activeItems.filter(needsScan).length;
  const investigating=activeItems.filter(i=>i.state==="investigating").length;
  const frozen=investigating+activeItems.filter(i=>i.state==="recount_required"&&i.adjustment_id&&!i.approved_by).length;
  const statusLabel=(state:string)=>state==="in_progress"?say("盘点中", "In progress"):state==="submitted"?say("待主管复核", "Awaiting supervisor review"):state==="approved"?say("已完成归档", "Closed and archived"):state;
  const entryLabels:Record<string,string>={matched:say("核对相符", "Matched"),missing:say("实物缺失", "Missing"),relocated:say("发现错位", "Wrong location"),found:say("实物寻回", "Recovered"),concurrent_movement_recount:say("盘点期间发生移位，已触发重盘", "Moved during the count. Recount required.")};
  if(!detail) return <Panel title={say("盘点任务列表与扫码作业", "Stocktakes and scanning")}>
    <p className="muted">{say("按仓区或权限内全部仓库创建快照。打开指定盘点单后扫码、提交或复核，历史通知可直接打开原单。", "Start by zone or include all authorized warehouses. Open the exact snapshot from the list or its notification to scan, submit or review.")}</p>
    <div className="ops-columns">
      <div>
        {canCreateOrScan?<Form label={say("创建盘点任务", "Start a stocktake")} run={async f=>{
          const zoneVal=text(f,"zone");
          const res=await request("/staff/stocktakes","POST",{
            ...(zoneVal?{zone:zoneVal}:{}),
            note:text(f,"note"),
          });
          location.assign("/wh/stocktakes/"+encodeURIComponent(res.id));
        }}>
          <Select label={say("仓区范围（留空为权限内全部在库实物）", "Zone (leave blank for all items you can access)")} name="zone" required={false} choices={zoneChoices.map(({id})=>({id,label:zoneLabels[id]}))}/>
          <Field label={say("盘点备注", "Stocktake notes")} name="note" required={false}/>
        </Form>:<Empty>{say("当前角色无盘点创建权限。", "Your role cannot start a stocktake.")}</Empty>}
      </div>
      <div className="stack">
        <strong>{say("最近盘点任务", "Recent stocktakes")}</strong>
        <Table headers={[say("盘点单 / 快照时间", "Stocktake / snapshot"),say("范围 / 发起人", "Scope / started by"),say("实物 / 差异", "Items / discrepancies"),say("状态", "Status")]} rows={rows.map(st=>[
          <div className="cell-stack" key="id"><Link href={"/wh/stocktakes/"+encodeURIComponent(st.id)}>{say("盘点","Stocktake")} #{st.id.slice(0,8)}</Link><small>{displayTime(st.snapshot_at)}</small></div>,
          <div className="cell-stack" key="scope"><span>{zoneLabels[st.scope?.zone]??say("指定范围","Selected scope")} · {st.scope?.location_ids?.length??0} {say("个库位","bins")}</span><small>{st.operator_name}</small>{st.scope?.note&&<small>{st.scope.note}</small>}</div>,
          say(`${st.items.length} 件 / ${st.original_discrepancy_count} 件`, `${st.items.length} item(s) / ${st.original_discrepancy_count}`),
          <Tag key="state">{statusLabel(st.state)}</Tag>,
        ])} empty={say("尚无盘点任务。", "No stocktakes yet.")}/>
      </div>
    </div>
  </Panel>;
  if(!active) return null;
  return <Panel title={say("盘点快照与扫码作业", "Stocktake snapshot and scans")}>
        <div className="stack">
          <div className="row" style={{justifyContent:"space-between"}}>
            <div>
              <strong className="code">{say("盘点","Stocktake")} #{active.id.slice(0,8)}</strong> · <Tag>{statusLabel(active.state)}</Tag> · {say("发起人","Started by")} {active.operator_name??"—"}{active.approved_by_name?say(` · 审批人 ${active.approved_by_name}`, ` · Approved by ${active.approved_by_name}`):""}
              <p className="muted">
                {say("快照时间","Snapshot")}: {displayTime(active.snapshot_at)} · {say("总数","Total")} {activeItems.length}
                {" / "}{say("当前相符","Matched")} {activeItems.filter(i=>i.state==="matched").length}
                {" / "}{say("原始发现差异","Original discrepancies")} {active.original_discrepancy_count??activeItems.filter(i=>i.state==="investigating"||i.state==="adjusted"||Boolean(i.adjustment_id)).length}
                {" / "}{say("已批准调账","Approved adjustments")} {active.approved_adjustment_count??activeItems.filter(i=>i.state==="adjusted"||Boolean(i.approved_by)).length}
                {" / "}{say("未决冻结","On hold")} {frozen}
                {active.state==="in_progress"&&say(` / 待扫码或重盘 ${pending}`, ` / To scan or recount: ${pending}`)}
              </p>
            </div>
            <Action run={async()=>reload()}>{say("刷新盘点快照", "Refresh snapshot")}</Action>
          </div>
          <p>{zoneLabels[active.scope?.zone]??say("指定范围","Selected scope")} · {active.scope?.location_ids?.length??0} {say("个库位","bins")}{active.scope?.note&&` · ${active.scope.note}`}</p>
          {active.recount_reason&&<div className="notice">{say("上次退回原因：", "Last recount reason: ")}{active.recount_reason}</div>}
          {active.approval_reason&&<p>{say("复核结论：", "Review decision: ")}{active.approval_reason}</p>}
          {(active.state==="in_progress"||(active.state==="submitted"&&investigating>0))&&canCreateOrScan&&<Form key={active.state} label={active.state==="submitted"?say("登记寻回并保留复核", "Record recovery and keep review open"):say("录入盘点结果", "Record count")} run={async f=>{
            const raw=text(f,"item_code");
            const loc=text(f,"actual_location");
            await request(`/staff/stocktakes/${active.id}/scan`,"POST",{
              ...(raw.length===36?{item_id:raw}:{item_code:raw}),
              status:text(f,"status"),
              ...(loc?{actual_location:loc}:{}),
              note:text(f,"note"),
            });
            reload();
          }}>
            <div className="grid two">
              <Field label={say("扫码或输入实物编号", "Scan or enter an item code")} name="item_code"/>
              <Select label={say("盘点结果", "Count result")} name="status" choices={active.state==="submitted"?[{id:"found",label:say("寻回解冻", "Recovered in original bin")}]:[
                {id:"matched",label:say("账实相符", "Matched")},
                {id:"missing",label:say("缺失冻结", "Missing: place on hold")},
                {id:"relocated",label:say("错位", "Found in another bin")},
                {id:"found",label:say("寻回解冻", "Recovered in original bin")},
              ]}/>
            </div>
            <div className="grid two">
              <Field label={say("实盘库位码（错位、重盘核对或原位寻回时必填）", "Actual bin (required for relocation, recount or recovery)")} name="actual_location" required={active.state==="submitted"}/>
              <Field label={say("差异说明", "Discrepancy notes")} name="note" required={false}/>
            </div>
          </Form>}
          {active.state==="in_progress"&&canCreateOrScan&&<Form label={say("提交盘点结果（有差异自动转主管复核）", "Submit count for review if discrepancies remain")} submitDisabled={pending>0} run={async f=>{
            await request(`/staff/stocktakes/${active.id}/submit`,"POST",{reason:text(f,"reason")});
            reload();
          }}>
            {pending>0?<div className="notice">{say(`仍有 ${pending} 件待扫码或重盘，核对后方可提交。`,`Items to scan or recount before submission: ${pending}.`)}</div>:
              investigating>0?<Field label={say("差异原因与复核依据", "Reason and supporting evidence")} name="reason"/>:<p>{say("无未决差异，提交后将归档。", "No discrepancies remain. Submitting will archive this count.")}</p>}
          </Form>}
          {active.state==="submitted"&&(
            canApproveStocktake?(
              isSelfOperator
                ?<div className="notice">{say("你参与了发起、提交或差异申请，须由另一名有权限的主管独立复核。", "You started, submitted or requested an adjustment to this count. Another authorized supervisor must review it.")}</div>
                :<div className="card">
                  <strong>{say("主管独立复核差异", "Independent discrepancy review")}</strong>
                  <Form label={say("提交复核结论", "Submit decision")} run={async f=>{
                    await request(`/staff/stocktakes/${active.id}/approve`,"POST",{
                      decision:text(f,"decision"),
                      reason:text(f,"reason"),
                    });
                    reload();
                  }}>
                    <Select label={say("复核决定", "Review decision")} name="decision" value="approve" choices={[
                      {id:"approve",label:say("批准库存位置/盘点调整", "Approve inventory adjustments")},
                      {id:"recount",label:say("退回重盘", "Return for recount")},
                    ]}/>
                    <Field label={say("复核结论与处理说明", "Decision and reasons")} name="reason"/>
                  </Form>
                </div>
            ):<div className="notice">{say("盘点已提交，等待仓库主管独立复核批准。", "Submitted. An independent supervisor must review this count.")}</div>
          )}
          <Table headers={[say("实物编号", "Item code"),say("客户 / 订单", "Customer / order"),say("品名 / 款号", "Product / style"),say("快照库位", "Snapshot bin"),say("实盘 / 调整库位", "Counted / adjusted bin"),say("盘点与调账留痕", "Count and adjustments"),say("依据说明", "Supporting notes")]} rows={activeItems.map((it:Row)=>[
            <Link key="ic" className="code" href={`/wh/samples/${encodeURIComponent(it.item_code)}`}>{it.item_code}</Link>,
            <div key="co" className="cell-stack">
              <span className="code">{it.receiving_code??"—"}</span>
              {it.order_no&&<small className="code">{it.order_no}</small>}
            </div>,
            <div key="pn" className="cell-stack">
              <span>{it.product_name??"—"}</span>
              {it.sample_code&&<small className="code">{it.sample_code}</small>}
            </div>,
            <span key="ex" className="code">{it.expected_location_code??"—"}</span>,
            <div key="ac" className="cell-stack">
              <span className="code">{it.actual_location_code??(it.state==="adjusted"?say("确认缺失（未在库）", "Confirmed missing"):"—")}</span>
              {it.live_location_code&&<small className="muted">{say("现库位","Current bin")} {it.live_location_code}</small>}
            </div>,
            <div key="st" className="cell-stack">
              <Tag tone={it.state==="investigating"?"red":it.state==="adjusted"||(active.state==="in_progress"&&needsScan(it))?"yellow":"green"}>
                {it.state==="adjusted"?say("已批准差异调账", "Adjustment approved"):it.state==="investigating"?say("差异冻结调查中", "On hold for investigation"):it.state==="pending"?say("待扫码", "Awaiting scan"):active.state==="in_progress"&&needsScan(it)?(it.adjustment_id?say("冻结中，待重盘", "On hold for recount"):say("请按现库位重盘", "Recount at current bin")):say("账实相符","Matched")}
              </Tag>
              {it.approved_by_name&&<small className="muted">{say("审批","Approved by")}: {it.approved_by_name}</small>}
            </div>,
            <div key="evidence" className="cell-stack">
              {it.adjustment_reason&&<span>{it.adjustment_reason}</span>}
              {Array.isArray(it.evidence)&&it.evidence.map((e:Row,n:number)=><small key={n}>
                {displayTime(e.at)} · {entryLabels[e.event??e.status]??say("盘点记录", "Count record")}{e.note&&` · ${e.note}`}
              </small>)}
              {!it.adjustment_reason&&!it.evidence?.length&&"—"}
            </div>,
          ])} empty={say("该盘点范围下无在库实物。", "No items were in stock for this scope.")}/>
        </div>
  </Panel>;
}
