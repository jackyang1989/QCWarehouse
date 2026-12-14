"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { AccessDenialBoundary, Action, checked, CodeButton, DateInput, DefectAnnotator, type DefectAnnotation, Empty, ErrorBlock, Field, FileInput, Form, MediaButton, ModalDrawer, Panel, Photo, request, RequestError, Select, StaffObjectDrawer, type StaffObjectTarget, stamp, Table, Tag, text, upload, useLoad, usd, type Row } from "./ui";
import { switchDemoPortal } from "./chrome";
import { InspectionReportActions } from "./report-facts-panel";
import { useLocale } from "./i18n-client";
import { t } from "../packages/core/i18n/messages";
import { ParcelUnpackControls } from "./warehouse-receiving";
import { staffAccess } from "../packages/core/staff-access";
import { staffTabs } from "../packages/core/portal-routes";
import {
  AdminTabs,
  BizTag,
  CopyId,
  EmptyState,
  Money,
  ROLE_ZH,
  roleLabel,
  StatusBanner,
  SYNC_STATE_ZH,
  TRACKING_ALERT_KIND_ZH,
  trackingAlertKindLabel,
  TRANSPORT_STATE_ZH,
} from "./admin-labels";
import { AdminFinanceAnalytics, AdminPaymentsWorkbench, AdminRefundsWorkbench } from "./admin-finance";
import { AdminOrdersWorkbench } from "./admin-orders";
import { AdminDispositionsWorkbench, AdminIncidentsWorkbench, AdminOverviewDashboard } from "./admin-operations";
import { BilingualEntityPanel } from "./bilingual-editor";
import { CategoryLocalizationDesk } from "./category-localization";
import { OperationNoteList, OperationNotes } from "./operation-notes";
import { operationNoteLimit } from "../packages/core/order-note-limits";
import { OpeningDesk } from "./admin/setup/desk";
import { AdminGoldenDesk } from "./admin-golden-desk";
import { FacilityAdministration } from "./admin-facilities";
import { RegionAdministration, RegionPicker } from "./admin-region-desk";
import { StaffAdministration } from "./admin-staff-desk";
import { AdminPrivacyDesk } from "./admin-privacy-desk";
import { WaybillCorrection } from "./waybill-correction";
import { GlobalConfigInventoryDesk } from "./admin-config-inventory";

function generateRandomSampleCode():string {
  const buf=new Uint32Array(1);
  crypto.getRandomValues(buf);
  return `S${10000+(buf[0]!%90000)}`;
}

const LABELS:Record<string,[string,string]>={
  READY:["待领取","Ready"],IN_PROGRESS:["检查中","In progress"],SUBMITTED:["已提交","Submitted"],submitted:["待复核","Submitted"],qa_approved:["生成 PDF","QA approved"],pending:["待查询","Pending"],
  checked_in:["已实收","Checked in"],received:["待识别","Received"],stored:["已在库","Stored"],unmatched:["待认领","Unclaimed"],confirmed:["待报价","Confirmed"],quoted:["待付款","Quoted"],paid:["已付款","Paid"],packed:["已装箱","Packed"],shipped:["已交接","Shipped"],
  delivered:["快递已签收","Delivered"],outbound:["已出库","Outbound"],returned:["已退回仓库","Returned"],unknown:["未知","Unknown"],active:["跟踪中","Tracking"],in_transit:["在途","In transit"],exception:["异常","Exception"],
  delayed:["同步延迟","Delayed"],needs_carrier:["待补承运商","Carrier needed"],needs_verification:["待验证","Verification needed"],not_supported:["不支持自动跟踪","Unsupported"],picked_up:["已揽件","Picked up"],
  out_for_delivery:["派送中","Out for delivery"],returning:["退回途中","Returning"],forwarded:["已转寄","Forwarded"],
  approved:["已审批，待渠道确认","Approved"],succeeded:["渠道已确认","Succeeded"],failed:["渠道失败","Failed"],processing:["处理中","Processing"],partially_refunded:["部分退款","Partially refunded"],
  draft:["草稿","Draft"],awaiting_payment:["待支付","Awaiting payment"],awaiting_samples:["待收货","Awaiting samples"],samples_ready:["样品已齐备","Samples ready"],queued:["待质检","Queued"],inspecting:["质检中","Inspecting"],
  qa_review:["复核中","QA review"],report_ready:["报告已发布","Report ready"],action_pending:["待处置","Action pending"],cancelled:["已取消","Cancelled"],closed:["已关闭","Closed"],on_hold:["暂停","On hold"],
  return_to_seller:["退商家","Return to seller"],to_forwarder:["寄集运仓","Forwarder"],to_domestic_address:["国内转寄","Domestic forward"],identified:["已识别","Identified"],
  in_inspection:["检中","Inspecting"],inspected:["已检","Inspected"],quarantined:["已隔离","Quarantined"],disposed:["已销毁/处理","Disposed"],handed_over:["已交接承运商","Handed over"],
  intact:["外箱完好","Intact"],crushed:["外箱压扁变形","Crushed"],torn:["外箱破损开裂","Torn"],wet:["外箱水渍受潮","Wet"],
};
const label=(s:string,locale="zh-CN")=>{
  const pair=LABELS[s];
  return pair?(locale==="zh-CN"?pair[0]:pair[1]):s;
};
const LOGISTICS_ERRORS:Record<string,[string,string]>={
  KUAIDI100_RATE_LIMITED:["快递100接口限频（稍后自动重试）","Kuaidi100 rate limited (auto-retrying)"],
  RATE_LIMITED:["承运商查询限频（稍后重试）","Carrier query rate limited (retry later)"],
  PHONE_REQUIRED:["需补充寄/收件人手机号后4位验证","Last 4 digits of phone required for verification"],
  TRACKING_VERIFICATION_REQUIRED:["需手机号后4位验证运单","Phone last-4 tracking verification required"],
  INVALID_TRACKING:["运单号格式或承运商不匹配","Waybill format or carrier mismatch"],
  UNSUPPORTED_CARRIER:["暂不支持该承运商自动轨迹","Automatic tracking unsupported for this carrier"],
  PROVIDER_TIMEOUT:["承运商接口请求超时","Carrier API request timed out"],
  NETWORK_ERROR:["网络通信中断","Network connection interrupted"],
};
function formatLogisticsError(code?:string|null,locale="zh-CN") {
  if(!code) return "—";
  const pair=LOGISTICS_ERRORS[code];
  return pair?(locale==="zh-CN"?pair[0]:pair[1]):code;
}
const options=(rows:Row[],name="code")=>rows.map(r=>({id:r.id,label:String(r[name])}));
// An asynchronous label/receipt response belongs to the package that launched
// it, not the package the warehouse operator happens to have open afterward.
function useCurrentPackageResult<T>(packageId:string) {
  const [entry,setEntry]=useState<{packageId:string;value:T}>();
  const currentId=useRef(packageId);
  useEffect(()=>{currentId.current=packageId;},[packageId]);
  return [
    entry?.packageId===packageId?entry.value:undefined,
    (value:T|undefined)=>{
      if(currentId.current!==packageId)return;
      setEntry(value===undefined?undefined:{packageId,value});
    }
  ] as const;
}
export function WarehouseDesk({path,actor,demo=false}:{path:string;actor:Row;demo?:boolean}) {
  const {locale}=useLocale();
  const copy=(en:string,zh:string)=>locale==="zh-CN"?zh:en;
  const {data,error,reload}=useLoad("/staff/desk"),carriers=useLoad("/carriers");
  const [lookupRecord,setLookup]=useState<{tracking:string;carrier:string;result:Row;context?:Row}>();
  const [receiving,setReceiving]=useState(false);
  const [packageId,setPackageId]=useState("");
  const [intakeTracking,setIntakeTracking]=useState("");
  const [pkgItemSearch,setPkgItemSearch]=useState("");
  const [pkgItemPage,setPkgItemPage]=useState(1);
  const [declSearch,setDeclSearch]=useState("");
  const [declPage,setDeclPage]=useState(1);
  const [pkgSearch,setPkgSearch]=useState("");
  const [pkgTab,setPkgTab]=useState<"all"|"unpacked"|"unmatched"|"quarantined"|"checked_in">("all");
  const [pkgPage,setPkgPage]=useState(1);
  const [sampleSearch,setSampleSearch]=useState("");
  const [sampleTab,setSampleTab]=useState<"all"|"pending"|"identified"|"mismatch">("all");
  const [samplePage,setSamplePage]=useState(1);
  const [queueSearch,setQueueSearch]=useState("");
  const [queueFilter,setQueueFilter]=useState<"all"|"mine"|"unclaimed"|"others"|"returned"|"overdue"|"blocked"|"SUBMITTED">("all");
  const [batchPrintResult,setBatchPrintResult]=useCurrentPackageResult<{print_id:string;pdf_url:string;preview_png_url:string;codes:string[]}>(packageId);
  const [batchVerifyResult,setBatchVerifyResult]=useCurrentPackageResult<{verified:boolean;verified_count:number}>(packageId);
  const [discrepancyResult,setDiscrepancyResult]=useCurrentPackageResult<Row>(packageId);
  const [savedOpenPhotoMessage,setOpenPhotoMessage]=useCurrentPackageResult<string>(packageId);
  const openPhotoMessage=savedOpenPhotoMessage??"";
  const [lookupError,setLookupError]=useState<string>("");
  const [intakeWriteDenied,setIntakeWriteDenied]=useState(false);
  const atIntake=path.split("/")[2]==="intake";
  const packageDetail=useLoad(packageId?"/staff/packages/"+packageId:null,{clearOnDenied:true});
  const selectedPackage=!packageDetail.denied&&packageDetail.data?.parcel.id===packageId?packageDetail.data:undefined;
  const lookup=packageDetail.denied?undefined:lookupRecord;
  const [itemCode,setItemCode]=useState("");
  const [drawer,setDrawer]=useState<StaffObjectTarget|null>(null);
  const itemDetail=useLoad(itemCode?"/staff/items/by-code?"+new URLSearchParams({code:itemCode}):null,{clearOnDenied:true});
  const sameItemCode=(value:string)=>value.trim().toUpperCase().replaceAll("-","");
  const deniedSelectedPackageItem=itemDetail.denied && Boolean(itemCode) &&
    Boolean(selectedPackage?.items?.some((entry:Row)=>typeof entry.code==="string"&&
      sameItemCode(entry.code)===sameItemCode(itemCode)));
  const autoLookupRef=useRef<string>("");
  const lookupSequence=useRef(0);
  const packageWritesBlocked=packageDetail.refreshing||!!packageDetail.error;
  const itemWritesBlocked=itemDetail.refreshing||!!itemDetail.error||(Boolean(packageId)&&packageWritesBlocked);

  useEffect(()=>{
    setBatchPrintResult(undefined);
    setBatchVerifyResult(undefined);
    setDiscrepancyResult(undefined);
    setOpenPhotoMessage("");
    if(packageDetail.denied) {
      setLookup(undefined);
      setDrawer(null);
    }
  },[packageId,packageDetail.denied]);
  useEffect(()=>{
    if(itemDetail.denied)setDrawer(null);
  },[itemDetail.denied]);

  async function runTrackingLookup(rawTracking:string,rawCarrier="",linkedItem="") {
    const tracking=rawTracking.trim();
    const carrier=rawCarrier.trim();
    if(!tracking) return;
    if(!actor.roles.some((r:string)=>["receiver","warehouse_admin"].includes(r))) {
      setLookupError(copy("Current account is read-only supervision: tracking lookup and check-in are restricted to receiver and warehouse_admin.", "当前账号为只读监督角色：运单查询与实物到仓登记仅限收货员（receiver）与仓库主管（warehouse_admin）。"));
      return;
    }
    const sequence=++lookupSequence.current;
    setLookupError("");setLookup(undefined);setPackageId("");setItemCode(linkedItem);setPkgItemPage(1);setDeclPage(1);
    try {
      const result=await request("/staff/intake/lookup","POST",{tracking_no:tracking,...(carrier?{carrier_code:carrier}:{})});
      let context:Row|undefined;
      try {
        context=await request("/staff/intake/context?"+new URLSearchParams({tracking_no:tracking,...(carrier?{carrier_code:carrier}:{})}));
      } catch(err) {
        if(err instanceof RequestError&&(err.status===401||err.status===403)) {
          setIntakeWriteDenied(true);
          return;
        }
      }
      if(sequence!==lookupSequence.current)return;
      setLookup({tracking,carrier,result,context});
      if(result.package_id) setPackageId(result.package_id);
    } catch(err) {
      if(err instanceof RequestError&&(err.status===401||err.status===403)) {
        setIntakeWriteDenied(true);
        return;
      }
      if(sequence===lookupSequence.current)setLookupError(err instanceof Error?err.message:copy("Waybill lookup failed. Check permissions or tracking number and try again.", "运单查询失败，请核对权限或运单号后重试。"));
    }
  }

  useEffect(()=>{
    if(path!=="/wh/intake")return;
    const params=new URLSearchParams(location.search);
    const qpPkg=params.get("package")??"";
    const qpItem=params.get("item")??"";
    const qpTracking=(params.get("tracking")??"").trim();
    setPackageId(qpPkg);
    setItemCode(qpItem);
    setIntakeTracking(qpTracking);
    if(qpTracking && autoLookupRef.current!==qpTracking) {
      autoLookupRef.current=qpTracking;
      void runTrackingLookup(qpTracking,"",qpItem);
    }
  },[path]);

  const itemAccessDenied=itemDetail.errorCause instanceof RequestError&&
    (itemDetail.errorCause.status===401||itemDetail.errorCause.status===403);
  if(atIntake&&(intakeWriteDenied||packageDetail.denied||itemAccessDenied||deniedSelectedPackageItem))return (
    <Panel title={copy("Receiving access needs verification","需重新核验收货权限")}>
      <p role="alert">{copy("The package or item can no longer be used in this session. Reopen Receiving to verify your current access.",
        "当前会话不能继续查看或操作该包裹或实物。请重新打开收货台核验当前权限。")}</p>
      <a className="button" href="/wh/intake">{copy("Reopen Receiving","重新打开收货台")}</a>
    </Panel>
  );
  if(error)return <ErrorBlock error={error}/>;
  if(!data)return <p>{copy("Loading workbench…","正在加载工作台…")}</p>;
  const availableLinks=staffTabs("warehouse",actor.roles,undefined,locale);
  const canReceive=actor.roles.some((r:string)=>["receiver","warehouse_admin","super_admin"].includes(r));
  const canIntakeWrite=actor.roles.some((r:string)=>["receiver","warehouse_admin"].includes(r));
  const canPrintLabels=actor.roles.some((r:string)=>["receiver","warehouse_admin","super_admin"].includes(r));
  const canInspect=actor.roles.includes("inspector");
  const canViewTasks=actor.roles.some((r:string)=>["inspector","reviewer","warehouse_admin","super_admin"].includes(r));
  const canReview=actor.roles.some((r:string)=>["reviewer","warehouse_admin","super_admin"].includes(r));
  const canReviewWrite=actor.roles.includes("reviewer");
  const canShip=actor.roles.some((r:string)=>["warehouse_admin","super_admin"].includes(r));
  const canShipWrite=actor.roles.includes("warehouse_admin");
  const item=itemDetail.data?.item;
  const selectItem=(code:string)=>{setItemCode(code);itemDetail.reload();};
  const locations=options(data.locations);
  const carrierOptions=(carriers.data?.carriers??[]).map((c:Row)=>({id:c.code,label:locale==="zh-CN"?(c.labels["zh-CN"]??c.labels.en):(c.labels.en??c.labels["zh-CN"])}));
  const current=path==="/wh/queue"?"inspection":path.split("/")[2]??"overview";
  const qLower=queueSearch.trim().toLowerCase();
  const filteredTasks=(data.tasks??[]).filter((t:Row)=>{
    if(queueFilter==="mine"&&t.assignee_id!==actor.id) return false;
    if(queueFilter==="unclaimed"&&(t.assignee_id||t.state!=="READY"||t.blocked)) return false;
    if(queueFilter==="blocked"&&!t.blocked) return false;
    if(queueFilter==="others"&&(!t.assignee_id||t.assignee_id===actor.id)) return false;
    if(queueFilter==="returned"&&!t.returned_reason) return false;
    if(queueFilter==="overdue"&&!t.sla_overdue) return false;
    if(queueFilter==="SUBMITTED"&&t.state!=="SUBMITTED") return false;
    if(!qLower) return true;
    const df=t.declared_fields??{};
    return [t.public_no,t.item_code,t.receiving_code,t.assignee_name,df.name,df.sku_code,df.sample_code,t.location_code,t.warehouse_code,
      t.batch_code,t.package_code,t.service,t.title?.["zh-CN"],t.title?.en,t.category_labels?.["zh-CN"],t.category_labels?.en,...(t.compiled_modules??[])].some(v=>String(v??"").toLowerCase().includes(qLower));
  });
  const groups=Object.values(filteredTasks.reduce((g:Record<string,Row[]>,t:Row)=>{(g[t.order_id]??=[]).push(t);return g;},{})) as Row[][];
  const taskStateLabel=(task:Row)=>task.receiving_review_pending
    ? copy("Awaiting receiving review","待收货复核")
    : task.state==="READY" && task.paid_scope_blocked
    ? (task.paid_video_compilation_pending===true ? copy("Awaiting compilation","待编译") : copy("Scope on hold","待补证"))
    : label(task.state,locale);
  const taskAction=(task:Row)=>{
    const href="/wh/task/"+task.id;
    return <div className="cell-stack" key={task.id}>
      {canInspect&&task.can_claim&&<Action primary sm idempotent onSettled={reload} run={async key=>{
        await request("/staff/inspection-tasks/"+task.id+"/start","POST",{revision:task.revision},key);
        location.assign(href);
      }}>{copy("Claim and start","领取并开始")}</Action>}
      <Link className={"button sm"+(task.can_resume?" primary":"")} href={href}>
        {task.paid_scope_blocked&&!task.paid_video_compilation_pending&&canReview?copy("Review original scope","核对原始范围"):
          task.can_resume?copy("Continue inspection","继续检查"):task.can_claim?copy("View details","查看详情"):copy("Read only","只读查看")}
      </Link>
    </div>;
  };
  const taskStatus=(task:Row)=><div className="cell-stack" key="status">
    {task.assigned_elsewhere&&<small>{copy("Assigned to","已由他人领取：")} {task.assignee_name??copy("another inspector","其他检查员")}</small>}
    {task.returned_reason&&<small className="bad">{copy("QA returned: ","QA退回：")}{task.returned_reason}</small>}
    {task.paused&&<small className="bad">{task.qa_return_handover_required===true
      ? copy("QA return: supervisor reassignment and scan required.","复核退回：待主管重派并扫码接班。")
      : <>{task.dispatch_status==="handover_pending"?copy("Handover pending","交接待接收"):copy("Dispatch unavailable","派工暂停或关闭")}{task.pause_reason&&` · ${task.pause_reason}`}</>}</small>}
    {task.instruction_application_pending && <small className="bad">{copy("Ask a supervisor to apply the approved change before starting.","请主管先绑定已批准的变更，再开检。")}</small>}
    {task.order_blocks?.length>0&&<small className="bad">{copy("Task on hold: ","任务暂停：")}{task.order_blocks.map((reason:string) =>
      reason==="instruction_payment_pending"?copy("Awaiting supplemental payment","等待补款"):reason).join("; ")}</small>}
    {task.paid_scope_blocked&&<small className="bad">{task.paid_video_compilation_pending===true
      ? copy("Awaiting compilation. Ask a warehouse supervisor to verify the workstation and compile the sampling plan.","待编译，请仓管完成合规工位核验和选样编译。")
      : copy("Ask a warehouse supervisor to verify the original purchase.","原购买范围待核实，请仓库主管核对原始凭证。")}</small>}
    {task.blocked&&!task.instruction_application_pending&&!task.paid_scope_blocked&&!task.order_blocks?.length&&!task.paused&&<small>{copy("Order status: ","当前订单状态：")}{label(task.order_state,locale)}</small>}
    {(task.skill_ready===false||task.calibration_ready===false)&&<small className="bad">{copy("Check batch qualifications before on-site work: ","现场开工前须补核批次条件：")}{[task.skill_ready===false?copy("certification","技能资质"):null,task.calibration_ready===false?copy("equipment calibration","设备校准"):null].filter(Boolean).join(" / ")}</small>}
  </div>;
  const deadline=(task:Row)=>{
    if(task.batch_sla_paused_at) return copy("Batch clock paused","批次计时已暂停");
    if(!task.sla_due_at||task.sla_remaining_minutes==null) return copy("No SLA deadline yet","尚未确定 SLA");
    const mins=Math.abs(Number(task.sla_remaining_minutes));
    return <span className={task.sla_overdue?"bad":"muted"}>
      {task.sla_overdue?copy("Overdue ","已超时 "):copy("Time left ","剩余 ")}{Math.floor(mins/60)}h {mins%60}m · {stamp(task.sla_due_at)}
    </span>;
  };
  const heading={
    overview:[copy("Warehouse overview","仓库总览"),copy("View the receiving, inspection and dispatch work assigned to your role.","查看本岗位的收货、质检与出库待办。")],
    intake:[copy("Receiving & Intake","收货入库"),copy("Carrier delivery is not warehouse receipt. Record outer condition, open-box photos, and item codes first.","快递公司签收不等于 QC Warehouse 仓库实收。记录外箱、开箱照片与逐件实物后才能确认。")],
    packages:[copy("Parcel Ledger","包裹详情"),copy("Physical parcels, original waybills, and intake events are recorded separately.","实物包裹与原始运单、入库事务分别保存。")],
    samples:[copy("Sample Identification","样品识别与建档"),copy("Item identity tags and order declarations are managed independently with fast filtering and binding.","客户物件标识与委托明细独立管理，支持快速筛选与核身。")],
    inspection:[copy("Inspection Task Queue","检查任务队列"),copy("Filter tasks by assignee, unclaimed, QA return, and SLA deadline across item and comparison checks.","按本人负责、未领取、QA退回与SLA超时分层派工，逐件检查与样品比较独立。")],
    execute:[copy("Inspection Execution Bench","检查执行工作台"),copy("Record observations, measurements, and mandatory evidence photos under locked templates.","按受控模板录入观察事实、测量值与必拍证据。")],
    sync:[copy("Offline Sync & Conflict Recovery","本地同步与冲突处理"),copy("Offline handheld drafts cannot overwrite newer server-published revisions.","仓库移动设备断网后不能覆盖已发布服务端数据。")],
    dispatch:[copy("Dispatch & Seller Return Queue","出库与退商家待办"),copy("Batches enter handover only once authorization, quote, payment, and item custody all clear.","只有授权、报价、付款和样品可用状态全部满足，才能进入可交接队列。")],
  }[current]??[copy("Warehouse overview","仓库总览"),copy("Custody, evidence, charges, and tracking are recorded as separate facts.","实物、证据、费用与物流是不同的业务事实。")];
  const m=data.metrics??{};
  const intakeMetrics:[string,string,number,string][]=[
    ["/wh/logistics",copy("Awaiting warehouse receipt","签收未实收"),Number(m.delivered_unreceived_count??0),copy("Carrier delivered, awaiting check-in scan","承运商妥投待扫码入库")],
    ["/wh/intake#intake-unpack",copy("Unpacking pending or in progress","待拆包 / 拆包中"),Number(m.unpacked_pending_count??0),copy("Received, full count not yet confirmed","已实收，尚未完成整包清点")],
    ["/wh/packages",copy("Unclaimed parcels","无主待认领"),Number(m.unmatched_parcel_count??0),copy("Missing receiving code or unbound","缺专属收件码或未绑定")],
    ["/wh/samples",copy("Awaiting identification","待核身绑定"),Number(m.pending_id_count??0),copy("In stock pending order / SKU binding","在库待绑定订单/SKU")],
    ["/wh/storage",copy("Samples awaiting storage","待封存留样"),Number(m.pending_reference_count??0),copy(`Awaiting cabinet move / stocktakes (${Number(m.active_stocktakes_count??0)} active)`, `待移入专柜/盘点 (${Number(m.active_stocktakes_count??0)}进行中)`)],
    ["/wh/packages",copy("Quarantined parcels","已隔离异常包"),Number(m.quarantined_packages_count??0),copy("Supervisor or support review needed","待主管或客服介入")],
  ];
  const qcMetrics:[string,string,number,string][]=[
    ...(canViewTasks?[
      ["/wh/inspection",copy("Unclaimed inspections","待领取任务"),Number(m.ready_task_count??0),copy(`${m.in_progress_task_count??0} in progress · ${m.total_active_task_count??0} active`, `在检 ${m.in_progress_task_count??0} · 活跃总计 ${m.total_active_task_count??0}`)] as [string,string,number,string],
      ["/wh/inspection",copy("Returned or overdue","QA 退回 / SLA超时"),Number(m.returned_task_count??0)+Number(m.overdue_task_count??0),copy(`${m.returned_task_count??0} returned · ${m.overdue_task_count??0} overdue`, `退回 ${m.returned_task_count??0} · 超时 ${m.overdue_task_count??0}`)] as [string,string,number,string],
    ]:[]),
    ...(canReview?[
      ["/wh/review",copy("Awaiting QA","待 QA 复核"),Number(m.pending_qa_count??0),copy("Independent review before PDF publish","独立审核后生成客户报告")] as [string,string,number,string],
    ]:[]),
    ...(canShip?[
      ["/wh/dispatch",copy("Dispatch work","待处理出库"),Number(m.actionable_dispatch_count??0),copy("Pending quote, payment, or handover","待报价 / 待付款 / 待打包交接")] as [string,string,number,string],
    ]:[]),
  ];
  const overviewMetrics=[...(canReceive?intakeMetrics:[]),...qcMetrics];
  const activeRoleKey=actor.roles.includes("super_admin")?"admin":actor.roles.includes("reviewer")?"reviewer":actor.roles.includes("inspector")?"inspector":actor.roles.includes("warehouse_admin")?"warehouse":"receiving";
  const todayRows:[ReactNode,ReactNode,ReactNode,ReactNode,ReactNode][]=[
    ...(canReceive?data.packages.slice(0,4).map((parcel:Row):[ReactNode,ReactNode,ReactNode,ReactNode,ReactNode]=>[
      <div className="cell-stack">
        <Link className="code" href={"/wh/packages/"+encodeURIComponent(parcel.code)}>{parcel.code}</Link>
        {parcel.order_numbers?.length>0&&<small className="code">{parcel.order_numbers.join(" / ")}</small>}
      </div>,
      <div className="cell-stack">
        <span className="code">{parcel.receiving_code??copy("Unclaimed parcel","无主包裹")}</span>
        <small className="muted">{copy(`Logged ${parcel.logged_item_count??parcel.received_quantity??0} pc(s)`, `建档 ${parcel.logged_item_count??parcel.received_quantity??0} 件`)} · {parcel.received_by_name??copy("Receiver","收货员")}</small>
      </div>,
      <div className="cell-stack">
        <span className="code">{parcel.tracking_norm??"—"}</span>
        {parcel.sla_due_at&&<small className="muted">{copy("Order SLA","订单SLA")} {stamp(parcel.sla_due_at)}</small>}
      </div>,
      <div className="cell-stack">
        <Tag tone={parcel.state==="unmatched"||parcel.state==="quarantined"?"yellow":"green"}>{label(parcel.state,locale)}</Tag>
        {parcel.outer_condition&&parcel.outer_condition!=="intact"&&<small className="bad">{label(parcel.outer_condition,locale)}</small>}
      </div>,
      <Link className="button sm" href={"/wh/packages/"+encodeURIComponent(parcel.code)}>{canIntakeWrite?copy("Verify & unpack","核对与拆包"):copy("Read only","只读查看")}</Link>,
    ]):[]),
    ...(canViewTasks?data.tasks.slice(0,5).map((task:Row):[ReactNode,ReactNode,ReactNode,ReactNode,ReactNode]=>[
      <div className="cell-stack">
        <Link className="code" href={"/wh/task/"+task.id}>{task.public_no}</Link>
        <small className="code">{task.item_code??copy("Comparison","对比组")}</small>
      </div>,
      <div className="cell-stack">
        <span className="code">{task.receiving_code??"—"} · {task.assignee_name??copy("Unassigned","未指派")}</span>
        <small>{task.declared_fields?.name||task.declared_fields?.sku_code||(locale==="zh-CN"?(task.title?.["zh-CN"]??task.title?.en):(task.title?.en??task.title?.["zh-CN"]))||"—"}</small>
      </div>,
      <div className="cell-stack">
        <span className="code">{task.location_code??"—"}</span>
        {task.sla_overdue?<Tag tone="red">{copy("SLA overdue","SLA 超时")}</Tag>:<small className="muted">SLA {stamp(task.sla_due_at)}</small>}
      </div>,
      <div className="cell-stack">
        <Tag tone={task.returned_reason||(task.order_blocks?.length>0)?"red":task.state==="IN_PROGRESS"?"blue":"yellow"}>{label(task.state,locale)}</Tag>
        {task.returned_reason&&<small className="bad">{copy("QA returned","已退回补正")}</small>}
        {(task.order_blocks?.length??0)>0&&<small className="bad">{copy("Blocked: ","阻塞：")}{task.order_blocks.join("; ")}</small>}
      </div>,
      taskAction(task),
    ]):[]),
    ...(canReview?data.reports.slice(0,3).map((rep:Row):[ReactNode,ReactNode,ReactNode,ReactNode,ReactNode]=>[
      <div className="cell-stack">
        <Link className="code" href={"/wh/review/"+rep.id}>{rep.public_no}</Link>
        <small className="code">v{rep.version}{rep.item_codes?.length?` · ${rep.item_codes.slice(0,2).join(",")}`:""}</small>
      </div>,
      <div className="cell-stack">
        <span className="code">{rep.receiving_code??"—"}</span>
        <small>{(locale==="zh-CN"?(rep.service_title?.["zh-CN"]??rep.service_title?.en):(rep.service_title?.en??rep.service_title?.["zh-CN"]))??"—"}</small>
      </div>,
      <div className="cell-stack">
        <span className="small">{rep.created_by_name??"—"} · {stamp(rep.submitted_at)}</span>
        {rep.sla_due_at&&<small className="muted">SLA {stamp(rep.sla_due_at)}</small>}
      </div>,
      <Tag tone="yellow">{label(rep.state,locale)}</Tag>,
      <Link className={"button sm"+(canReviewWrite?" primary":"")} href={"/wh/review/"+rep.id}>{canReviewWrite?copy("Independent review","独立复核"):copy("Read-only oversight","只读监督")}</Link>,
    ]):[]),
  ];

  const groupedSkuRows=(selectedPackage?.intake_context?.orders??[]).flatMap((ord:Row)=>
    (ord.expected_lines_summary?.lines_breakdown??[]).map((line:Row)=>({
      order_public_no:ord.public_no,
      reconciliation_status:ord.expected_lines_summary?.reconciliation_status,
      ...line,
    }))
  );
  const declaredItems:Row[]=selectedPackage?.intake_context?.declared_items??[];
  const declLower=declSearch.trim().toLowerCase();
  const filteredDeclared=declaredItems.filter((di:Row)=>!declLower||[di.order_public_no,di.sample_code,di.color,di.size,di.supplier_alias,di.bound_item_code,di.declared_tracking_no].some(v=>String(v??"").toLowerCase().includes(declLower)));
  const DECL_PER_PAGE=15;
  const declTotalPages=Math.max(1,Math.ceil(filteredDeclared.length/DECL_PER_PAGE));
  const safeDeclPage=Math.min(declPage,declTotalPages);
  const declSlice=filteredDeclared.slice((safeDeclPage-1)*DECL_PER_PAGE,safeDeclPage*DECL_PER_PAGE);

  const selPkgItems:Row[]=selectedPackage?.items??[];
  const pkgItemLower=pkgItemSearch.trim().toLowerCase();
  const filteredPkgItems=selPkgItems.filter((i:Row)=>!pkgItemLower||[i.code,i.location,i.custody_state,i.inspection_stage].some(v=>String(v??"").toLowerCase().includes(pkgItemLower)));
  const PKG_ITEM_PER_PAGE=15;
  const pkgItemTotalPages=Math.max(1,Math.ceil(filteredPkgItems.length/PKG_ITEM_PER_PAGE));
  const safePkgItemPage=Math.min(pkgItemPage,pkgItemTotalPages);
  const pkgItemSlice=filteredPkgItems.slice((safePkgItemPage-1)*PKG_ITEM_PER_PAGE,safePkgItemPage*PKG_ITEM_PER_PAGE);

  const pkgQuery=pkgSearch.trim().toLowerCase();
  const filteredPackages=(data.packages??[]).filter((p:Row)=>{
    if(pkgTab==="unpacked" && (!["checked_in","unmatched"].includes(p.state) || !["pending","in_progress"].includes(p.unpack_status))) return false;
    if(pkgTab==="unmatched" && p.state!=="unmatched") return false;
    if(pkgTab==="quarantined" && p.state!=="quarantined") return false;
    if(pkgTab==="checked_in" && p.state!=="checked_in") return false;
    if(!pkgQuery) return true;
    return [p.code,p.tracking_norm,p.receiving_code,...(p.order_numbers??[])].some(v=>String(v??"").toLowerCase().includes(pkgQuery));
  });
  const PKG_PER_PAGE=15;
  const pkgTotalPages=Math.max(1,Math.ceil(filteredPackages.length/PKG_PER_PAGE));
  const safePkgPage=Math.min(pkgPage,pkgTotalPages);
  const pkgSlice=filteredPackages.slice((safePkgPage-1)*PKG_PER_PAGE,safePkgPage*PKG_PER_PAGE);

  const smpQuery=sampleSearch.trim().toLowerCase();
  const filteredSamples=(data.items??[]).filter((it:Row)=>{
    if(sampleTab==="pending" && it.identity_state!=="pending") return false;
    if(sampleTab==="identified" && it.identity_state!=="identified") return false;
    if(sampleTab==="mismatch" && it.identity_state!=="mismatch") return false;
    if(!smpQuery) return true;
    const df=it.declared_fields??{};
    return [it.code,it.package_code,it.receiving_code,it.order_no,it.location,df.name,df.sku_code,df.sample_code].some(v=>String(v??"").toLowerCase().includes(smpQuery));
  });
  const SMP_PER_PAGE=20;
  const smpTotalPages=Math.max(1,Math.ceil(filteredSamples.length/SMP_PER_PAGE));
  const safeSmpPage=Math.min(samplePage,smpTotalPages);
  const smpSlice=filteredSamples.slice((safeSmpPage-1)*SMP_PER_PAGE,safeSmpPage*SMP_PER_PAGE);

  return <AccessDenialBoundary onDenied={atIntake?()=>setIntakeWriteDenied(true):undefined}><div className="page-head row"><div><h1>{heading[0]}</h1><p className="muted">{heading[1]}</p></div>
    {current==="overview"&&<div className="head-actions">
      <Link className="button primary" href="/wh/scan">{copy("Scanner","扫码工作台")}</Link>
      {canIntakeWrite?<Link className="button" href="/wh/intake">{copy("Receiving","收货入库")}</Link>:canReceive&&<Link className="button" href="/wh/packages">{copy("Parcels","包裹台账")}</Link>}
      {canViewTasks&&<Link className="button" href="/wh/inspection">{canInspect?copy("Inspection queue","检查队列"):copy("Inspection oversight","质检监督")}</Link>}
      {canReview&&<Link className="button" href="/wh/review">{canReviewWrite?copy("QA review","QA 复核"):copy("Review oversight","复核监督")}</Link>}
      {canShip&&<Link className="button" href="/wh/dispatch">{canShipWrite?copy("Dispatch","出库交接"):copy("Dispatch oversight","出库监督")}</Link>}
    </div>}
  </div>
    {demo&&<div className="row flexwrap" role="region" aria-label={copy("Demo employee role switch","演示员工角色切换")} style={{marginBottom:16,justifyContent:"flex-start",gap:10}}>
      <span className="label-inline">{copy("Demo employee role","演示员工角色")}</span>
      <select
        className="input"
        style={{width:170}}
        aria-label={copy("Demo employee role","演示员工角色")}
        value={activeRoleKey}
        onChange={e=>{
          const map:Record<string,[string,string]>={
            receiving:["receiving@qcw.test","/wh"],
            inspector:["inspector@qcw.test","/wh"],
            reviewer:["reviewer@qcw.test","/wh"],
            warehouse:["receiving@qcw.test","/wh"],
            admin:["admin@qcw.test","/wh"],
          };
          const [email,dest]=map[e.target.value]??["admin@qcw.test","/wh"];
          void switchDemoPortal(dest,email);
        }}
      >
        <option value="receiving">{copy("Receiver","收货员")}</option>
        <option value="inspector">{copy("Inspector","检查员")}</option>
        <option value="reviewer">{copy("Reviewer","复核员")}</option>
        <option value="warehouse">{copy("Warehouse","仓管")}</option>
        <option value="admin">{copy("Super admin","超级管理员")}</option>
      </select>
      <Tag tone="yellow">{copy("Changes the demo employee session","本地演示切换服务端员工会话")}</Tag>
    </div>}
    {current==="overview"&&<>
      <div className="stats" aria-label={copy("Warehouse workload","仓库作业摘要")}>{overviewMetrics.map(([href,title,value,detail])=>
        <Link className="stat" href={href} key={title}><span className="label">{title}</span><strong className="value">{value}</strong><small className="detail">{detail}</small></Link>)}</div>
      <div className="grid cols2">
        <Panel title={copy("Today’s work for your role","本岗位今日作业队列")}>
          <Table headers={locale==="zh-CN"?["对象 / 订单","客户 / 责任人","运单 / 库位 / SLA","状态 / 阻塞","下一步"]:["Object / order","Customer / assignee","Tracking / location / SLA","Status","Next action"]} rows={todayRows} empty={copy("There is no pending work for this role.","本岗位当前暂无待处理作业。")}/>
        </Panel>
        <Panel title={copy("Warehouse 5-Lane Command Deck","仓库五线作业控制台")} subtitle={copy("Authoritative workbenches grouped by floor workflow and role permissions.","按到货、质检、仓储、打包及移动交班五大业务线直达授权工作台。")}>
          <div className="stack-sm">
            {[
              {
                key: "intake",
                title: copy("1. Receiving & Identification", "1. 收货与核身入库"),
                badge: canReceive ? `${Number(m.delivered_unreceived_count ?? 0)} / ${Number(m.unpacked_pending_count ?? 0)}` : "",
                paths: ["/wh/receiving", "/wh/identify", "/wh/intake", "/wh/packages", "/wh/samples"],
              },
              {
                key: "qc",
                title: copy("2. Inspection, Capture & QA Review", "2. 质检、联动拍摄与 QA 复核"),
                badge: canViewTasks ? `${Number(m.ready_task_count ?? 0)} / ${Number(m.pending_qa_count ?? 0)}` : "",
                paths: ["/wh/inspection", "/wh/execute", "/wh/compare", "/wh/sync", "/wh/review"],
              },
              {
                key: "storage",
                title: copy("3. Putaway, Stocktakes & Golden Vault", "3. 上架库位、盘点与确认样"),
                badge: canReceive ? `${Number(m.pending_reference_count ?? 0)} / ${Number(m.active_stocktakes_count ?? 0)}` : "",
                paths: ["/wh/putaway", "/wh/storage", "/wh/stocktakes"],
              },
              {
                key: "dispatch",
                title: copy("4. Packing, Dispatch & Logistics", "4. 拣货打包、发运与物流监控"),
                badge: canShip ? String(Number(m.actionable_dispatch_count ?? 0)) : "",
                paths: ["/wh/packing", "/wh/dispatch", "/wh/dispatch-desk", "/wh/logistics"],
              },
              {
                key: "mobile",
                title: copy("5. Mobile Floor, Scan & Shift Handover", "5. 移动终端、扫码与交接班"),
                badge: "",
                paths: ["/wh/scan", "/wh/mobile-capture", "/wh/shift-handover", "/wh/notifications"],
              },
            ].map((lane) => {
              const laneLinks = availableLinks.filter(([href]) => lane.paths.includes(href));
              if (laneLinks.length === 0 && !(lane.key === "mobile" && canViewTasks)) return null;
              return (
                <div key={lane.key} className="panel" style={{ padding: 10 }}>
                  <div className="row between" style={{ marginBottom: 6, alignItems: "center", gap: 6 }}>
                    <strong className="small">{lane.title}</strong>
                    {lane.badge && <Tag tone="blue">{lane.badge}</Tag>}
                  </div>
                  <div className="actions">
                    {laneLinks.map(([href, name]) => (
                      <Link className="button sm" key={href} href={href}>{name}</Link>
                    ))}
                    {lane.key === "mobile" && canViewTasks && (
                      <Link className="button sm" href="/wh/camera">{copy("Wireless Camera Station", "无线摄影终端")}</Link>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </Panel>
      </div>
    </>}
    {current==="intake"&&canReceive&&<>
      <ol className="intake-stages" aria-label={copy("Receiving steps","收货步骤")}>
        <li><a href="#intake-waybill"><span>01</span>{copy("Waybill & outer box","核对运单与外箱")}</a></li>
        <li><a href="#intake-unpack"><span>02</span>{copy("Unpack photos & labels","开箱照 · 建档与标签")}</a></li>
        <li><a href="#item-intake"><span>03</span>{copy("Identity & order binding","核对身份与委托")}</a></li>
      </ol>
      {(data.delivered_unreceived?.length??0)>0&&<div className="notice" style={{marginBottom:12}}>
        <strong>{copy(`Carrier delivered, awaiting check-in scan (${data.delivered_unreceived.length}):`, `承运商已签收、仓库尚未实收登记 (${data.delivered_unreceived.length})：`)}</strong>
        <div className="actions" style={{marginTop:6,flexWrap:"wrap"}}>
          {data.delivered_unreceived.map((du:Row)=><button key={du.id} type="button" className="button sm" onClick={()=>{setIntakeTracking(du.tracking_norm);void runTrackingLookup(du.tracking_norm,du.carrier_code??"");}}>
            {copy("Fill & lookup:","填入并查单：")} <span className="code">{du.tracking_norm}</span>{du.receiving_code?` · ${du.receiving_code}`:""}
          </button>)}
        </div>
      </div>}
      <section className="panel scan-panel" id="intake-waybill"><div className="section-heading"><span className="eyebrow">{copy("01 / WAYBILL LOOKUP","01 / 运单定位")}</span><h2>{copy("Search Seller Waybill","搜索卖家运单")}</h2><p className="muted">{copy("Carrier delivery is not warehouse receipt. Inspect outer box condition (intact/crushed/torn/wet) and take photos first.","承运商签收不等于 QC Warehouse 实收。须核对外箱状况（完好/压扁/破损/水渍）并拍照留证。")}</p></div>
        <fieldset disabled={receiving} style={{display:"contents"}} onChange={()=>{setLookup(undefined);setLookupError("");setPackageId("");}}>
          <Form inline label={copy("Search","搜索")} run={async f=>{
            await runTrackingLookup(text(f,"tracking"),text(f,"carrier"));
          }}><Field key={intakeTracking} name="tracking" label={copy("Scan barcode or enter tracking number","扫描条码或手动输入运单号")} value={intakeTracking}/><Select name="carrier" label={copy("Carrier","快递公司")} choices={carrierOptions} required={false}/></Form>
        </fieldset>
        {lookupError?<ErrorBlock error={lookupError}/>:null}
        {lookup&&<div className="notice"><p>{copy("Waybill","运单")} <strong className="code">{lookup.tracking}</strong></p>
          <p>{copy("Match result","匹配结果")} <strong>{({
            matched:copy("Matched to order(s)","已关联订单"),
            user_only:copy("Customer matched; order pending link","已找到客户，待关联订单"),
            unmatched:copy("Unclaimed (place in unmatched zone U-01)","待认领（入仓后须停放未认领区 U-01）"),
            ambiguous:copy("Multiple candidates; specify carrier","多个候选，请核对快递公司"),
          } as Row)[lookup.result.match_state]}</strong></p>
          {lookup.result.receiving_code&&<p className="code">{copy("Receiving code:","专属收件码：")} {lookup.result.receiving_code}</p>}
          {lookup.result.order_ids.length>0&&<p>{copy("Linked orders","关联订单数")}: {lookup.result.order_ids.length}</p>}
          {lookup.context&&lookup.context.orders?.length>0&&<div className="small" style={{marginTop:6}}>
            <p style={{margin:"2px 0"}}>
              {copy("Declared total:","订单申报总件数：")} <strong>{lookup.context.total_declared_qty}</strong> · {copy("Warehouse cumulative received:","仓库累计已实收：")} <strong>{lookup.context.cumulative_received_qty}</strong> · {copy("Remaining unreceived:","待到仓/未收件数：")} <strong>{lookup.context.remaining_unreceived_qty??Math.max(0,(lookup.context.total_declared_qty??0)-(lookup.context.cumulative_received_qty??0))}</strong> · {copy("In-transit advices:","在途未到仓预报运单：")} <strong>{lookup.context.in_transit_advices_count}</strong>
            </p>
            <p className="muted" style={{margin:"2px 0"}}>
              {copy("Linked orders: ","关联委托订单：")}{lookup.context.orders.map((o:Row)=>copy(`${o.public_no} (decl ${o.total_declared_qty} / recv ${o.cumulative_received_qty} / unlinked ${o.remaining_unlinked_qty})`, `${o.public_no}（申报 ${o.total_declared_qty} / 已收 ${o.cumulative_received_qty} / 待绑 ${o.remaining_unlinked_qty}）`)).join(" · ")}
            </p>
          </div>}
          {lookup.result.package_id&&<p>{copy("A check-in record already exists for this waybill; continue below.","此运单已有实收记录，请按下方包裹状态继续处理。")}</p>}
        </div>}
        {lookup&&lookup.result.match_state!=="ambiguous"&&!lookup.result.package_id&&(canIntakeWrite?<Form key={lookup.tracking+"-"+lookup.carrier} label={copy("Confirm physical arrival","确认实物到仓")} run={async f=>{
          const outerCondition=text(f,"outer_condition")||"intact";
          const conditionNote=text(f,"condition_note").trim();
          if((lookup.result.match_state==="unmatched"||outerCondition!=="intact")&&conditionNote.length<4) {
            throw new Error(copy("Provide a receiving note of at least 4 characters when unmatched or outer box has issues.","包裹未匹配或外箱异常时，请填写不少于 4 个字的收货说明。"));
          }
          setReceiving(true);
          try {
            const photo=await upload(f.get("photo"),"intake_outer");
            const weight=text(f,"weight");
            const parcel=await request("/staff/intake/check-in","POST",{
              tracking_no:lookup.tracking,
              ...(lookup.carrier?{carrier_code:lookup.carrier}:{}),
              ...(lookup.result.advice_id?{advice_id:lookup.result.advice_id}:{}),
              ...(weight?{weight_g:Number(weight)}:{}),
              outer_condition:outerCondition,
              ...(conditionNote?{condition_note:conditionNote}:{}),
              outer_media_ids:[photo],
            });
            setLookup({...lookup,result:{...lookup.result,package_id:parcel.id}});setPackageId(parcel.id);reload();
          } finally {
            setReceiving(false);
          }
        }}>
          <div className="fields three">
            <Field name="weight" label={copy("Actual parcel weight (g)","包裹实重（克）")} type="number" min={1} required={false}/>
            <Select name="outer_condition" label={copy("Outer box condition (required)","外箱状况（必选）")} value="intact" choices={[
              {id:"intact",label:copy("Intact (intact)","完好 (intact)")},
              {id:"crushed",label:copy("Crushed / deformed (crushed)","压扁变形 (crushed)")},
              {id:"torn",label:copy("Torn / split (torn)","破损开裂 (torn)")},
              {id:"wet",label:copy("Wet / water-stained (wet)","水渍受潮 (wet)")},
            ]}/>
            <Field name="condition_note" label={lookup.result.match_state==="unmatched"?copy("Unmatched note (required, >= 4 chars)","未匹配说明（必填，至少 4 字）"):copy("Box issue note (required if damaged, >= 4 chars)","外箱异常备注（外箱异常时必填，至少 4 字）")} required={lookup.result.match_state==="unmatched"}/>
          </div>
          <Photo label={copy("Outer box photo (shipping label + full box)","包裹外箱照片（含快递面单与外箱全貌）")}/>
        </Form>:<p className="notice">{copy("Read-only oversight: physical check-in writes are restricted to receiver and warehouse_admin roles.","当前为只读监督模式：收货实收写操作仅限收货员（receiver）与仓库主管（warehouse_admin）。")}</p>)}
      </section>
      <Panel title={copy("02 / Open-Box Photos, Grouped SKU Reconciliation & Item Logging","02 / 拆包开箱留证、分组 SKU 核对与逐件建档")} id="intake-unpack">
        <label>{copy("Inbound parcel","入仓包裹")}<select value={packageId} onChange={e=>{setPackageId(e.target.value);setBatchPrintResult(undefined);setBatchVerifyResult(undefined);setDiscrepancyResult(undefined);setPkgItemPage(1);setDeclPage(1);setOpenPhotoMessage("");}}>
          <option value="">{copy("Select parcel","选择包裹")}</option>
          {packageId&&!data.packages.some((p:Row)=>p.id===packageId)&&<option value={packageId}>{selectedPackage?.parcel.code??copy("Locating parcel","正在定位包裹")}</option>}
          {data.packages.map((p:Row)=><option key={p.id} value={p.id}>{p.code} · {p.tracking_norm??"—"}</option>)}
        </select></label>
        {packageId&&packageDetail.error&&<><ErrorBlock error={packageDetail.error}/><button type="button" onClick={packageDetail.reload}>{copy("Reload parcel","重新读取包裹")}</button></>}
        {packageId&&!selectedPackage&&!packageDetail.error&&<p role="status">{copy("Loading parcel…","正在读取包裹…")}</p>}
        {selectedPackage&&<><div className="row flexwrap" style={{marginBottom:8}}>
            <p style={{margin:0}}><Link className="code" href={"/wh/packages/"+encodeURIComponent(selectedPackage.parcel.code)}>{selectedPackage.parcel.code}</Link> · {copy("Logged","本包已建档")} <strong>{selectedPackage.parcel.received_quantity}</strong> {copy("pc(s)","件")} · {copy("Box","外箱")} <Tag>{label(selectedPackage.parcel.outer_condition??"intact",locale)}</Tag> · {copy("State","状态")} <Tag>{label(selectedPackage.parcel.state,locale)}</Tag></p>
            <div className="actions">
              {(selectedPackage.parcel.open_media_ids?.length??0)>0
                ?<MediaButton ids={selectedPackage.parcel.open_media_ids} label={copy(`View open-box photos (${selectedPackage.parcel.open_media_ids.length})`, `查看开箱照 (${selectedPackage.parcel.open_media_ids.length})`)}/>
                :<Tag tone="yellow">{copy("Open-box photo pending","尚未补充开箱照")}</Tag>}
              <Link className="button sm" href={"/wh/packages/"+encodeURIComponent(selectedPackage.parcel.code)}>{copy("Open parcel detail","打开包裹详情页")}</Link>
            </div>
          </div>
          {canIntakeWrite&&selectedPackage.parcel.state!=="quarantined"&&<div className="card" style={{marginBottom:12}}>
            <Form key={`open-photo-${selectedPackage.parcel.id}-${selectedPackage.parcel.revision}`} inline disabled={packageWritesBlocked} label={copy("Upload & record open-box photo","上传并登记开箱照")} run={async f=>{
              const file=f.get("open_photo");
              const mid=await upload(file,"intake_open");
              await request("/staff/packages/"+selectedPackage.parcel.id+"/open-photos","POST",{
                revision:selectedPackage.parcel.revision,
                open_media_ids:[mid],
              });
              setOpenPhotoMessage(copy("Open-box photo saved and synced to customer and QC workbenches.", "已补充登记开箱照片，客户与质检工作台可同步查阅。"));
              packageDetail.reload();reload();
            }}>
              <Photo name="open_photo" label={copy("Open-box photo (unpacked overview / care label)","开箱照（拆箱全貌 / 吊牌内衬）")}/>
            </Form>
            {openPhotoMessage&&<p className="notice" role="status">{openPhotoMessage}</p>}
          </div>}
          {selectedPackage.parcel.order_numbers.length>0&&<p>{copy("Linked orders: ","关联订单 ")}{selectedPackage.parcel.order_numbers.join(", ")}</p>}
          {groupedSkuRows.length>0&&<div className="card" style={{marginBottom:12}}>
            <div className="row flexwrap">
              <strong>{copy("SKU / Color / Size Grouped Reconciliation (pending ID vs. confirmed short)","SKU / 颜色 / 尺码分组对账汇总（区分已建档待核身与实短）")}</strong>
              {selectedPackage.intake_context&&<span className="small muted">
                {copy("Declared","订单总申报")} <strong>{selectedPackage.intake_context.total_declared_qty}</strong> · {copy("Warehouse cumulative","仓库累计实收")} <strong>{selectedPackage.intake_context.cumulative_received_qty}</strong> · {copy("In-transit advices","在途未到运单")} <strong>{selectedPackage.intake_context.in_transit_advices_count}</strong>
              </span>}
            </div>
            <Table
              headers={[
                copy("Order","订单号"),
                copy("Product / SKU","品名 / SKU"),
                copy("Color / Size","颜色 / 尺码"),
                copy("Expected","委托件数"),
                copy("Identified","已绑实收"),
                copy("Pending ID / Arrival","待核身 / 待到"),
                copy("Confirmed Short","已确认缺少"),
              ]}
              rows={groupedSkuRows.map((g:Row)=>{
                const unvShort=Number(g.unverified_short_qty??0);
                const confShort=Number(g.confirmed_short_qty??g.missing_qty??0);
                return [
                  <span className="code">{g.order_public_no}</span>,
                  <div className="cell-stack"><span>{g.product_name||"—"}</span><small className="code">{g.sku_code||"—"}</small></div>,
                  `${g.color_declared||"—"} / ${g.size_label||"—"}`,
                  g.expected_qty,
                  g.identified_qty,
                  g.unidentified_pending_qty>0?<Tag tone="yellow">{copy("Pending ID","待核身")} {g.unidentified_pending_qty}</Tag>:(unvShort>0?`${copy("Pending","待到/核")} ${unvShort}`:0),
                  confShort>0?<Tag tone="red">{confShort}</Tag>:0,
                ];
              })}
            />
          </div>}
          {declaredItems.length>0&&<details className="card" style={{marginBottom:12}} open={declaredItems.length<=10}>
            <summary>{copy(`Itemized Order Declarations (${declaredItems.length} total, expand to inspect)`, `逐件委托明细（共 ${declaredItems.length} 项，按需展开核对）`)}</summary>
            <div className="admin-toolbar" style={{marginTop:8}}>
              <label>{copy("Filter declarations","筛选委托明细")}<input type="search" value={declSearch} onChange={e=>{setDeclSearch(e.target.value);setDeclPage(1);}} placeholder={copy("SKU / color / size / waybill / item code","款号 / 颜色 / 尺码 / 运单 / 实物码")}/></label>
            </div>
            <Table
              headers={[
                copy("Order / Pos","订单号 / 位置"),
                copy("Sample Code","款号 (Sample Code)"),
                copy("Color / Size","颜色 / 尺码"),
                copy("Supplier","供应商"),
                copy("Declared Waybill","申报运单"),
                copy("Bound Item Code","已绑实物码"),
              ]}
              rows={declSlice.map((di:Row)=>[
                <span className="code">{di.order_public_no} #{di.position}</span>,
                <span className="code">{di.sample_code??"—"}</span>,
                `${di.color??"—"} / ${di.size??"—"}`,
                di.supplier_alias??"—",
                <span className="code">{di.declared_tracking_no??"—"}</span>,
                di.bound_item_code?<CodeButton code={di.bound_item_code} onClick={()=>selectItem(di.bound_item_code)}/>:<Tag tone="yellow">{copy("Unbound","待绑定")}</Tag>,
              ])}
              empty={copy("No matching item declarations.","无匹配委托明细。")}
            />
            {declTotalPages>1&&<div className="actions" style={{marginTop:8}}>
              <button type="button" className="button sm" disabled={safeDeclPage<=1} onClick={()=>setDeclPage(p=>Math.max(1,p-1))}>{copy("Prev","上一页")}</button>
              <span className="small muted">{copy(`Page ${safeDeclPage} / ${declTotalPages}`, `第 ${safeDeclPage} / ${declTotalPages} 页`)}</span>
              <button type="button" className="button sm" disabled={safeDeclPage>=declTotalPages} onClick={()=>setDeclPage(p=>Math.min(declTotalPages,p+1))}>{copy("Next","下一页")}</button>
            </div>}
          </details>}
          <div className="admin-toolbar" style={{marginTop:8}}>
            <label>{copy(`Filter logged parcel items (${selPkgItems.length})`, `筛查本包已建档实物 (${selPkgItems.length} 件)`)}<input type="search" value={pkgItemSearch} onChange={e=>{setPkgItemSearch(e.target.value);setPkgItemPage(1);}} placeholder={copy("Item S-... / location / state","实物码 S-... / 库位 / 状态")}/></label>
          </div>
          <Table headers={[
            copy("Item Code","实物码"),
            copy("Kind","类型"),
            copy("Custody","库存状态"),
            copy("QC Stage","质检阶段"),
            copy("Location","当前库位"),
            copy("Quick Actions","同屏快捷操作"),
          ]} rows={pkgItemSlice.map((i:Row)=>[
            <span className="code">{i.code}</span>,
            i.parent_item_id?copy("Component","套装组件"):copy("Primary","主件"),
            label(i.custody_state,locale),
            <Tag tone={i.inspection_stage==="in_inspection"?"yellow":i.inspection_stage==="inspected"?"green":"gray"}>{label(i.inspection_stage??"pending",locale)}</Tag>,
            <span className="code">{i.location??"—"}</span>,
            <div className="actions">
              <a className="button sm primary" href="#item-intake" onClick={()=>selectItem(i.code)}>{copy("Verify / bind","同屏核对/绑单")}</a>
              {canIntakeWrite&&["received","stored"].includes(i.custody_state)&&<Form inline key={`mv-${i.id}-${i.revision}`} disabled={packageWritesBlocked} label={copy("Move","移位")} run={async f=>{
                const locId=text(f,"to_loc");
                const locObj=data.locations.find((l:Row)=>l.id===locId);
                if(!locObj) throw new Error(copy("Select a destination location.","请选择目标库位。"));
                await request("/staff/storage/move","POST",{
                  item_id:i.id,
                  revision:i.revision,
                  location_id:locObj.id,
                  scanned_item_code:i.code,
                  scanned_location_code:locObj.code,
                });
                packageDetail.reload();reload();
              }}>
                <Select name="to_loc" label="" choices={locations.filter((l:{id:string;label:string})=>l.label!==i.location)}/>
              </Form>}
            </div>,
          ])} empty={copy("No items logged in this parcel yet.","该包裹尚未建档任何实物。")}/>
          {pkgItemTotalPages>1&&<div className="actions" style={{marginTop:8}}>
            <button type="button" className="button sm" disabled={safePkgItemPage<=1} onClick={()=>setPkgItemPage(p=>Math.max(1,p-1))}>{copy("Prev","上一页")}</button>
            <span className="small muted">{copy(`Page ${safePkgItemPage} / ${pkgItemTotalPages}`, `第 ${safePkgItemPage} / ${pkgItemTotalPages} 页`)}</span>
            <button type="button" className="button sm" disabled={safePkgItemPage>=pkgItemTotalPages} onClick={()=>setPkgItemPage(p=>Math.min(pkgItemTotalPages,p+1))}>{copy("Next","下一页")}</button>
          </div>}
          {canIntakeWrite&&<fieldset style={{display:"contents"}} disabled={packageWritesBlocked}><ParcelUnpackControls
            key={`${packageId}:${selectedPackage.parcel.revision}:${packageDetail.loadedVersion}`}
            parcel={selectedPackage.parcel}
            items={selectedPackage.items}
            reloadAction={()=>{packageDetail.reload();reload();}}
          >
            <Form label={t(locale,"unpack.add")} run={async f=>{
              const n=Number(text(f,"quantity"));
              const parentId=text(f,"component_of");
              if(!Number.isInteger(n) || n<1 || n>100)throw new Error(t(locale,"unpack.qtyInvalid"));
              const items=Array.from({length:n},()=>({
                code:generateRandomSampleCode(),
                location_id:text(f,"location"),
                ...(parentId?{component_of:parentId}:{}),
              }));
              await request("/staff/packages/"+selectedPackage.parcel.id+"/items","POST",{revision:selectedPackage.parcel.revision,items});
              packageDetail.reload();reload();
            }}>
              <div className="fields three">
                <Field name="quantity" label={t(locale,"unpack.qty")} type="number" min={1} max={100} value={1}/>
                <Select name="location" label={t(locale,"unpack.location")} choices={locations}/>
                <Select name="component_of" label={t(locale,"unpack.parent")} required={false}
                  choices={selectedPackage.items.filter((i:Row)=>!i.parent_item_id).map((i:Row)=>({id:i.id,label:i.code}))}/>
              </div>
            </Form>
          </ParcelUnpackControls></fieldset>}
          {canPrintLabels&&selectedPackage.items.length>0&&<div className="card" style={{marginTop:12}}>
            <h3 style={{marginTop:0}}>{copy(`Batch Print Labels & Scan Readback Verification (${selectedPackage.items.length} pc(s))`, `同屏批量打印本包样品标签与独立扫码回读 (${selectedPackage.items.length} 件)`)}</h3>
            <Form inline disabled={packageWritesBlocked} label={copy("Generate sample barcode labels","批量生成本包样品条码标签")} run={async f=>{
              const res=await request("/staff/labels/print","POST",{
                item_ids:selectedPackage.items.map((i:Row)=>i.id),
                label_size:text(f,"label_size")||"standard_80x50",
                ...(text(f,"reprint_reason")?{reprint_reason:text(f,"reprint_reason")}:{}),
              });
              setBatchPrintResult({
                print_id:res.print_id,
                pdf_url:res.pdf_url,
                preview_png_url:res.preview_png_url,
                codes:selectedPackage.items.map((i:Row)=>i.code),
              });
              setBatchVerifyResult(undefined);
            }}>
              <Select name="label_size" label={copy("Label size","标签规格")} value="standard_80x50" choices={[
                {id:"standard_80x50",label:copy("80×50mm standard thermal","80×50mm 标准热敏签")},
                {id:"compact_50x30",label:copy("50×30mm compact hangtag","50×30mm 服装吊牌小签")},
                {id:"shelf_100x60",label:copy("100×60mm wide shelf","100×60mm 宽幅签")},
              ]}/>
              <Field name="reprint_reason" label={copy("Reprint reason (blank for first print)","重打原因（首次打印留空）")} required={false}/>
            </Form>
            {batchPrintResult&&<div className="notice" role="status" style={{marginTop:8}}>
              <p>{copy(`Generated ${batchPrintResult.codes.length} scannable QR + Code-128 labels`, `已生成 ${batchPrintResult.codes.length} 张真实可解码 QR + Code-128 标签`)} · <a href={"/api/v1/staff/labels/"+batchPrintResult.print_id+"/file"} target="_blank" rel="noreferrer">{copy("Download Label PDF","下载标签 PDF")}</a> · <a href={"/api/v1/staff/labels/"+batchPrintResult.print_id+"/preview.png"} target="_blank" rel="noreferrer">{copy("PNG Preview","查看 PNG 预览")}</a></p>
              <img src={"/api/v1/staff/labels/"+batchPrintResult.print_id+"/preview.png"} alt={copy("Barcode label preview","真实条码预览")} style={{maxWidth:320,border:"1px solid #cbd5e1",borderRadius:6,marginTop:6}}/>
            </div>}
            <Form inline disabled={packageWritesBlocked} label={copy("Batch scan readback verify","连续扫码批量回读核验")} run={async f=>{
              const scanned=text(f,"scanned_codes").split(/[\s,，;；]+/).map(s=>s.trim().toUpperCase()).filter(Boolean);
              if(!scanned.length) throw new Error(copy("Scan or enter the affixed S-... sample codes.","请实际使用扫码枪扫入或输入贴好后的样品码。"));
              const expected=selectedPackage.items.map((i:Row)=>i.code);
              const res=await request("/staff/labels/verify","POST",{expected_codes:expected,scanned_codes:scanned});
              setBatchVerifyResult(res);
            }}>
              <Field name="scanned_codes" label={copy("Scan affixed S-... barcodes (space/comma separated, never pre-filled)","扫码录入已贴标签 S-... 条码（空格/逗号分隔，严禁预填）")}/>
            </Form>
            {batchVerifyResult&&<p className="notice" role="status">{copy(`Readback verified: all ${batchVerifyResult.verified_count} barcodes match database 100%.`, `批量回读核验通过：共 ${batchVerifyResult.verified_count} 件样品条码与数据库 100% 一致。`)}</p>}
          </div>}
          {canIntakeWrite&&<details className="card" style={{marginTop:12}}>
            <summary>{copy("Quantity Mismatch / Multi-Parcel Partial Shipment in Transit","实收件数与申报不符 / 多包裹分批在途登记")}</summary>
            <p className="small muted" style={{marginTop:6}}>{copy("Submit only if actual shortage/overage/wrong item or partial shipment applies; for pending SKU binding, complete step 03 first.","仅当本包裹确有实少/多发/错货或确认为分批在途时提交；若仅是已实收建档尚未完成 SKU 核身，请先完成第 03 步绑定。")}</p>
            <Form disabled={packageWritesBlocked} label={copy("Submit parcel quantity check","提交包裹数量核对结论")} run={async f=>{
              const chosenOrderId=text(f,"order_id")||(selectedPackage.intake_context?.orders?.[0]?.order_id??selectedPackage.intake_context?.orders?.[0]?.id??"");
              const res=await request("/staff/packages/"+selectedPackage.parcel.id+"/discrepancy","POST",{
                revision:selectedPackage.parcel.revision,
                ...(chosenOrderId?{order_id:chosenOrderId}:{}),
                expected_qty:Number(text(f,"expected_qty")),
                actual_qty:Number(text(f,"actual_qty")),
                discrepancy_type:text(f,"discrepancy_type"),
                note:text(f,"note"),
              });
              setDiscrepancyResult(res);
              packageDetail.reload();reload();
            }}>
              {(selectedPackage.intake_context?.orders?.length??0)>0&&<Select
                name="order_id"
                label={copy("Linked order","关联委托订单")}
                value={selectedPackage.intake_context.orders[0].order_id??selectedPackage.intake_context.orders[0].id}
                choices={selectedPackage.intake_context.orders.map((o:Row)=>({
                  id:o.order_id??o.id,
                  label:copy(`${o.public_no} (decl ${o.total_declared_qty} · recv ${o.cumulative_received_qty})`, `${o.public_no}（订单共声明 ${o.total_declared_qty} 件 · 累计实收 ${o.cumulative_received_qty} 件）`),
                }))}
              />}
              <div className="fields three">
                <Field name="expected_qty" label={copy("Expected qty","对应应收件数（本包或该单口径）")} type="number" min={1} value={selectedPackage.intake_context?.total_declared_qty||selectedPackage.parcel.received_quantity||1}/>
                <Field name="actual_qty" label={copy("Actual parcel count","本包清点实收件数")} type="number" min={0} value={selectedPackage.parcel.received_quantity||0}/>
                <Select name="discrepancy_type" label={copy("Discrepancy type","差异类型")} choices={[
                  {id:"partial_shipment_in_transit",label:copy("Partial shipment in transit (keep awaiting remaining)","多包裹分批到货（其余运单在途，保持待收齐）")},
                  {id:"shortage",label:copy("Seller shortage (hold order & notify customer)","卖家少发/短装（挂起订单并通知客户）")},
                  {id:"overage",label:copy("Seller overage (hold order & notify customer)","卖家多发/超装（挂起订单并通知客户）")},
                  {id:"wrong_item",label:copy("Wrong item delivered (hold order & notify customer)","错发完全不同商品（挂起订单并通知客户）")},
                ]}/>
              </div>
              <Field name="note" label={copy("Discrepancy note (visible to customer & support)","核对差异说明（客户与客服可见）")} value={copy("Outer parcel and interior count verified","已核对外箱与内物清点数量")}/>
            </Form>
            {discrepancyResult&&<p className="notice" role="status">
              {copy("Discrepancy recorded:","已记录数量核对结果：")} {discrepancyResult.discrepancy_type}
              {discrepancyResult.ticket_no?` · ${copy("Ticket","已生成异常工单")} ${discrepancyResult.ticket_no}`:""}
              {discrepancyResult.order_held?` · ${copy("Order placed on hold (on_hold)","关联订单已自动冻结为暂停状态 (on_hold)")}`:""}
            </p>}
          </details>}
        </>}
      </Panel>
      <Panel title={copy("03 / Item Identification & Order Binding","03 / 实物识别与委托")} id="item-intake">
        <div onChange={()=>setItemCode("")}>
          <Form inline label={copy("Locate item","定位实物")} run={async f=>selectItem(text(f,"item_code"))}>
            <Field name="item_code" label={copy("Scan or enter item code","扫描或输入实物码")}/>
          </Form>
        </div>
        {!itemCode&&<Empty>{copy("Scan an item tag or click Verify / bind on any row above.","扫描实物标签，或从上方包裹清单点击“同屏核对/绑单”直接加载。")}</Empty>}
        {itemCode&&itemDetail.error&&<><ErrorBlock error={itemDetail.error}/><button type="button" onClick={itemDetail.reload}>{copy("Reload item","重新读取实物")}</button></>}
        {itemCode&&!item&&!itemDetail.error&&<p role="status">{copy("Loading item…","正在读取实物…")}</p>}
        {item&&(!itemDetail.error||itemDetail.interrupted)&&<fieldset style={{display:"contents"}} disabled={itemWritesBlocked}>
          <ItemIdentity key={item.id} data={itemDetail.data!} actor={actor} onSave={()=>{itemDetail.reload();packageDetail.reload();reload();}}/>
        </fieldset>}
      </Panel>
    </>}
    {current==="packages"&&<>
      <Panel title={`${copy("Received & Outer Parcels","外箱及实收包裹列表")} (${filteredPackages.length})`} subtitle={copy("Search by parcel, waybill, receiving code, or order number and filter by unpacking/claim state.","支持按包裹号/运单号/专属收件码/订单号搜索，按拆包与认领状态筛选。")}>
        <div className="admin-toolbar">
          <label>{copy("Search parcel / tracking / code / order","检索包裹 / 运单 / 客户码 / 订单号")}
            <input type="search" value={pkgSearch} onChange={e=>{setPkgSearch(e.target.value);setPkgPage(1);}} placeholder="P86425 / SF... / QCW56084 / QW261121835"/>
          </label>
          <div className="actions" aria-label={copy("Parcel status filter","包裹状态筛选")}>
            {([
              ["all",copy("All","全部")],
              ["unpacked",copy("Unpacking pending or in progress","待拆包 / 拆包中")],
              ["unmatched",copy("Unclaimed","无主待认领")],
              ["quarantined",copy("Quarantined","已隔离")],
              ["checked_in",copy("Checked in","已实收")],
            ] as const).map(([tid,tlbl])=><button key={tid} type="button" className={"button sm"+(pkgTab===tid?" primary":"")} onClick={()=>{setPkgTab(tid);setPkgPage(1);}}>{tlbl}</button>)}
          </div>
        </div>
        <Table headers={[
          copy("Parcel / Received","包裹 / 实收时间"),
          copy("Customer / Orders","客户码 / 关联订单"),
          copy("Origin Waybill","原始运单"),
          copy("Count / Weight","实收 / 实重"),
          copy("Intake State","入库状态"),
          copy("Action","操作"),
        ]} rows={pkgSlice.map((parcel:Row)=>[
          <div key="pc" className="cell-stack">
            <Link className="code" href={"/wh/packages/"+encodeURIComponent(parcel.code)}>{parcel.code}</Link>
            <small className="muted">{stamp(parcel.received_at)}</small>
          </div>,
          <div key="cu" className="cell-stack">
            <span className="code">{parcel.receiving_code??copy("Unclaimed","无主待认领")}</span>
            {parcel.order_numbers?.length>0&&<small className="code">{parcel.order_numbers.join(", ")}</small>}
          </div>,
          parcel.tracking_norm?<CodeButton code={parcel.tracking_norm} onClick={()=>setDrawer({kind:"tracking",ref:parcel.tracking_norm})}/>:<span className="muted">—</span>,
          <div key="qty" className="cell-stack">
            <span>{copy(`Logged ${parcel.logged_item_count??parcel.received_quantity} pc(s)`, `实收 ${parcel.logged_item_count??parcel.received_quantity} 件`)}</span>
            <small className="muted">{parcel.weight_g?`${parcel.weight_g} g`:copy("Unweighed","未称重")}</small>
          </div>,
          <div key="st" className="cell-stack">
            <Tag tone={parcel.state==="unmatched"||parcel.state==="quarantined"?"yellow":"green"}>{label(parcel.state,locale)}</Tag>
            {parcel.outer_condition&&parcel.outer_condition!=="intact"&&<small className="bad">{label(parcel.outer_condition,locale)}</small>}
          </div>,
          <Link className="button sm" href={"/wh/packages/"+encodeURIComponent(parcel.code)}>{copy("Parcel detail","包裹详情")}</Link>,
        ])} empty={copy("No parcels match the current filter.","暂无符合筛选条件的包裹记录。")}/>
        {pkgTotalPages>1&&<div className="actions" style={{marginTop:10}}>
          <button type="button" className="button sm" disabled={safePkgPage<=1} onClick={()=>setPkgPage(p=>Math.max(1,p-1))}>{copy("Prev","上一页")}</button>
          <span className="small muted">{copy(`Page ${safePkgPage} / ${pkgTotalPages} (${filteredPackages.length} total)`, `第 ${safePkgPage} / ${pkgTotalPages} 页（共 ${filteredPackages.length} 个包裹）`)}</span>
          <button type="button" className="button sm" disabled={safePkgPage>=pkgTotalPages} onClick={()=>setPkgPage(p=>Math.min(pkgTotalPages,p+1))}>{copy("Next","下一页")}</button>
        </div>}
      </Panel>
    </>}
    {current==="samples"&&<>
      <Panel title={`${copy("Warehouse Samples & Items","在库样品与实物清单")} (${filteredSamples.length})`} subtitle={copy("Search by sample code, receiving code, order, name, or SKU and verify item identity below.","支持按样品码/客户码/订单/品名/SKU检索与核身状态筛选，并支持下方扫码快速核身。")}>
        <div className="admin-toolbar">
          <label>{copy("Search sample / parcel / order / name / SKU","检索样品码 / 包裹 / 订单 / 品名 / SKU")}
            <input type="search" value={sampleSearch} onChange={e=>{setSampleSearch(e.target.value);setSamplePage(1);}} placeholder={copy("S39204 / P86425 / QW261121835 / SKU","S39204 / P86425 / QW261121835 / 款号")}/>
          </label>
          <div className="actions" aria-label={copy("Sample identity filter","样品核身筛选")}>
            {([
              ["all",copy("All","全部")],
              ["pending",copy("Pending ID","待核身")],
              ["identified",copy("Identified","已识别")],
              ["mismatch",copy("Mismatch","身份异常")],
            ] as const).map(([sid,slbl])=><button key={sid} type="button" className={"button sm"+(sampleTab===sid?" primary":"")} onClick={()=>{setSampleTab(sid);setSamplePage(1);}}>{slbl}</button>)}
          </div>
        </div>
        <Table headers={[
          copy("Sample / Parcel","样品码 / 包裹"),
          copy("Customer / Order","客户码 / 订单"),
          copy("Product / SKU","品名 / 款号"),
          copy("Location","当前库位"),
          copy("Identity / Custody","身份 / 库存"),
          copy("QC Progress","质检进度"),
          copy("Actions","作业入口"),
        ]} rows={smpSlice.map((it:Row)=>[
          <div key="sc" className="cell-stack">
            <Link className="code" href={"/wh/samples/"+encodeURIComponent(it.code)}>{it.code}</Link>
            <small className="code muted">{it.package_code??"—"}</small>
          </div>,
          <div key="co" className="cell-stack">
            <span className="code">{it.receiving_code??copy("Unclaimed","无主")}</span>
            {it.order_no&&<small className="code">{it.order_no}</small>}
          </div>,
          <div key="pd" className="cell-stack">
            <span>{it.declared_fields?.name||"—"}</span>
            {(it.declared_fields?.sku_code||it.declared_fields?.sample_code)&&<small className="code">{it.declared_fields?.sku_code||it.declared_fields?.sample_code}</small>}
          </div>,
          <span className="code">{it.location??copy("Pending putaway","待上架")}</span>,
          <div key="st" className="cell-stack">
            <Tag tone={it.identity_state==="identified"?"green":"yellow"}>{label(it.identity_state,locale)}</Tag>
            <small>{label(it.custody_state,locale)}</small>
          </div>,
          <Tag tone={it.inspection_stage==="in_inspection"?"yellow":it.inspection_stage==="inspected"?"green":"gray"}>{label(it.inspection_stage??"pending",locale)}</Tag>,
          <div className="actions">
            <Link className="button sm" href={"/wh/samples/"+encodeURIComponent(it.code)}>{copy("Sample detail","样品详情")}</Link>
            {canIntakeWrite&&<Link className="button sm" href={"/wh/storage?"+new URLSearchParams({item:it.code})}>{copy("Move bin","移到库位")}</Link>}
          </div>,
        ])} empty={copy("No matching warehouse samples.","暂无符合条件的在库样品。")}/>
        {smpTotalPages>1&&<div className="actions" style={{marginTop:10}}>
          <button type="button" className="button sm" disabled={safeSmpPage<=1} onClick={()=>setSamplePage(p=>Math.max(1,p-1))}>{copy("Prev","上一页")}</button>
          <span className="small muted">{copy(`Page ${safeSmpPage} / ${smpTotalPages} (${filteredSamples.length} items)`, `第 ${safeSmpPage} / ${smpTotalPages} 页（共 ${filteredSamples.length} 件）`)}</span>
          <button type="button" className="button sm" disabled={safeSmpPage>=smpTotalPages} onClick={()=>setSamplePage(p=>Math.min(smpTotalPages,p+1))}>{copy("Next","下一页")}</button>
        </div>}
      </Panel>
      <Panel title={copy("Quick Sample Verification by Code","按编号快速核对样品")} id="sample-quick-lookup">
        <Form inline label={copy("Locate item","定位实物")} run={async f=>selectItem(text(f,"item_code"))}>
          <Field name="item_code" label={copy("Scan or enter sample code S-...","扫描或输入样品码 S-...")}/>
        </Form>
        {itemCode&&itemDetail.error&&<ErrorBlock error={itemDetail.error}/>}
        {item&&!itemDetail.error&&<ItemIdentity data={itemDetail.data!} actor={actor} onSave={()=>{itemDetail.reload();reload();}}/>}
      </Panel>
    </>}
    {current==="inspection"&&<>
      <Panel title={copy("Active Inspection Task Queue","待处理任务队列")} subtitle={copy("Ordered by batch SLA deadline and priority. Search by warehouse, batch, order, item, service, or assignee.","按批次 SLA 截止时间排序，同一时限优先处理优先级高的任务。可按仓库、批次、订单、实物、服务及执行人检索。")}>
        <Action run={async()=>reload()}>{copy("Refresh queue and deadlines","刷新队列与剩余时间")}</Action>
        <Form inline label={copy("Scan to locate task","扫码定位任务")} run={async f=>{
          const hit=await request("/staff/inspection-tasks/lookup?"+new URLSearchParams({code:text(f,"scan_code")}));
          location.assign("/wh/task/"+hit.task_id);
        }}><Field name="scan_code" label={copy("Scan or enter sample S39204 / order QW261121835","扫描或输入样品码 S39204 / 订单号 QW261121835")}/></Form>
        <div className="admin-toolbar" style={{marginTop:10}}>
          <label>{copy("Search order / sample / code / assignee / item","检索订单 / 样品码 / 客户码 / 执行人 / 品名")}
            <input type="search" value={queueSearch} onChange={e=>setQueueSearch(e.target.value)} placeholder={copy("QW261121835 / S39204 / QCW56084 / SKU","QW261121835 / S39204 / QCW56084 / 款号")}/>
          </label>
          <div className="actions" aria-label={copy("Task quick filter","任务状态快速筛选")}>
            {([
              ["all",copy("All","全部")] as const,
              ...(canInspect?([["mine",copy("Assigned to me","我负责的")],["unclaimed",copy("Unclaimed","待领取")]] as const):([["unclaimed",copy("Unclaimed","待领取")]] as const)),
              ["others",copy("Others","他人负责")] as const,
              ["blocked",copy("Blocked / on hold","受阻或暂停")] as const,
              ["returned",copy(`QA returned (${m.returned_task_count??0})`, `QA退回 (${m.returned_task_count??0})`)] as const,
              ["overdue",copy(`SLA overdue (${m.overdue_task_count??0})`, `SLA超时 (${m.overdue_task_count??0})`)] as const,
              ["SUBMITTED",copy("Submitted / QA","待汇总/复核")] as const,
            ]).map(([fid,lbl])=><button key={fid} type="button" className={"button sm"+(queueFilter===fid?" primary":"")} onClick={()=>setQueueFilter(fid)}>{lbl}</button>)}
          </div>
        </div>
        {!canInspect&&<p className="notice">{copy("Read-only oversight: only inspectors can claim, enter results, or submit reports.","当前岗位无检查执行写入权限（仅检查员 inspector 可领取/录入/提交报告），点击任务仅支持只读监督。")}</p>}
        {!groups.length&&<Empty>{copy("No tasks match the current filter.","当前筛选条件下暂无任务。")}</Empty>}
        {groups.map(ts=><div key={ts[0].order_id} className="card">
          <div className="row flexwrap">
            <div>
              <h3 style={{margin:0}}>{ts[0].public_no} · {ts[0].receiving_code??"—"} · {(locale==="zh-CN"?(ts[0].category_labels?.["zh-CN"]??ts[0].category_labels?.en):(ts[0].category_labels?.en??ts[0].category_labels?.["zh-CN"]))??copy("Item","商品")} · {copy(`${ts.length} task(s)`, `${ts.length} 项任务`)}</h3>
              {ts[0].customer_notes&&<p className="small muted" style={{margin:"4px 0 0"}}>{copy("Customer notes: ","客户备注：")}{ts[0].customer_notes}</p>}
              {(ts[0].order_blocks?.length??0)>0&&<p className="small bad" style={{margin:"4px 0 0"}}>{copy("Order block: ","订单阻塞：")}{ts[0].order_blocks.join("; ")}</p>}
            </div>
            <div className="actions">
              {ts[0].has_tolerances&&<Tag tone="blue">{copy("Customer tolerances set","含客户公差设定")}</Tag>}
              <Tag>{label(ts[0].order_state,locale)}</Tag>
              <span className="small">{copy("Next SLA: ","最早 SLA：")}{deadline(ts[0])}</span>
            </div>
          </div>
          <Table headers={[
            copy("Item / Bin","物件 / 库位"),
            copy("Product / Spec","品名 / 规格"),
            copy("Service","服务"),
            copy("Assignee / State","执行人 / 状态"),
            copy("Feedback / Block","退回意见 / 阻塞"),
            copy("Action","操作"),
          ]} rows={ts.map(t=>[
            <div key="o" className="cell-stack">
              <span className="code">{t.item_code??copy("Comparison","比较组")}</span>
              {t.reinspection&&<Tag tone="blue">{copy("Reinspection","复测")} · {t.reinspection.case_code}</Tag>}
              {t.location_code&&<small className="code muted">{t.location_code}</small>}
            </div>,
            <div key="p" className="cell-stack">
              <span>{t.declared_fields?.name||t.declared_fields?.sku_code||t.declared_fields?.sample_code||"—"}</span>
              {(t.declared_fields?.color_declared||t.declared_fields?.size_label)&&<small className="muted">{[t.declared_fields?.color_declared,t.declared_fields?.size_label].filter(Boolean).join(" / ")}</small>}
            </div>,
            <div key="service" className="cell-stack">
              <span>{(locale==="zh-CN"?(t.title?.["zh-CN"]??t.title?.en):(t.title?.en??t.title?.["zh-CN"]))??t.service}</span>
              <small>{[t.warehouse_code,t.batch_code].filter(Boolean).join(" · ")}</small>
              <small>{deadline(t)}</small>
            </div>,
            <div key="s" className="cell-stack">
              <Tag tone={t.returned_reason?"red":t.state==="IN_PROGRESS"?"blue":"yellow"}>{taskStateLabel(t)}</Tag>
              <small className="muted">{copy("Assignee: ","执行人：")}{t.assignee_name??copy("Unassigned","未指派")}</small>
            </div>,
            taskStatus(t),
            taskAction(t)
          ])}/>
          {canInspect&&(ts[0].commerce_cart_id||ts.some(t=>t.reinspection))&&<InspectionReportActions tasks={data.tasks.filter((t:Row)=>t.order_id===ts[0].order_id&&(t.commerce_cart_id||t.reinspection))} actor={actor} reload={reload}/>}
          {canInspect&&!ts[0].commerce_cart_id&&!ts.some(t=>t.reinspection)&&ts[0].order_state!=="qa_review"&&ts.every(t=>t.state==="SUBMITTED")&&ts.some(t=>t.assignee_id===actor.id)&&<Action primary run={async()=>{
            const res=await request("/staff/inspection-tasks/"+ts[0].id);
            await request("/staff/orders/"+ts[0].order_id+"/report/submit","POST",{revision:res.order_revision,task_ids:ts.map(t=>t.id)});reload();
          }}>{copy("Compile & submit report","汇总并提交报告")}</Action>}
        </div>)}
      </Panel>
    </>}
    {current==="execute"&&<>
      {!canInspect&&<p className="notice" style={{marginBottom:12}}><strong>{copy("Read-only oversight: ","只读监督模式：")}</strong>{copy(`Current role (${actor.roles.join(", ")}) cannot save or submit inspection entries; views remain read-only.`, `当前角色（${actor.roles.join(", ")}）无检查录入写入权限；扫码进入后仅可浏览检查单与证据，不可保存或提交。`)}</p>}
      <Panel title={copy("Select or Scan Inspection Task","选择或扫描检查任务")} subtitle={copy("Scan a sample tag or choose an active task below to open the recording bench.","扫描样品标签或从下方待执行任务直接进入检查录入工作台。")}>
        <Form inline label={copy("Open inspection desk","打开检查工作台")} run={async f=>{
          const hit=await request("/staff/inspection-tasks/lookup?"+new URLSearchParams({code:text(f,"scan_code")}));
          location.assign("/wh/task/"+hit.task_id);
        }}><Field name="scan_code" label={copy("Scan or enter sample S39204 / order QW261121835","扫描或输入样品码 S39204 / 订单号 QW261121835")}/></Form>
        <div className="admin-toolbar" style={{marginTop:10}}>
          <label>{copy("Search order / sample / code / assignee / item","检索订单 / 样品码 / 客户码 / 执行人 / 品名")}
            <input type="search" value={queueSearch} onChange={e=>setQueueSearch(e.target.value)} placeholder="QW261121835 / S39204 / QCW56084"/>
          </label>
        </div>
        <Table headers={[
          copy("Order / Customer","关联订单 / 客户"),
          copy("Sample / Location","样品码 / 库位"),
          copy("Product / Spec","品名 / 规格"),
          copy("Service","服务类型"),
          copy("Assignee / State","执行人 / 状态"),
          copy("Action","操作"),
        ]} rows={filteredTasks.map((t:Row)=>[
          <div key="o" className="cell-stack">
            <span className="code">{t.public_no}</span>
            <small className="code muted">{t.receiving_code??"—"}</small>
          </div>,
          <div key="s" className="cell-stack">
            <span className="code">{t.item_code??copy("Comparison","对比组")}</span>
            {t.location_code&&<small className="code muted">{t.location_code}</small>}
          </div>,
          <div key="pd" className="cell-stack">
            <span>{t.declared_fields?.name||t.declared_fields?.sku_code||"—"}</span>
            {(t.declared_fields?.color_declared||t.declared_fields?.size_label)&&<small className="muted">{[t.declared_fields?.color_declared,t.declared_fields?.size_label].filter(Boolean).join(" / ")}</small>}
          </div>,
          (locale==="zh-CN"?(t.title?.["zh-CN"]??t.title?.en):(t.title?.en??t.title?.["zh-CN"]))??t.service,
          <div key="st" className="cell-stack">
            <Tag tone={t.returned_reason?"red":t.state==="IN_PROGRESS"?"blue":"yellow"}>{taskStateLabel(t)}</Tag>
            <small className="muted">{t.assignee_name??copy("Unassigned","未指派")}{t.returned_reason?` · ${copy("QA returned","退回补正")}`:""}</small>
            <small>{deadline(t)}</small>
            {taskStatus(t)}
          </div>,
          taskAction(t),
        ])} empty={copy("No inspection tasks pending execution.","当前没有待执行的检查任务。")}/>
      </Panel>
    </>}
    {current==="sync"&&<OfflineSyncQueue tasks={data.tasks} actor={actor}/>}
    {current==="dispatch"&&<>
      {canShip?<><DispatchQueue onOpenDrawer={setDrawer} canShipWrite={canShipWrite}/>
      {!!data.retain.length&&<Panel title={copy("Storage Extension Quotes","续存报价")}>
        {data.retain.map((i:Row)=><p key={i.id}><CodeButton code={i.code} onClick={()=>setDrawer({kind:"item",ref:i.code})}/> {i.order_no?<span className="code muted">{i.order_no} </span>:null}{typeof i.days==="number"?copy(`Customer requested ${i.days} day(s) · `, `客户申请 ${i.days} 天 · `):""}
          {canShipWrite
            ?<Action run={async()=>{await request("/staff/dispositions/"+i.id+"/storage-quote","POST",{});reload();}}>{i.renewal?copy("Re-quote storage","重新报价"):copy("Generate storage quote","生成续存报价")}</Action>
            :<Tag>{copy("Read only (warehouse_admin quotes)","仅查看（仓管可执行报价）")}</Tag>}</p>)}
      </Panel>}</>:<Panel title={copy("Dispatch Work","出库待办")}><p className="muted">{copy("This role cannot manage dispatch handovers; switch to warehouse supervisor or super admin.","当前演示角色无出库交接权限，请切换为“仓管”或“超级管理员”查看发运批次。")}</p></Panel>}
    </>}
    <StaffObjectDrawer target={drawer} actor={actor} onClose={()=>setDrawer(null)}/>
  </AccessDenialBoundary>;
}

function OfflineSyncQueue({tasks,actor}:{tasks:Row[];actor:Row}) {
  const {locale}=useLocale();
  const isZh=locale==="zh-CN";
  const copy=(zh:string,en:string)=>(isZh?zh:en);
  const [entries,setEntries]=useState<{key:string;taskId:string;count:number}[]>([]);
  const prefix="qcw_task_draft_"+actor.id+"_";
  useEffect(()=>{
    const found:{key:string;taskId:string;count:number}[]=[];
    try {
      for(let i=0;i<localStorage.length;i++) {
        const key=localStorage.key(i);
        if(key?.startsWith(prefix)) {
          const parsed=JSON.parse(localStorage.getItem(key)??"[]");
          if(Array.isArray(parsed)&&parsed.length>0) found.push({key,taskId:key.slice(prefix.length),count:parsed.length});
        }
      }
    } catch {}
    setEntries(found);
  },[prefix]);
  return <>
    <Panel title={copy("待同步数据与照片","Pending Sync Drafts & Photos")} subtitle={copy("本机离线暂存的检查草稿恢复网络后可幂等批量重放至服务端。","Offline inspection drafts saved locally replay idempotently once reconnected.")}>
      <Table
        headers={[copy("项目","Task"),copy("本机状态","Local state"),copy("服务端事实","Server state"),copy("操作","Action")]}
        rows={entries.map(e=>{
          const matched=tasks.find(t=>t.id===e.taskId);
          return [
            <span className="code">{matched?`${matched.public_no} (${matched.item_code??copy("对比组","Comparison")})`:e.taskId.slice(0,8)}</span>,
            <Tag tone="yellow">{copy(`待同步 ${e.count} 项`, `${e.count} pending`)}</Tag>,
            matched?copy(`服务端状态：${label(matched.state,locale)}`, `Server state: ${label(matched.state,locale)}`):copy("可进入工作台核对版本","Open task to verify version"),
            <Link className="button sm primary" href={"/wh/task/"+e.taskId}>{copy("打开并同步","Open & sync")}</Link>,
          ];
        })}
        empty={copy("当前浏览器没有待同步的离线检查草稿。","No pending offline inspection drafts in this browser.")}
      />
    </Panel>
    <Panel title={copy("冲突恢复原则","Conflict Recovery Rules")}>
      <ul className="list">
        <li>{copy("作业切换账号后，旧账号未提交数据不得暴露给新账号。","Switching accounts never exposes previous operator's unsynced drafts.")}</li>
        <li>{copy("服务端报告发布后，旧版草稿不允许覆盖发布版本。","Stale drafts cannot overwrite newer server-published revisions.")}</li>
        <li>{copy("同步重试必须去重，失败时保留原始错误与可恢复路径。","Retries are idempotent and preserve errors with recovery actions.")}</li>
      </ul>
    </Panel>
  </>;
}
function dispatchAction(action:string,locale="zh-CN") {
  const isZh=locale==="zh-CN";
  return action==="return_to_seller"
    ?(isZh?"寄回商家":"Return to seller")
    :action==="to_forwarder"
      ?(isZh?"寄集运仓":"Ship to forwarder")
      :(isZh?"国内转寄":"Domestic forward");
}
const dispatchQueueLabels:Record<string,[string,string]>={
  weighing:["待称重报价","Awaiting weighing & quote"],
  payment:["待客户确认或付款","Awaiting confirmation / payment"],
  packing:["待装箱","Ready to pack"],
  handover:["待交接","Ready for handover"],
  shipped:["已交接","Handed over"],
  returned:["有退回记录","Returns recorded"],
  blocked:["付款需核对","Payment review needed"],
};
function DispatchQueue({onOpenDrawer,canShipWrite=true}:{onOpenDrawer?:(t:StaffObjectTarget)=>void;canShipWrite?:boolean}) {
  const {locale}=useLocale();
  const isZh=locale==="zh-CN";
  const copy=(zh:string,en:string)=>(isZh?zh:en);
  const search=useSearchParams();
  const state=search.get("state")??"weighing",reference=search.get("reference")?.trim()??"";
  const params=new URLSearchParams({state,...(reference?{reference}:{})});
  const {data,error,reload}=useLoad("/staff/dispatch-batches?"+params);
  const currentPair=dispatchQueueLabels[state];
  return <Panel title={currentPair?(isZh?currentPair[0]:currentPair[1]):copy("发运队列","Dispatch Queue")}>
    <div className="actions" aria-label={copy("发运状态","Dispatch states")}>
      {Object.entries(dispatchQueueLabels).map(([key,title])=><Link key={key} className="button"
        aria-current={state===key?"page":undefined} href={"/wh/dispatch?"+new URLSearchParams({state:key,...(reference?{reference}:{})})}>{isZh?title[0]:title[1]}</Link>)}
    </div>
    <form action="/wh/dispatch" method="get" className="form inline-form" key={state+reference}>
      <input type="hidden" name="state" value={state}/>
      <label>{copy("批次 ID / 实际运单 / 客户码 / 订单号","Batch ID / waybill / customer code / order")}<input name="reference" defaultValue={reference} maxLength={64}/></label>
      <button type="submit" className="button primary">{copy("查批次","Find batch")}</button>
      {reference&&<Link className="button" href={"/wh/dispatch?"+new URLSearchParams({state})}>{copy("清除编号","Clear")}</Link>}
      <button type="button" className="button" onClick={reload}>{copy("刷新","Refresh")}</button>
    </form>
    {error&&<ErrorBlock error={error}/>}
    {!data&&!error&&<p role="status">{copy("正在查询批次…","Loading batches…")}</p>}
    {data&&!error&&<Table headers={[
      copy("批次 / 客户与订单","Batch / Customer & Order"),
      copy("去向与状态","Destination & State"),
      copy("实物进度","Item Progress"),
      copy("关联运单","Waybills"),
      copy("退货 / 报价截止","Return / Quote Deadline"),
      copy("操作","Action"),
    ]} rows={data.rows.map((batch:Row)=>[
      <div key="b" className="cell-stack">
        <div className="actions">
          <Link className="code" href={"/wh/dispatch/"+batch.id} title={batch.id}>#{String(batch.id).slice(0,8)}</Link>
          {batch.receiving_code&&<small className="code">{batch.receiving_code}</small>}
        </div>
        {(batch.order_numbers?.length??0)>0&&<small className="code">{batch.order_numbers.join(", ")}</small>}
        {onOpenDrawer&&<small><button type="button" className="code-btn" onClick={()=>onOpenDrawer({kind:"batch",ref:batch.id})}>{copy("速览清单","Quick manifest")}</button></small>}
      </div>,
      <div key="s" className="cell-stack">
        <strong>{dispatchAction(batch.action,locale)}</strong>
        <div><Tag>{label(batch.state,locale)}</Tag>{batch.has_quarantine&&<Tag tone="red">{copy("有隔离实物","Quarantined item")}</Tag>}</div>
      </div>,
      <div key="p" className="cell-stack">
        <span>{copy(`待发 ${batch.remaining} · 已装箱 ${batch.packed}`, `Remaining ${batch.remaining} · Packed ${batch.packed}`)}</span>
        <small>{copy(`已交接 ${batch.shipped}`, `Handed over ${batch.shipped}`)}{batch.returns?copy(` · 退回 ${batch.returns}`, ` · Returned ${batch.returns}`):""}</small>
      </div>,
      (batch.waybills?.length)?<div key="w" className="actions">
        {(batch.waybills as string[]).map(wb=>onOpenDrawer
          ?<CodeButton key={wb} code={wb} onClick={()=>onOpenDrawer({kind:"tracking",ref:wb})}/>
          :<span key={wb} className="code">{wb}</span>)}
      </div>:<span key="w" className="muted">—</span>,
      <div key="t" className="cell-stack">
        <span>{copy("退货：","Return: ")}{stamp(batch.return_deadline)}</span>
        <small>{copy("报价：","Quote: ")}{stamp(batch.expires_at)}</small>
      </div>,
      <Link key="go" className={"button sm"+(canShipWrite?" primary":"")} href={"/wh/dispatch/"+batch.id}>{canShipWrite?copy("进入作业 →","Open desk →"):copy("只读查看","Read only")}</Link>,
    ])} empty={copy("这个状态下暂无符合条件的批次。","No matching batches in this state.")}/>}
  </Panel>;
}
function PackParcel({batch,parcel,reload}:{batch:Row;parcel:Row;reload:()=>void}) {
  const {locale}=useLocale();
  const isZh=locale==="zh-CN";
  const copy=(zh:string,en:string)=>(isZh?zh:en);
  const expected=parcel.item_ids.map((id:string)=>batch.items.find((item:Row)=>item.id===id));
  if(expected.some((item:Row|undefined)=>!item))return <ErrorBlock error={copy("报价内实物已变更，请刷新核对批次。","Items in the quote changed; refresh batch.")}/>;
  if(expected.some((item:Row)=>item.quarantined))return <p className="notice">{copy("本包裹包含待解除隔离的实物，暂不能装箱。","This parcel contains a quarantined item and cannot be packed yet.")}</p>;
  return <div className="card">
    <h3>{copy(`待装箱 · ${parcel.item_ids.length} 件 · ${parcel.weight_g} 克`, `To pack · ${parcel.item_ids.length} pc(s) · ${parcel.weight_g} g`)}</h3>
    <ScanAndSubmit items={expected} label={copy("确认装箱","Confirm packing")} photoLabel={copy("装箱照片","Packing photo")} run={async fields=>{
      const photo=await upload(fields.get("photo"),"dispatch");
      await request("/staff/dispatch-batches/"+batch.id+"/parcels","POST",{
        revision:batch.revision,quote_id:batch.quote_id,item_ids:parcel.item_ids,
        weight_g:parcel.weight_g,packed_media_ids:[photo],operation_note:text(fields,"operation_note").trim()||undefined,
      });reload();
    }}><label>{copy("装箱备注（选填，仅员工可见）","Packing note (optional, staff-only)")}<textarea name="operation_note" maxLength={operationNoteLimit}/></label></ScanAndSubmit>
  </div>;
}
function ScanAndSubmit({items,label,photoLabel,run,children}:{items:Row[];label:string;photoLabel?:string;run:(fields:FormData)=>Promise<void>;children?:ReactNode}) {
  const {locale}=useLocale();
  const isZh=locale==="zh-CN";
  const copy=(zh:string,en:string)=>(isZh?zh:en);
  const [scanned,setScanned]=useState<string[]>([]);
  const [scanInput,setScanInput]=useState("");
  const [scanErr,setScanErr]=useState("");
  const scanRef=useRef<HTMLInputElement>(null);
  return <>
    <div className="card">
      <p><strong>{copy("逐件核对","Verify each item")}</strong> · {scanned.length} / {items.length}</p>
      <form className="form inline-form" onSubmit={e=>{
        e.preventDefault();
        setScanErr("");
        const val=scanInput.trim().toUpperCase();
        const item=items.find(i=>i.code.toUpperCase()===val);
        if(!item) { setScanErr(copy("该实物不在本包裹清单，请核对包裹。","Item does not belong to this parcel manifest.")); scanRef.current?.select(); return; }
        if(scanned.includes(item.id)) { setScanErr(copy("该实物已核对。","Item already verified.")); setScanInput(""); scanRef.current?.focus(); return; }
        setScanned(previous=>[...previous,item.id]);
        setScanInput("");
        scanRef.current?.focus();
      }}>
        <label>{copy("扫描或输入实物码","Scan or enter item code")}<input ref={scanRef} value={scanInput} onChange={e=>setScanInput(e.target.value)} placeholder={copy("扫入实物条码回车确认","Scan barcode and press Enter")} required/></label>
        <button type="submit" className="button primary">{copy("核对实物","Verify item")}</button>
      </form>
      {scanErr&&<p className="bad small" role="alert">{scanErr}</p>}
      <ul>{items.map(item=><li key={item.id}><span className="code">{item.code}</span> · {scanned.includes(item.id)?<Tag tone="green">{copy("已核对","Verified")}</Tag>:<Tag tone="gray">{copy("待核对","Pending")}</Tag>}</li>)}</ul>
    </div>
    <Form label={label} run={async fields=>{
      if(!items.length||scanned.length!==items.length||!items.every(item=>scanned.includes(item.id)))
        throw new Error(copy("请先逐件扫描核对本包裹实物。","Verify all parcel items by scan first."));
      await run(fields);
    }}>
      {children}<Photo label={photoLabel??copy("交接照片","Handover photo")}/>
      <label className="check"><input type="checkbox" required/>{copy("已完成逐件核对和对应实物操作","Confirmed all items were verified and handled")}</label>
    </Form>
  </>;
}
export function WarehouseDispatchBatch({id,actor}:{id:string;actor?:Row}) {
  const {locale}=useLocale();
  const isZh=locale==="zh-CN";
  const copy=(zh:string,en:string)=>(isZh?zh:en);
  const {data,error,reload}=useLoad("/staff/dispatch-batches/"+id);
  const carriers=useLoad("/carriers");
  const [drawer,setDrawer]=useState<StaffObjectTarget|null>(null);
  const b=data?.batch;
  const canShipWrite=Boolean(!actor?.roles || actor.roles.includes("warehouse_admin"));
  return <>
    <div className="page-head row"><div><Link href="/wh/dispatch">{copy("← 出库队列","← Dispatch queue")}</Link>
      <p className="eyebrow report-eyebrow">WAREHOUSE / DISPATCH BATCH</p><h1>{copy("发运批次","Dispatch Batch")}</h1>
      <p className="code">{id}</p>{b&&<p><Tag>{label(b.state,locale)}</Tag> · {dispatchAction(b.action,locale)}{b.receiving_code?<> · {copy("客户","Customer")} <span className="code">{b.receiving_code}</span></>:""}{b.order_numbers?.length?<> · {copy("关联订单","Orders")} <span className="code">{b.order_numbers.join(", ")}</span></>:""}</p>}</div>
      <div className="head-actions"><button type="button" className="button sm" onClick={reload}>{copy("刷新批次状态","Refresh batch")}</button></div></div>
    {error&&<ErrorBlock error={error}/>}
    {!data&&!error&&<p role="status">{copy("正在读取批次…","Loading batch…")}</p>}
    {data&&!error&&<>
      {!canShipWrite&&<div className="notice" style={{marginBottom:12}}><strong>{copy("只读监督模式：","Read-only oversight: ")}</strong>{copy("称重报价、确认装箱、交接发运与退件入库按 OpenAPI 契约仅限仓库主管（warehouse_admin）执行。","Weighing/quoting, packing, handover, and return check-in are restricted to warehouse_admin.")}</div>}
      <Panel title={copy("客户授权去向与批次清单","Authorized Destination & Batch Manifest")}>
        <p>{b.destination_snapshot.recipient} · {b.destination_snapshot.phone}</p>
        <p>{b.destination_snapshot.address}</p>
        {b.destination_snapshot.member_code&&<p>{copy("集运会员码","Forwarder member ID")} <span className="code">{b.destination_snapshot.member_code}</span></p>}
        {b.quote_id&&<p>{copy(`报价版本 ${b.quote_revision}`, `Quote v${b.quote_revision}`)} · {usd(b.amount_cents)} · {copy("到期","Expires")} {stamp(b.expires_at)}</p>}
        {(b.items?.length??0)>0&&<Table
          headers={[copy("实物码","Item Code"),copy("品名 / 款号","Product / SKU"),copy("关联订单","Order"),copy("当前库位","Location"),copy("装箱状态","Packing State")]}
          rows={(b.items??[]).map((it:Row)=>[
            <CodeButton key="c" code={it.code} onClick={()=>setDrawer({kind:"item",ref:it.code})}/>,
            [it.product_name,it.sku_code].filter(Boolean).join(" / ")||"—",
            <span key="o" className="code">{it.order_no??"—"}</span>,
            <span key="l" className="code">{it.location_code??"—"}</span>,
            (b.packed_item_ids??[]).includes(it.id)?<Tag key="p" tone="green">{copy("已装箱","Packed")}</Tag>:<Tag key="p" tone="yellow">{copy("待装箱","To pack")}</Tag>,
          ])}
        />}
      </Panel>
      {canShipWrite&&(b.state==="confirmed"||b.renewable_quote)&&<Panel title={copy("称重与逐包报价","Weighing & Parcel Quote")}>
        {b.renewable_quote&&<p className="notice">{copy("旧报价已过期，且无待核对的付款。请按实际包裹重新报价。","Previous quote expired with no pending payment. Re-quote per actual parcel weight.")}</p>}
        <DispatchQuoteForm key={b.revision} batch={b} rates={data.rates} reload={reload}/>
      </Panel>}
      {b.state==="quoted"&&!b.renewable_quote&&<p className="notice">{copy("等待客户接受报价或渠道确认付款。","Awaiting customer acceptance or payment confirmation.")}</p>}
      {canShipWrite&&b.state==="paid"&&<Panel title={copy("待装箱包裹","Parcels to Pack")}>
        {b.snapshot.parcels.filter((p:Row)=>p.item_ids.every((itemId:string)=>!b.packed_item_ids.includes(itemId))).map((p:Row)=>
          <PackParcel key={b.quote_id+"-"+p.item_ids.join("-")} batch={b} parcel={p} reload={reload}/>)}
      </Panel>}
      <Panel title={copy("包裹交接与退回","Parcel Handover & Returns")}>
        {!data.shipments.length&&<Empty>{copy("尚未生成已装箱包裹。","No packed parcels created yet.")}</Empty>}
        {data.shipments.map((s:Row)=><div className="card" key={s.id}>
          <h3>{label(s.state,locale)} · {copy(`${s.weight_g} 克 · ${s.items.length} 件`, `${s.weight_g} g · ${s.items.length} pc(s)`)}</h3><p className="code">{copy("包裹单","Parcel")} #{String(s.id).slice(0,8)}</p>
          <Table headers={[copy("实物码","Item Code"),copy("退回实收","Return Received")]} rows={s.items.map((i:Row)=>[
            <CodeButton code={i.code} onClick={()=>setDrawer({kind:"item",ref:i.code})}/>,
            i.received_at?stamp(i.received_at):"—",
          ])}/>
          {s.state==="packed"&&s.items.some((item:Row)=>item.quarantined)&&<p className="notice">{copy("本包裹包含待解除隔离的实物，暂不能交给快递。","This parcel contains a quarantined item and cannot be handed over yet.")}</p>}
          {canShipWrite&&s.state==="packed"&&!s.items.some((item:Row)=>item.quarantined)&&<ScanAndSubmit key={s.revision} items={s.items} label={copy("确认已交给快递","Confirm carrier handover")} photoLabel={copy("交接照片","Handover photo")} run={async fields=>{
            const photo=await upload(fields.get("photo"),"dispatch");
            await request("/staff/shipments/"+s.id+"/handover","POST",{
              revision:s.revision,item_ids:s.items.map((i:Row)=>i.id),carrier_code:text(fields,"carrier"),
              tracking_no:text(fields,"tracking"),evidence_ids:[photo],handed_at:new Date().toISOString(),
              operation_note:text(fields,"operation_note").trim()||undefined,
            });reload();
          }}>
            {carriers.error&&<ErrorBlock error={carriers.error}/>}
            <Select name="carrier" label={copy("实际承运商","Carrier")} choices={(carriers.data?.carriers??[]).map((c:Row)=>({id:c.code,label:isZh?(c.labels["zh-CN"]??c.labels.en):(c.labels.en??c.labels["zh-CN"])}))}/>
            <Field name="tracking" label={copy("实际寄出运单号","Outbound waybill number")}/>
            <label>{copy("出库交接备注（选填，仅员工可见）","Handover note (optional, staff-only)")}<textarea name="operation_note" maxLength={operationNoteLimit}/></label>
          </ScanAndSubmit>}
          {s.operation_notes?.length>0&&<OperationNoteList notes={s.operation_notes}/>}
          {s.shipped_at&&<p>{copy("实际交接","Handed over")} {stamp(s.shipped_at)} · {s.carrier_code} {s.tracking_norm?<CodeButton code={s.tracking_norm} onClick={()=>setDrawer({kind:"tracking",ref:s.tracking_norm})}/>:"—"}</p>}
          {s.shipped_at&&<details><summary>{copy("查看物流轨迹","View tracking timeline")} · {label(s.transport_state??"unknown",locale)}</summary>
            <p>{copy("同步状态","Sync state")}: {label(s.sync_state??"unknown",locale)} · {copy("更新","Updated")} {stamp(s.tracking_updated_at)}</p>
            <ol className="timeline">{(s.tracking_events??[]).map((event:Row)=><li key={event.id}>{stamp(event.occurred_at)} · {event.text}</li>)}</ol>
            {!s.tracking_events?.length&&<Empty>{copy("尚无轨迹记录。","No tracking events recorded yet.")}</Empty>}
          </details>}
          {canShipWrite&&["shipped","delivered"].includes(s.state)&&s.items.some((i:Row)=>!i.received_at)&&<details>
            <summary>{copy("登记实际退回","Record physical return")}</summary><Form label={copy("确认退回入库","Confirm return check-in")} run={async fields=>{
              const itemIds=fields.getAll("returned").map(String);
              if(!itemIds.length)throw new Error(copy("选择本次实际收到的物件。","Select the item(s) physically returned."));
              const photo=await upload(fields.get("photo"),"dispatch");
              await request("/staff/shipments/"+s.id+"/receive-return","POST",{
                revision:s.revision,item_ids:itemIds,location_id:text(fields,"location"),evidence_ids:[photo],received_at:new Date().toISOString(),
              });reload();
            }}>
              {s.items.filter((i:Row)=>!i.received_at).map((i:Row)=><label className="check code" key={i.id}>
                <input type="checkbox" name="returned" value={i.id}/>{i.code}
              </label>)}
              <Select name="location" label={copy("库位","Storage location")} choices={options(data.locations)}/><Photo label={copy("退回实物照片","Returned item photo")}/>
            </Form>
          </details>}
          {s.evidence_ids?.length>0&&<div className="actions" style={{marginTop:8}}>
            <MediaButton ids={s.evidence_ids} label={copy(`查看装箱/交接照片 (${s.evidence_ids.length})`, `View packing / handover photos (${s.evidence_ids.length})`)}/>
          </div>}
        </div>)}
      </Panel>
    </>}
    <StaffObjectDrawer target={drawer} actor={actor} onClose={()=>setDrawer(null)}/>
  </>;
}
function DispatchQuoteForm({batch,rates,reload}:{batch:Row;rates:Row[];reload:()=>void}) {
  const {locale}=useLocale();
  const isZh=locale==="zh-CN";
  const copy=(zh:string,en:string)=>(isZh?zh:en);
  const [count,setCount]=useState(1);
  const [manualMode,setManualMode]=useState(false);
  const items:Row[]=batch.items??[];
  const maxParcels=Math.min(50,items.length);
  const parcelNumbers=Array.from({length:count},(_,i)=>i+1);
  if(!rates.length) return <Empty>{copy("没有生效的运价版本，暂不可报价。","No active freight rate card is available for quoting.")}</Empty>;
  if(!items.length) return <Empty>{copy("该批次没有待发运实物。","No dispatch items in this batch.")}</Empty>;
  return <Form label={manualMode?copy("提交人工核定运费报价","Submit manual freight quote"):copy("提交称重并自动生成报价","Submit weights & generate quote")} run={async fields=>{
    const reason=text(fields,"manual_reason");
    const parcels=parcelNumbers.map(number=>{
      const manualUsd=text(fields,"manual-usd-"+number);
      return {
        item_ids:items.filter(item=>Number(fields.get("parcel-"+item.id)||1)===number).map(item=>item.id),
        weight_g:Number(fields.get("weight-"+number)),
        ...(manualMode && manualUsd!==""?{manual_amount_cents:Math.round(Number(manualUsd)*100),...(reason?{manual_reason:reason}:{})}:{}),
      };
    });
    if(parcels.some(p=>!p.item_ids.length||!Number.isInteger(p.weight_g)||p.weight_g<1))
      throw new Error(copy("每个包裹至少包含一件指定实物，并填写实际克数。","Each parcel needs at least one item and a valid weight in grams."));
    if(manualMode) {
      await request("/staff/dispatch-batches/"+batch.id+"/manual-quote","POST",{
        revision:batch.revision,rate_version_id:text(fields,"rate"),manual_reason:reason||undefined,parcels,
      });
    } else {
      await request("/staff/dispatch-batches/"+batch.id+"/quote","POST",{revision:batch.revision,rate_version_id:text(fields,"rate"),parcels});
    }
    reload();
  }}>
    <div className="fields">
      <Select label={copy("运价版本","Rate version")} name="rate" value={rates[0]?.id} choices={rates.map(rate=>({id:rate.id,label:copy(`版本 ${rate.version}`, `Version ${rate.version}`)}))}/>
      <label>{copy("计费模式","Pricing mode")}
        <select value={manualMode?"manual":"standard"} onChange={e=>setManualMode(e.target.value==="manual")}>
          <option value="standard">{copy("按运价表自动计重计费","Standard rate calculation")}</option>
          <option value="manual">{copy("超规体积 / 偏远地区人工核定运费","Manual quote (oversize / remote)")}</option>
        </select>
      </label>
    </div>
    {maxParcels>1&&<label>{copy("实际包裹数","Parcel count")}<select value={count} onChange={e=>setCount(Number(e.target.value))}>
      {Array.from({length:maxParcels},(_,i)=><option key={i+1}>{i+1}</option>)}
    </select></label>}
    {count>1&&<div className="dispatch-assignment" key={count}>{items.map(item=><Select key={item.id} name={"parcel-"+item.id} value="1"
      label={copy(`实物 ${item.code} 所在包裹`, `Parcel for item ${item.code}`)} choices={parcelNumbers.map(number=>({id:String(number),label:copy(`包裹 ${number}`, `Parcel ${number}`)}))}/>)}</div>}
    <div className="dispatch-assignment">{parcelNumbers.map(number=><div key={number} className="fields">
      <Field label={copy(`包裹 ${number} 实重（克）`, `Parcel ${number} weight (g)`)} name={"weight-"+number} type="number" min={1}/>
      {manualMode&&<Field label={copy(`包裹 ${number} 核定运费 (USD)`, `Parcel ${number} quote (USD)`)} name={"manual-usd-"+number} type="number" min={0} step="0.01"/>}
    </div>)}</div>
    {manualMode&&<Field label={copy("人工核价原因（必填，客户与审计可见）","Manual quote reason (required, visible to customer)")} name="manual_reason"/>}
  </Form>;
}
function readFileAsDataUrl(file:File,errMessage="Failed to read offline photo."):Promise<string> {
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(String(reader.result??""));
    reader.onerror=()=>reject(new Error(errMessage));
    reader.readAsDataURL(file);
  });
}
function dataUrlToFile(dataUrl:string,name:string,type:string):File {
  const parts=dataUrl.split(",");
  const bstr=atob(parts[1]??"");
  const bytes=new Uint8Array(bstr.length);
  for(let i=0;i<bstr.length;i++) bytes[i]=bstr.charCodeAt(i);
  return new File([bytes],name||"offline-shot.jpg",{type:type||"image/jpeg"});
}
export function TaskView({id,actor}:{id:string;actor:Row}) {
  const {locale}=useLocale();
  const isZh=locale==="zh-CN";
  const copy=(zh:string,en:string)=>(isZh?zh:en);
  const {data,error,reload}=useLoad("/staff/inspection-tasks/"+id);
  const draftKey="qcw_task_draft_"+actor.id+"_"+id;
  const [drafts,setDrafts]=useState<Row[]>([]);
  const [conflict,setConflict]=useState<{localRevision:number;serverRevision:number;message:string}|null>(null);
  const [online,setOnline]=useState(true);
  const [checkFilter,setCheckFilter]=useState<"all"|"pending"|"issue"|"done">("all");
  const [expandedKeys,setExpandedKeys]=useState<Record<string,boolean>>({});
  const [dirtyRows,setDirtyRows]=useState<Record<string,boolean>>({});
  const [annotationsByKey,setAnnotationsByKey]=useState<Record<string,DefectAnnotation[]>>({});
  const [liveNumeric,setLiveNumeric]=useState<Record<string,string>>({});
  const attemptKeysRef=useRef<Record<string,string>>({});
  const syncKeyRef=useRef<string>("");
  const inputRefs=useRef<Record<string,HTMLInputElement|HTMLSelectElement|null>>({});
  const focusNextKeyRef=useRef<string|null>(null);
  useEffect(()=>{
    try {
      const saved=localStorage.getItem(draftKey);
      if(saved) setDrafts(JSON.parse(saved));
    } catch {}
    setOnline(navigator.onLine);
    const onOnline=()=>setOnline(true),onOffline=()=>setOnline(false);
    window.addEventListener("online",onOnline);
    window.addEventListener("offline",onOffline);
    return ()=>{window.removeEventListener("online",onOnline);window.removeEventListener("offline",onOffline);};
  },[draftKey]);
  const hasDirty=Object.values(dirtyRows).some(Boolean)||drafts.length>0;
  useEffect(()=>{
    if(!hasDirty) return;
    const onBeforeUnload=(e:BeforeUnloadEvent)=>{e.preventDefault();e.returnValue="";};
    window.addEventListener("beforeunload",onBeforeUnload);
    return ()=>window.removeEventListener("beforeunload",onBeforeUnload);
  },[hasDirty]);
  useEffect(()=>{
    if(focusNextKeyRef.current) {
      const target=inputRefs.current[focusNextKeyRef.current];
      focusNextKeyRef.current=null;
      target?.focus();
    }
  });
  function saveLocalDrafts(next:Row[]) {
    setDrafts(next);
    syncKeyRef.current=crypto.randomUUID();
    try {
      if(next.length) localStorage.setItem(draftKey,JSON.stringify(next));
      else localStorage.removeItem(draftKey);
    } catch {}
  }
  if(error)return <ErrorBlock error={error}/>;
  if(!data)return <p role="status">{copy("正在加载检查项…","Loading inspection task…")}</p>;
  const canExecute=actor.roles.includes("inspector");
  const canAdminOrder=actor.roles.some((r:string)=>["support","super_admin"].includes(r));
  const claimedByOther=Boolean(data.state==="IN_PROGRESS"&&data.assignee_id&&data.assignee_id!==actor.id);
  const writable=canExecute&&data.state==="IN_PROGRESS"&&data.assignee_id===actor.id;
  const completeness=data.completeness??{ok:true,missing:[]};
  const tolerances:Row[]=Array.isArray(data.tolerances)?data.tolerances:[];
  const minRequiredAttempts=(c:Row)=>c.type==="number"&&Number(data.content.measurement_policy?.attempts??0)>=2?2:1;
  const allChecks=data.components.flatMap((m:Row)=>
    data.content.checks.filter((c:Row)=>Boolean(data.group_id)||!c.component||c.component===m.id).map((c:Row)=>{
      const rowKey=`${m.id}:${c.key}`;
      const attempts=data.results.filter((r:Row)=>r.item_key===c.key&&r.component===m.id);
      const prev=attempts.find((r:Row)=>r.is_final)??attempts.at(-1);
      const retryNeeded=attempts.some((r:Row)=>r.details?.retry_required) && attempts.length<3;
      const recordedNumAttempts=attempts.filter((r:Row)=>r.status==="RECORDED"&&typeof r.typed_value==="number").length;
      const needsMoreAttempts=Boolean(c.type==="number"&&minRequiredAttempts(c)>=2&&prev?.status==="RECORDED"&&recordedNumAttempts<2);
      const needsEvidence=Boolean(c.evidence&&prev&&["RECORDED","OBSERVED_ISSUE"].includes(prev.status)&&!attempts.some((a:Row)=>(a.evidence_ids?.length??0)>0));
      const isIssue=Boolean(retryNeeded || prev?.details?.uncertain || (prev && ["OBSERVED_ISSUE","BLOCKED"].includes(prev.status)));
      const isDone=Boolean(prev && !retryNeeded && !needsMoreAttempts && !needsEvidence && !prev?.details?.uncertain);
      return {m,c,rowKey,attempts,prev,retryNeeded,needsMoreAttempts,needsEvidence,isIssue,isDone};
    })
  );
  const doneCount=allChecks.filter((x:Row)=>x.isDone).length;
  const issueCount=allChecks.filter((x:Row)=>x.isIssue).length;
  const pendingCount=allChecks.length-doneCount;
  const uploadDrafts=async()=>{
    const resolvedDrafts:Row[]=[];
    for(const d of drafts) {
      const draftItem={...d};
      if(draftItem.offline_photo?.dataUrl && (!draftItem.evidence_ids||!draftItem.evidence_ids.length)) {
        const f=dataUrlToFile(draftItem.offline_photo.dataUrl,draftItem.offline_photo.name,draftItem.offline_photo.mime);
        const mediaId=await upload(f,"shot");
        draftItem.evidence_ids=[mediaId];
      }
      delete draftItem.offline_photo;
      resolvedDrafts.push(draftItem);
    }
    return resolvedDrafts;
  };
  const syncAllDrafts=async()=>{
    if(!syncKeyRef.current) syncKeyRef.current=crypto.randomUUID();
    const resolvedDrafts=await uploadDrafts();
    try {
      await request("/staff/inspection-tasks/"+id+"/results","PUT",{revision:data.revision,results:resolvedDrafts},syncKeyRef.current);
      saveLocalDrafts([]);setDirtyRows({});reload();
    } catch(e) {
      if(e instanceof RequestError && e.code==="VERSION_CONFLICT") {
        const fresh=await request("/staff/inspection-tasks/"+id);
        setConflict({localRevision:data.revision,serverRevision:fresh.revision,message:e.message});
        return;
      }
      throw e;
    }
  };
  const df:Row=data.declared_fields??{};
  const refComponents=(data.components??[]).filter((m:Row)=>m.is_reference);
  const safeProductUrl=typeof data.product_url==="string"&&/^https?:\/\//i.test(data.product_url)?data.product_url:(typeof df.product_url==="string"&&/^https?:\/\//i.test(df.product_url)?df.product_url:null);
  const purchaseEvidences:Row[]=Array.isArray(data.purchase_evidences)?data.purchase_evidences:[];
  const refAttachments:Row[]=Array.isArray(data.reference_attachments)?data.reference_attachments:(Array.isArray(data.attachment_ids)?data.attachment_ids.map((mid:string)=>({id:mid,purpose:"reference_photo",name:null})):[]);
  const numericChecks=(data.content.checks??[]).filter((c:Row)=>c.type==="number");
  const requiredShots:Row[]=data.content.shots??[];
  const uploadedAngleSet=new Set((data.shots??[]).map((s:Row)=>`${s.component??"main"}:${s.shot_code}`));
  const serviceTitleText=(isZh?(data.service_title?.["zh-CN"]??data.service_title?.en):(data.service_title?.en??data.service_title?.["zh-CN"]))??copy("标准检查","Standard inspection");
  const categoryLabelText=(isZh?(data.category_labels?.["zh-CN"]??data.category_labels?.en):(data.category_labels?.en??data.category_labels?.["zh-CN"]))??"—";
  const stepPairs:[string,string,string][]=[
    ["prep","准备","Prep"],
    ["measure","测量","Measure"],
    ["visual","外观检查","Visual check"],
    ["compare","对比核对","Compare"],
  ];
  return <>
    {/* Layer 1: Top Task Context Bar */}
    <div className="page-head row">
      <div>
        <div className="actions" style={{marginBottom:4}}>
          <h1 className="code" style={{fontSize:"1.35rem",margin:0}}>{data.public_no}</h1>
          <Tag tone={data.state==="IN_PROGRESS"?"blue":data.state==="SUBMITTED"?"yellow":data.state==="QA_APPROVED"?"green":"outline"}>{label(data.state,locale)}</Tag>
          {tolerances.length>0?<Tag tone="blue">{copy(`客户公差模式 (${tolerances.length} 项)`, `Customer tolerance (${tolerances.length})`)}</Tag>:<Tag tone="gray">{copy("仅客观记录实测值","Actual measurements only")}</Tag>}
        </div>
        <p className="muted small" style={{margin:0}}>
          {copy("实物","Item")} <span className="code">{data.item_code??copy("对比组","Comparison group")}</span>
          {data.package_code&&<> · {copy("包裹","Parcel")} <span className="code">{data.package_code}</span></>}
          {data.location_code&&<> · {copy("库位","Location")} <span className="code">{data.location_code}</span></>}
          {data.receiving_code&&<> · {copy("客户","Customer")} <span className="code">{data.receiving_code}</span></>}
          {" · "}{serviceTitleText}
          {data.template_key&&<> · {copy("模板","Template")} <span className="code">{data.template_key} v{data.template_version??1}</span></>}
          {" · "}{copy("执行人：","Assignee: ")}<strong>{data.assignee_name??copy("待领取","Unclaimed")}</strong>
          {" · SLA "}{stamp(data.sla_due_at)}
        </p>
      </div>
      <div className="head-actions">
        <Tag>{online?copy("网络在线","Online"):copy("离线草稿模式","Offline draft mode")}</Tag>
        {drafts.length>0&&<Tag tone="yellow">{copy(`本地草稿 ${drafts.length} 项`, `${drafts.length} local draft(s)`)}</Tag>}
        {canAdminOrder&&<Link className="button sm" href={"/admin/orders/"+encodeURIComponent(data.public_no)}>{copy("查看订单工作台","View order desk")}</Link>}
        <Link className="button sm" href="/wh/inspection">{copy("返回检查队列","Back to queue")}</Link>
      </div>
    </div>
    {!canExecute&&<div className="notice" style={{marginBottom:12}}><strong>{copy("只读监督视图：","Read-only supervision: ")}</strong>{copy("按 OpenAPI 职责边界，检验领取、实测录入、机位拍照与提交仅限现场质检员（inspector）执行。","Claiming, recording measurements, standard shots, and submission are restricted to inspectors.")}</div>}
    {canExecute&&claimedByOther&&<div className="notice" style={{marginBottom:12}}><strong>{copy("并发领取锁生效（只读）：","Concurrent claim lock active (read-only): ")}</strong>{copy("本任务已由质检员","Claimed by inspector")} <strong>{data.assignee_name??data.assignee_id?.slice(0,8)}</strong> {copy("领取执行中，当前账号不可覆盖录入。","— your account cannot overwrite this task.")}</div>}
    {canExecute&&data.state==="SUBMITTED"&&<div className="notice" style={{marginBottom:12}}><strong>{copy("已提交等待 QA 复核：","Submitted for QA review: ")}</strong>{copy("检验任务已锁定不可编辑，可查看全部录入记录与证据。","Task is locked against edits; all recorded readings and evidence remain viewable.")}</div>}
    {data.review_feedback&&<div className="notice" style={{marginBottom:12,borderLeft:"4px solid #dc2626"}}><strong>{copy("QA 复核退回补正意见：","QA Review Feedback: ")}</strong>{data.review_feedback}</div>}

    {/* Layer 2: Unified Compact Requirements, Customer Notes, Reference Attachments & Tolerances */}
    <Panel title={copy("委托要求、申报资料与参考依据","Order Scope, Declarations & Reference Material")} subtitle={copy("紧凑展示商品申报、客户备注、参考附图/尺寸表与公差基准，无空白占位。","Shows product declaration, customer instructions, size charts/attachments, and tolerance baselines.")}>
      <div className="task-ctx-grid">
        <div className="task-ctx-cell"><small>{copy("品名 / 款号 SKU","Product / SKU")}</small><strong>{df.name||"—"} {df.sku_code||df.sample_code?<span className="code">({df.sku_code??df.sample_code})</span>:null}</strong></div>
        <div className="task-ctx-cell"><small>{copy("申报颜色 / 尺码","Declared Color / Size")}</small><strong>{[df.color_declared||df.color,df.size_label||df.size].filter(Boolean).join(" / ")||"—"}</strong></div>
        <div className="task-ctx-cell"><small>{copy("供应商 / 商品来源","Supplier / Source")}</small><strong>{df.supplier_alias||"—"}{safeProductUrl&&<> · <a href={safeProductUrl} target="_blank" rel="noreferrer noopener">{copy("参考链接 ↗","Product URL ↗")}</a></>}</strong></div>
        <div className="task-ctx-cell"><small>{copy("品类与检查要求","Category & Scope")}</small><strong>{categoryLabelText} · {serviceTitleText}</strong></div>
      </div>
      {(data.customer_notes||df.notes)&&<div className="task-notes-banner">
        {data.customer_notes&&<div><strong>{copy("客户整单特别要求：","Customer order notes: ")}</strong>{data.customer_notes}</div>}
        {df.notes&&<div style={{marginTop:data.customer_notes?4:0}}><strong>{copy("本品申报备注：","Item declaration notes: ")}</strong>{df.notes}</div>}
      </div>}
      {data.group_id&&data.components.filter((item:Row)=>!item.is_reference&&item.declared_fields?.notes).map((item:Row)=><p className="line-note" key={item.id}>
        <strong>{item.code} {copy("样品备注：","sample notes: ")}</strong>{item.declared_fields.notes}
      </p>)}
      {(refAttachments.length>0||purchaseEvidences.length>0)&&<div className="task-ref-strip">
        {refAttachments.map((att:Row,idx:number)=>{
          const purposeLabel=att.purpose==="size_chart"?copy("尺寸表","Size chart"):copy("参考照片","Reference photo");
          return <div className="task-ref-card" key={att.id??idx}>
            <div className="row"><Tag tone={att.purpose==="size_chart"?"blue":"outline"}>{purposeLabel}</Tag><small className="muted">#{idx+1}</small></div>
            <img src={`/api/v1/media/${att.id}/thumb`} alt={att.name||copy("客户参考附图","Customer reference file")} style={{width:"100%",height:92,objectFit:"cover",borderRadius:6,background:"#f1f5f9"}}/>
            <MediaButton ids={[att.id]} labels={[`${purposeLabel}${att.name?` · ${att.name}`:""}`]} label={att.name||copy("点击放大查看","Zoom")}/>
          </div>;
        })}
        {purchaseEvidences.filter(pe=>pe.media_id).map((pe:Row,idx:number)=><div className="task-ref-card" key={`pe-${idx}`}>
          <div className="row"><Tag tone="outline">{copy("采购凭证图","Purchase receipt")}</Tag><small className="muted">#{idx+1}</small></div>
          <img src={`/api/v1/media/${pe.media_id}/thumb`} alt={copy(`采购凭证 #${idx+1}`, `Purchase receipt #${idx+1}`)} style={{width:"100%",height:92,objectFit:"cover",borderRadius:6,background:"#f1f5f9"}}/>
          <MediaButton ids={[pe.media_id]} label={copy(`放大采购图 #${idx+1}`, `Zoom receipt #${idx+1}`)}/>
        </div>)}
        {purchaseEvidences.filter(pe=>typeof pe.url==="string"&&/^https?:\/\//i.test(pe.url)).map((pe,idx)=><div className="task-ref-card" key={`pel-${idx}`}>
          <Tag tone="outline">{copy("采购商品链接","Purchase URL")}</Tag>
          <a className="button sm" href={pe.url} target="_blank" rel="noreferrer noopener">{copy(`打开外部链接 #${idx+1} ↗`, `Open external URL #${idx+1} ↗`)}</a>
        </div>)}
      </div>}
      <div style={{marginTop:12}}>
        {tolerances.length>0?<>
          <strong className="small">{copy(`客户设定目标尺寸与公差范围 (${tolerances.length} 项 — 系统按此范围实时提示公差内/超公差)`, `Customer Targets & Tolerances (${tolerances.length} — live within/out-of-tolerance checks active)`)}</strong>
          <Table
            headers={[copy("测量项","Point"),copy("目标值","Target"),copy("允许上下限","Allowed Range"),copy("单位","Unit")]}
            rows={tolerances.map((t:Row)=>{
              const matchedCheck=(data.content.checks??[]).find((ck:Row)=>ck.key===t.point_code);
              const ptName=matchedCheck?(isZh?(matchedCheck.zh??matchedCheck.label):matchedCheck.label):null;
              return [
                ptName??<span className="code">{t.point_code}</span>,
                <strong key="tg" className="code">{t.target??"—"}</strong>,
                <span key="rg" className="code">{t.min??"—"} ~ {t.max??"—"}</span>,
                t.unit??matchedCheck?.unit??"—",
              ];
            })}
          />
        </>:<div className="notice" style={{margin:0}}>
          <strong>{copy("客观记录模式（Record actual measurements only）：","Objective measurement mode (Record actual measurements only): ")}</strong>{copy("客户未设置公差上下限，仅需忠实记录实测值，系统不产生合格/不合格误判（双次测量差值 > 0.5 cm 仍触发第 3 次复测）。","No tolerances set — record factual readings cleanly without pass/fail judgment (re-measurement still triggers if delta > 0.5 cm).")}
        </div>}
      </div>
    </Panel>

    {Array.isArray(data.pending_approved_instructions)&&data.pending_approved_instructions.length>0&&<div className="notice" style={{marginBottom:12,borderLeft:"4px solid #d97706"}}>
      <strong>{copy(`待绑定已批准追加指令 (${data.pending_approved_instructions.length} 项)：`, `Approved Supplemental Instructions Pending Apply (${data.pending_approved_instructions.length}): `)}</strong>
      {copy("客户/运营已批准范围或费用授权，请待管理员/仓管在指令工作台执行 ","Scope/fee approved — await admin/warehouse supervisor to run ")}<span className="code">Instruction.apply</span>{copy(" 绑定任务版本后再执行。"," before execution.")}
    </div>}

    {Array.isArray(data.applied_instructions)&&data.applied_instructions.length>0&&<Panel title={`${copy("已绑定生效追加指令","Applied Supplemental Instructions")} (${data.applied_instructions.length})`} subtitle={copy("已绑定本任务版本且含核对后译文与客户原文，质检员须阅读并确认已读。","Bound to this task revision with verified translation and customer original; inspectors must acknowledge reading.")}>
      <div style={{display:"grid",gap:10}}>
        {data.applied_instructions.map((ai:Row)=><div className="card" key={String(ai.binding_id)} style={{padding:10}}>
          <div className="row" style={{justifyContent:"space-between",gap:8,flexWrap:"wrap"}}>
            <div>
              <strong className="code">{String(ai.instruction_public_no)}</strong> · {String(ai.category)} ·{" "}
              <Tag tone="blue">{String(ai.binding_mode)}</Tag>
              {ai.requires_retest_attempt&&<Tag tone="red">{copy("需复测尝试 (Retest Required)","Retest Required")}</Tag>}
              {ai.objective_measurement_only&&<Tag tone="outline">{copy("仅记录实测","Measurements only")}</Tag>}
              {ai.destructive_test_risk&&<Tag tone="red">{copy("破坏性风险","Destructive risk")}</Tag>}
            </div>
            <span className="small muted code">Task rev {String(ai.task_revision_before)} → {String(ai.task_revision_after)}</span>
          </div>
          {ai.staff_translation_text&&<p style={{marginTop:6}}><strong>{copy(`员工译文 (${String(ai.staff_translation_locale??"zh-CN")})：`, `Staff translation (${String(ai.staff_translation_locale??"zh-CN")}): `)}</strong>{String(ai.staff_translation_text)}</p>}
          <p className="small muted" style={{marginTop:4}}><strong>{copy(`客户原文 (${String(ai.original_locale)})：`, `Customer original (${String(ai.original_locale)}): `)}</strong>{String(ai.original_text)}</p>
          {Array.isArray(ai.attachment_media_ids)&&ai.attachment_media_ids.length>0&&<div className="actions" style={{marginTop:6}}>
            <MediaButton ids={ai.attachment_media_ids.map(String)} label={copy(`查看参考附件 (${ai.attachment_media_ids.length})`, `View reference attachments (${ai.attachment_media_ids.length})`)}/>
          </div>}
          <div className="row" style={{justifyContent:"space-between",marginTop:8,gap:8,flexWrap:"wrap"}}>
            <span className="small muted">
              {copy("应用时间:","Applied:")} {String(ai.applied_at).slice(0,19)} {ai.acknowledged_at?copy(`· 已由 ${String(ai.acknowledged_by_name??"员工")} 于 ${String(ai.acknowledged_at).slice(0,19)} 确认已读`, `· Acknowledged by ${String(ai.acknowledged_by_name??"staff")} at ${String(ai.acknowledged_at).slice(0,19)}`):copy("· 尚未确认已读","· Pending acknowledgement")}
            </span>
            {!ai.acknowledged_at&&<Action primary run={async()=>{
              await request(`/staff/inspection-tasks/${id}/instructions/${String(ai.binding_id)}/acknowledge`,"POST",{expected_task_revision:Number(data.revision)});
              reload();
            }}>{copy("确认已读 (Acknowledge)","Acknowledge")}</Action>}
          </div>
        </div>)}
      </div>
    </Panel>}

    <OperationNotes notes={data.operation_notes??[]} reload={reload} writePath={data.state!=="VOID"&&
      (data.assignee_id===actor.id||actor.roles.some((r:string)=>["reviewer","warehouse_admin","super_admin"].includes(r)))
      ?`/staff/inspection-tasks/${id}/operation-notes`:undefined}/>

    {refComponents.length>0&&<Panel title={copy("确认样对比基准 (Golden Sample Baseline)","Golden Sample Baseline")} subtitle={copy("将待检样品与以下封存确认样进行实测尺寸与外观横向对照。","Compare incoming samples side-by-side against these sealed Golden Samples.")}>
      <div className="actions" style={{flexWrap:"wrap"}}>
        {refComponents.map((rc:Row)=><div className="card" key={rc.id}>
          <strong className="code">{rc.code}</strong> · {copy("确认样专柜","Vault bin")} <span className="code">{rc.location_code??"—"}</span> · {copy("铅封","Seal")} <span className="code">{rc.seal_code??"—"}</span>
          {rc.declared_fields?.name&&<div className="small muted">{rc.declared_fields.name} {rc.declared_fields.color_declared??""} {rc.declared_fields.size_label??""}</div>}
        </div>)}
      </div>
    </Panel>}
    {data.group_id&&data.components.length>=2&&numericChecks.length>0&&<Panel title={copy("多件 / 确认样横向对比实测矩阵","Multi-Sample / Golden Sample Measurement Matrix")} subtitle={copy("实时汇总各对照件最终数值并计算最大极差（Max - Min）。","Aggregates final readings across samples and computes the Max - Min delta.")}>
      <Table
        headers={[
          copy("测量检查项","Measurement check"),
          copy("客户目标/公差","Target / tolerance"),
          ...data.components.map((m:Row)=>m.is_reference?`${m.code} (${copy("确认样","Ref")})`:m.code),
          copy("实测极差","Delta (Max - Min)"),
        ]}
        rows={numericChecks.map((nc:Row)=>{
          const tol=tolerances.find(t=>t.point_code===nc.key);
          const vals=data.components.map((m:Row)=>{
            const atts=data.results.filter((r:Row)=>r.component===m.id&&r.item_key===nc.key);
            const fin=atts.find((r:Row)=>r.is_final)??atts.at(-1);
            return fin?.status==="RECORDED"&&typeof fin?.typed_value==="number"?Number(fin.typed_value):null;
          });
          const validNums=vals.filter((v:number|null):v is number=>v!==null);
          const diff=validNums.length>=2?Math.round((Math.max(...validNums)-Math.min(...validNums))*1000)/1000:null;
          return [
            <span key="l">{isZh?(nc.zh??nc.label):nc.label}</span>,
            tol?<span key="t" className="code">{tol.target??"—"} [{tol.min??"—"}~{tol.max??"—"}]</span>:<span key="t" className="muted">—</span>,
            ...vals.map((v:number|null,idx:number)=><span key={idx} className="code">{v!==null?`${v}${nc.unit?" "+nc.unit:""}`:copy("待测","Pending")}</span>),
            <strong key="d" className="code">{diff!==null?`${diff}${nc.unit?" "+nc.unit:""}`:"—"}</strong>,
          ];
        })}
      />
    </Panel>}
    {conflict&&<Panel title={copy("断网重连与版本冲突处理","Offline Reconnect & Version Conflict")}>
      <p className="notice">{copy(`检测到服务端版本已更新（本机基线 v${conflict.localRevision} vs 服务端 v${conflict.serverRevision}）：`, `Server revision advanced (local baseline v${conflict.localRevision} vs server v${conflict.serverRevision}): `)}{conflict.message}</p>
      <div className="actions">
        <Action primary run={async()=>{
          const fresh=await request("/staff/inspection-tasks/"+id);
          const resolved=await uploadDrafts();
          await request("/staff/inspection-tasks/"+id+"/results","PUT",{revision:fresh.revision,results:resolved});
          saveLocalDrafts([]);setDirtyRows({});setConflict(null);reload();
        }}>{copy(`拉取最新基线并上传照片合并草稿（${drafts.length} 项）`, `Fetch latest revision & merge drafts (${drafts.length})`)}</Action>
        <Action run={async()=>{saveLocalDrafts([]);setConflict(null);reload();}}>{copy("放弃本机草稿并采用服务端版本","Discard local drafts & use server version")}</Action>
      </div>
    </Panel>}
    {drafts.length>0&&!conflict&&writable&&<Panel title={copy("本机离线草稿与待同步队列","Local Offline Drafts Queue")}>
      <p className="muted small">{copy(`已暂存 ${drafts.length} 条检查项结果在本机浏览器（归属当前账号 ${actor.id.slice(0,8)}），恢复在线后可幂等批量上传照片并写入服务端。`, `${drafts.length} local draft(s) stored in this browser for account ${actor.id.slice(0,8)}; sync idempotently when online.`)}</p>
      <div className="actions">
        <Action primary run={syncAllDrafts}>{copy("立即同步全部本机草稿","Sync all local drafts now")}</Action>
        <Action run={async()=>saveLocalDrafts([])}>{copy("清空本机草稿","Clear local drafts")}</Action>
      </div>
    </Panel>}
    {(data.sibling_tasks?.length??0)>1&&<Panel title={copy("同单逐件任务切换与扫码跳转","Sibling Tasks in Order & Scan Switch")}>
      <Form inline label={copy("扫码切换样品","Scan to switch item")} run={async f=>{
        const hit=await request("/staff/inspection-tasks/lookup?"+new URLSearchParams({code:text(f,"item_scan"),order_id:data.order_id}));
        location.assign("/wh/task/"+hit.task_id);
      }}><Field name="item_scan" label={copy("扫描同单样品码 S39204","Scan order item code S39204")}/></Form>
      <div className="actions" style={{flexWrap:"wrap",marginTop:8}}>
        {data.sibling_tasks.map((st:Row)=><Link key={st.id} className={st.id===id?"button primary sm":"button sm"} href={"/wh/task/"+st.id}>
          {st.item_code??(copy("位置 #","Pos #")+(st.position??""))}{st.declared_fields?.size_label?` (${st.declared_fields.size_label})`:""} · {label(st.state,locale)}
        </Link>)}
      </div>
    </Panel>}
    {data.state==="READY"&&canExecute&&<div className="actions" style={{marginBottom:12}}>
      <Action primary run={async()=>{await request("/staff/inspection-tasks/"+id+"/start","POST",{revision:data.revision});reload();}}>{copy("领取并开始执行质检","Claim & Start Inspection")}</Action>
    </div>}

    {/* Layer 3: Primary Inspection Execution Area */}
    <Panel title={copy("检查进度、必拍机位与快速筛选","Inspection Progress, Required Shots & Quick Filters")}>
      <div className="row">
        <div>
          <strong>{copy(`已完成 ${doneCount} / ${allChecks.length} 项检查`, `Completed ${doneCount} / ${allChecks.length} checks`)}</strong>
          <span className="muted"> · {copy(`必拍机位 ${uploadedAngleSet.size} / ${requiredShots.length} 张 · 剩余待补齐 ${completeness.missing.length} 项 · 回车可快速保存数值并跳下一项`, `Required shots ${uploadedAngleSet.size} / ${requiredShots.length} · Remaining missing ${completeness.missing.length} · Press Enter to save numeric value & advance`)}</span>
        </div>
        <div className="actions">
          {([
            ["all",copy(`全部 (${allChecks.length})`, `All (${allChecks.length})`)],
            ["pending",copy(`待录入 (${pendingCount})`, `Pending (${pendingCount})`)],
            ["issue",copy(`异常/复测 (${issueCount})`, `Issues / rechecks (${issueCount})`)],
            ["done",copy(`已完成 (${doneCount})`, `Done (${doneCount})`)],
          ] as const).map(([key,txt])=><button
            key={key}
            type="button"
            className={"button sm"+(checkFilter===key?" primary":"")}
            onClick={()=>setCheckFilter(key)}
          >{txt}</button>)}
        </div>
      </div>
    </Panel>
    {writable&&<Panel title={copy("分步作业真实时钟计时（无固定60秒预设）","Actual Step Clock Timing (Live Clock)")}>
      <div className="actions" style={{flexWrap:"wrap",gap:8}}>
        {stepPairs.map(([code,nameZh,nameEn])=>{
          const open=(data.step_timings??[]).find((s:Row)=>s.step_code===code&&s.operator_id===actor.id&&!s.ended_at);
          return <Action key={code} primary={Boolean(open)} run={async()=>{
            await request("/staff/inspection-tasks/"+id+"/steps","POST",{step_code:code,action:open?"stop":"start"});reload();
          }}>{open?copy(`停止 ${nameZh} 计时`, `Stop ${nameEn}`):copy(`开始 ${nameZh} 计时`, `Start ${nameEn}`)}</Action>;
        })}
      </div>
      {(data.step_timings?.length??0)>0&&<p className="muted small">{copy("已记录步骤：","Recorded steps: ")}{data.step_timings.map((s:Row)=>s.ended_at?`${s.step_code}(${s.seconds??0}s)`:copy(`${s.step_code}(进行中)`, `${s.step_code}(in progress)`)).join(", ")}</p>}
    </Panel>}
    {data.content.measure_conditions&&<div className="notice"><strong>{copy("测量与拍摄条件","Measurement & Photo Conditions")}</strong><p>{data.content.measure_conditions}</p></div>}
    {data.content.diagram&&<details className="panel" id="task-diagram">
      <summary style={{cursor:"pointer",fontWeight:700}}>{copy("查看标准测量部位与机位示意图","View Standard Measurement & Camera Shot Diagram")}</summary>
      <div className="row" style={{alignItems:"center",gap:16,flexWrap:"wrap",marginTop:10}}>
        <img src={data.content.diagram} alt={copy("标准测量部位示意图","Standard measurement guide diagram")} style={{maxWidth:360,border:"1px solid #cbd5e1",borderRadius:8,background:"#fff"}}/>
        <div className="small muted">
          <p><strong>{copy("示意图操作规范：","Diagram measurement rules:")}</strong></p>
          <ul>
            <li>{copy("严格按红色标注线所示起止点自然平铺无拉伸测量。","Measure flat without stretching strictly between the red landmark markers.")}</li>
            <li>{copy("每个数值尺寸项需连续测量 2 次（差值 ≤0.5cm 默认采用第 1 次实测值；超差触发第 3 次复测，系统按最接近两值的较早值，等距取中位数作为最终值）。","Record 2 consecutive readings per measurement point (delta <= 0.5 cm uses #1; larger variance triggers #3 and selects the closer earlier pair or median).")}</li>
            <li>{copy("发现瑕疵部位请选择对应部位编码，并在照片上进行非破坏性框选标注（保留原图不覆写）。","Select the garment zone code for any defect and apply non-destructive coordinate boxes (original image stays unaltered).")}</li>
          </ul>
        </div>
      </div>
    </details>}
    {data.components.map((m:Row)=><Panel key={m.id} title={`${copy("检验项与实测录入","Checks & Measurements")} · ${m.id==="main"?(data.item_code??copy("实物","Item")):m.code}`}>
      {data.content.checks.filter((c:Row)=>Boolean(data.group_id)||!c.component||c.component===m.id).map((c:Row,idxInComp:number,compChecks:Row[])=>{
        const rowKey=`${m.id}:${c.key}`;
        const nextPending=compChecks.slice(idxInComp+1).find((nc:Row)=>{
          const atts=data.results.filter((r:Row)=>r.item_key===nc.key&&r.component===m.id);
          return !atts.length;
        });
        const nextFocusKey=nextPending?`${m.id}:${nextPending.key}`:null;
        const attempts=data.results.filter((r:Row)=>r.item_key===c.key&&r.component===m.id);
        const prev=attempts.find((r:Row)=>r.is_final)??attempts.at(-1);
        const retryNeeded=attempts.some((r:Row)=>r.details?.retry_required) && attempts.length<3;
        const recordedNumAttempts=attempts.filter((r:Row)=>r.status==="RECORDED"&&typeof r.typed_value==="number").length;
        const needsMoreAttempts=Boolean(c.type==="number"&&minRequiredAttempts(c)>=2&&prev?.status==="RECORDED"&&recordedNumAttempts<2);
        const needsEvidence=Boolean(c.evidence&&prev&&["RECORDED","OBSERVED_ISSUE"].includes(prev.status)&&!attempts.some((a:Row)=>(a.evidence_ids?.length??0)>0));
        const isIssue=Boolean(retryNeeded || prev?.details?.uncertain || (prev && ["OBSERVED_ISSUE","BLOCKED"].includes(prev.status)));
        const isDone=Boolean(prev && !retryNeeded && !needsMoreAttempts && !needsEvidence && !prev?.details?.uncertain);
        const currentAnnotations:DefectAnnotation[]=annotationsByKey[rowKey]??(Array.isArray(prev?.details?.annotations)?prev.details.annotations:[]);
        const tol=tolerances.find((t:Row)=>t.point_code===c.key);
        if(checkFilter==="pending" && isDone) return null;
        if(checkFilter==="done" && !isDone) return null;
        if(checkFilter==="issue" && !isIssue) return null;
        const collapsed=isDone && !expandedKeys[rowKey];
        const checkHeading=isZh?(c.zh?`${c.zh} · ${c.label}`:c.label):c.label;
        if(collapsed) {
          const compactReading=prev.typed_value!=null?`${prev.typed_value}${prev.unit?" "+prev.unit:""}`:(prev.reason??copy("已记录","Recorded"));
          return <div className="check-compact-row" key={c.key} id={`comp-${m.id}-${c.key}`}>
            <div>
              <strong>{checkHeading}</strong>{" "}
              <Tag tone={isIssue?"yellow":"green"}>{prev.status}</Tag>{" "}
              <span className="code">{compactReading}</span>
              {currentAnnotations.length>0&&<> <Tag tone="red">{copy(`标注 ${currentAnnotations.length} 处`, `${currentAnnotations.length} bbox`)}</Tag></>}
            </div>
            <div className="actions">
              {prev.evidence_ids?.length>0&&<MediaButton ids={prev.evidence_ids} annotations={currentAnnotations} label={copy(`证据照 (${prev.evidence_ids.length})`, `Photos (${prev.evidence_ids.length})`)}/>}
              {writable&&<button type="button" className="button sm" onClick={()=>setExpandedKeys(s=>({...s,[rowKey]:true}))}>{copy("展开修改 / 复测","Expand / recheck")}</button>}
            </div>
          </div>;
        }
        const templateParts:Array<string|{code?:string;label?:string}>=Array.isArray(data.content.parts)?data.content.parts:[];
        const partLabelMap=new Map<string,string>(templateParts.map(p=>typeof p==="string"?[p,p]:[String(p.code??p.label??""),String(p.label??p.code??"")]));
        const rawParts:Array<string|{code?:string;label?:string}>=c.parts?.length?c.parts:templateParts;
        const availParts:string[]=rawParts.map(p=>typeof p==="string"?p:String(p.code??p.label??"")).filter(Boolean);
        const availPartChoices=availParts.map(p=>({id:p,label:partLabelMap.get(p)??p}));
        const nextAttemptNum=(attempts.at(-1)?.attempt??0)+1;
        const typedNumStr=liveNumeric[rowKey]??"";
        const parsedLiveNum=typedNumStr!==""&&Number.isFinite(Number(typedNumStr))?Number(typedNumStr):null;
        const liveOutOfRange=tol&&parsedLiveNum!==null&&((typeof tol.min==="number"&&parsedLiveNum<tol.min)||(typeof tol.max==="number"&&parsedLiveNum>tol.max));
        const liveDev=tol&&typeof tol.target==="number"&&parsedLiveNum!==null?Math.round((parsedLiveNum-tol.target)*1000)/1000:null;
        const attempt1Val=attempts[0]?.status==="RECORDED"&&typeof attempts[0]?.typed_value==="number"?Number(attempts[0].typed_value):null;
        const liveAttemptDelta=attempt1Val!==null&&nextAttemptNum>=2&&parsedLiveNum!==null?Math.round(Math.abs(parsedLiveNum-attempt1Val)*1000)/1000:null;
        const numDefaultVal=c.type==="number"&&attempts.length>0?"":(prev?.typed_value??"");
        return <div className="card" key={c.key} id={`comp-${m.id}-${c.key}`}>
          <div className="row">
            <div>
              <h3 style={{margin:0}}>{checkHeading}</h3>
              <p className="muted small" style={{margin:"4px 0 0"}}>
                {c.method}{c.unit?copy(` · 单位 ${c.unit}`, ` · unit ${c.unit}`):""}
                {c.diagram&&!c.diagram.startsWith("/")&&<> · <a href="#task-diagram">{copy("参考示意图","Reference diagram")}</a></>}
              </p>
            </div>
            <div className="actions">
              {writable && c.type!=="number" && !c.evidence && !prev && <Action sm run={async()=>{
                const payload={item_key:c.key,component:m.id,attempt:1,status:"NOT_OBSERVED",is_final:true,method:c.method};
                if(!online) { saveLocalDrafts([...drafts,payload]); return; }
                const key=attemptKeysRef.current[rowKey+":quick"]??=crypto.randomUUID();
                await request("/staff/inspection-tasks/"+id+"/results","PUT",{revision:data.revision,results:[payload]},key);
                delete attemptKeysRef.current[rowKey+":quick"];
                if(nextFocusKey) focusNextKeyRef.current=nextFocusKey;
                reload();
              }}>{copy("快速记为未见异常","Quick mark No Issue")}</Action>}
              {isDone&&<button type="button" className="button sm" onClick={()=>setExpandedKeys(s=>({...s,[rowKey]:false}))}>{copy("收起","Collapse")}</button>}
            </div>
          </div>
          {c.diagram&&c.diagram.startsWith("/")&&<div style={{margin:"8px 0"}}><img src={c.diagram} alt={`${checkHeading} ${copy("示意图","diagram")}`} style={{maxWidth:240,border:"1px solid #cbd5e1",borderRadius:6,background:"#fff"}}/></div>}
          {(tol||liveAttemptDelta!==null)&&<div className="actions" style={{margin:"6px 0",flexWrap:"wrap"}}>
            {tol?<Tag tone="blue">{copy("客户目标","Target")} {tol.target??"—"} {tol.unit??c.unit??""} · {copy("公差","Tol")} [{tol.min??"—"} ~ {tol.max??"—"}]</Tag>:<Tag tone="gray">{copy("仅记录实测值","Measurements only")}</Tag>}
            {liveDev!==null&&<Tag tone={liveOutOfRange?"red":"green"}>{liveOutOfRange?copy("超公差","Out of tolerance"):copy("公差内","Within tolerance")} ({liveDev>0?`+${liveDev}`:liveDev} {tol?.unit??c.unit??""})</Tag>}
            {liveAttemptDelta!==null&&<Tag tone={liveAttemptDelta>0.5?"yellow":"green"}>{copy("与第1次差值","Delta vs #1")} {liveAttemptDelta} {c.unit??""}{liveAttemptDelta>0.5?copy(" (超 0.5cm 将触发第3次复测)"," (> 0.5 cm triggers #3 recheck)"):""}</Tag>}
          </div>}
          {needsMoreAttempts&&<p className="notice">{copy("该数值检查项需连续测量 2 次（已完成第 1 次，请继续录入第 2 次实测值）。","Requires 2 consecutive measurements (#1 done — enter reading #2).")}</p>}
          {needsEvidence&&<p className="notice">{copy("该检查项要求必拍证据照片，请上传照片后再提交任务。","This check requires an evidence photo before task submission.")}</p>}
          {attempts.length>0&&<p className="small">
            {copy("历史记录：","Attempts: ")}{attempts.map((a:Row)=>`#${a.attempt}: ${a.status}${a.typed_value!=null?" "+a.typed_value+(a.unit??""):""}${a.details?.derived_circumference?copy(` (推算周长 ${a.details.derived_circumference}cm)`, ` (circ. ${a.details.derived_circumference}cm)`):""}${a.is_final?copy(" [最终值]"," [Final]"):""}`).join(" | ")}
          </p>}
          {retryNeeded&&<p className="notice">{copy("两次测量差值超过阈值，请录入第 3 次复测值。","Delta exceeded threshold — record reading #3.")}</p>}
          {prev?.details?.uncertain&&<p className="notice">{copy("三次测量均超阈值，已取中位数并标记为不确定值（需填写原因说明）。","All 3 readings varied beyond threshold — median adopted and marked uncertain (note required).")}</p>}
          {prev?.evidence_ids?.[0]&&writable&&<div style={{marginBottom:10}}>
            <DefectAnnotator
              mediaId={prev.evidence_ids[0]}
              annotations={currentAnnotations}
              onChange={next=>setAnnotationsByKey(s=>({...s,[rowKey]:next}))}
            />
          </div>}
          {writable&&<Form key={`${rowKey}-${attempts.length}-${prev?.id??"new"}`} label={copy(`保存第 ${nextAttemptNum} 次录入`, `Save attempt #${nextAttemptNum}`)} run={async f=>{
            const status=text(f,"status"),value=text(f,"value"),reason=text(f,"reason"),photo=f.get("photo");
            const severity=text(f,"severity"),partCode=text(f,"part_code"),offlineSave=checked(f,"save_offline");
            const isOffline=offlineSave||!online;
            if(status==="RECORDED"&&!value)throw new Error(copy("录入实际值，或明确选择无法检查。","Enter an observed reading or choose Blocked/Not Tested."));
            let evidence:string[]=prev?.evidence_ids??[];
            let offlinePhoto:{name:string;mime:string;dataUrl:string}|undefined;
            if(photo instanceof File && photo.size>0) {
              if(isOffline) {
                if(photo.size>3.5*1024*1024) throw new Error(copy("离线缓存照片不能超过 3.5MB，请先暂存数值/说明，联网后补传照片。","Offline cached photos cannot exceed 3.5 MB — save reading offline first and upload photo once online."));
                offlinePhoto={name:photo.name,mime:photo.type||"image/jpeg",dataUrl:await readFileAsDataUrl(photo,copy("读取离线照片失败。","Failed to read offline photo."))};
              } else {
                const uploadedId=await upload(photo,"shot");
                evidence=[uploadedId];
              }
            }
            const typed=c.type==="number"?Number(value):c.type==="boolean"?value==="true":value;
            const details:Record<string,unknown>={
              ...(severity?{severity}:{}),
              ...(partCode?{part_code:partCode}:{}),
              ...(reason?{note:reason}:{}),
              ...(currentAnnotations.length?{annotations:currentAnnotations}:{}),
            };
            const payload:Row={
              item_key:c.key,component:m.id,attempt:nextAttemptNum,status,is_final:true,method:c.method,
              ...(status==="RECORDED"?{typed_value:typed,...(c.unit?{unit:c.unit}:{})}:{}),
              ...(reason?{reason}:{}),
              ...(Object.keys(details).length?{details}:{}),
              ...(evidence.length?{evidence_ids:evidence}:{}),
              ...(offlinePhoto?{offline_photo:offlinePhoto}:{}),
            };
            if(isOffline) {
              saveLocalDrafts([...drafts.filter(d=>!(d.item_key===payload.item_key&&d.component===payload.component&&d.attempt===payload.attempt)),payload]);
              setDirtyRows(s=>({...s,[rowKey]:false}));
              return;
            }
            const attemptKey=attemptKeysRef.current[`${rowKey}:${nextAttemptNum}`]??=crypto.randomUUID();
            try {
              await request("/staff/inspection-tasks/"+id+"/results","PUT",{revision:data.revision,results:[payload]},attemptKey);
              delete attemptKeysRef.current[`${rowKey}:${nextAttemptNum}`];
              setLiveNumeric(s=>{const n={...s};delete n[rowKey];return n;});
              setDirtyRows(s=>({...s,[rowKey]:false}));
              setExpandedKeys(s=>({...s,[rowKey]:false}));
              if(nextFocusKey) focusNextKeyRef.current=nextFocusKey;
              reload();
            } catch(e) {
              if(e instanceof RequestError && e.code==="VERSION_CONFLICT") {
                saveLocalDrafts([...drafts,payload]);
                const fresh=await request("/staff/inspection-tasks/"+id);
                setConflict({localRevision:data.revision,serverRevision:fresh.revision,message:e.message});
                return;
              }
              throw e;
            }
          }}>
            <Select name="status" label={copy("结果","Status")} value={prev?.status??"RECORDED"} choices={[
              {id:"RECORDED",label:copy("已测量或观察","Recorded / observed")},
              {id:"OBSERVED_ISSUE",label:copy("发现问题","Issue observed")},
              {id:"NOT_OBSERVED",label:copy("未观察到问题","Not observed")},
              {id:"NOT_TESTED",label:copy("未检查","Not tested")},
              {id:"NOT_APPLICABLE",label:copy("不适用","Not applicable (N/A)")},
              {id:"BLOCKED",label:copy("无法继续","Blocked")},
            ]}/>
            {c.type==="boolean"?<Select name="value" label={copy("观察值","Observed value")} required={false} value={prev?.typed_value!=null?String(prev.typed_value):""} choices={[{id:"true",label:copy("是","Yes")},{id:"false",label:copy("否","No")}]}/>:
              <label>{copy("实际值","Measured value")}{c.unit?` (${c.unit})`:""}<input
                ref={el=>{inputRefs.current[rowKey]=el;}}
                name="value"
                type={c.type==="number"?"number":"text"}
                step="any"
                defaultValue={numDefaultVal}
                onChange={e=>{setLiveNumeric(s=>({...s,[rowKey]:e.target.value}));setDirtyRows(s=>({...s,[rowKey]:Boolean(e.target.value.trim())}));}}
                onKeyDown={e=>{if(e.key==="Enter"){e.preventDefault();e.currentTarget.form?.requestSubmit();}}}
              /></label>}
            <Select name="severity" label={copy("严重度（发现问题时必填）","Severity (required for issues)")} required={false} choices={[
              {id:"attention",label:copy("Attention（需留意）","Attention (minor observation)")},
              {id:"material_issue",label:copy("Material issue（明显缺陷）","Material issue (defect)")},
              {id:"uncertain",label:copy("Uncertain（不确定）","Uncertain")},
            ]}/>
            {availPartChoices.length>0&&<Select name="part_code" label={copy("缺陷部位","Garment zone / part")} required={false} choices={availPartChoices}/>}
            <Field name="reason" label={copy("观察说明或缺测原因（支持中文录入，复核时译为英文）","Observation or skip reason (Chinese input translated in QA review)")} value={prev?.reason??""} required={false}/>
            <label>{copy("证据照片","Evidence photo")}{c.evidence?copy("（提交前必填）"," (required before submit)"):""}<FileInput name="photo" accept="image/*"/></label>
            <label className="check"><input type="checkbox" name="save_offline"/>{copy("暂存到本机离线队列（稍后批量同步）","Save to local offline queue (batch sync later)")}</label>
          </Form>}
        </div>;
      })}
      {(data.content.shots??[]).filter((s:Row)=>Boolean(data.group_id)||!s.component||s.component===m.id).length>0&&<div style={{marginTop:14}}>
        <h3>{copy(`必拍机位拍照清单（组件：${m.id==="main"?(data.item_code??"主件"):m.code}）`, `Required Standard Camera Shots (${m.id==="main"?(data.item_code??"Item"):m.code})`)}</h3>
        <div className="task-shots-grid">
          {(data.content.shots??[]).filter((s:Row)=>Boolean(data.group_id)||!s.component||s.component===m.id).map((s:Row)=>{
            const matchingShots=(data.shots??[]).filter((x:Row)=>x.shot_code===s.code&&(x.component??"main")===m.id);
            const shotLabel=isZh?(s.zh??s.name):(s.name??s.zh);
            return <div className="card" key={s.code} id={`comp-${m.id}-${s.code}`}>
              <div className="row" style={{marginBottom:6}}>
                <strong>{shotLabel} · <span className="code">{s.code}</span></strong>
                {matchingShots.length>0?<Tag tone="green">{copy(`已传 ${matchingShots.length} 张`, `${matchingShots.length} uploaded`)}</Tag>:<Tag tone="yellow">{copy("必拍待传","Required")}</Tag>}
              </div>
              {matchingShots.length>0&&<div className="actions" style={{marginBottom:8,flexWrap:"wrap"}}>
                {matchingShots.map((sh:Row,i:number)=><img key={sh.id} src={`/api/v1/media/${sh.id}/thumb`} alt={`${shotLabel} #${i+1}`} style={{width:72,height:54,objectFit:"cover",borderRadius:5,border:"1px solid var(--border)"}}/>)}
                <MediaButton ids={matchingShots.map((sh:Row)=>sh.id)} labels={matchingShots.map((_:Row,i:number)=>`${shotLabel} (${s.code}) #${i+1}`)} label={copy(`查看机位照 (${matchingShots.length})`, `View shots (${matchingShots.length})`)}/>
              </div>}
              {writable&&<Form label={matchingShots.length>0?copy("补拍并追加该机位照","Add another shot"):copy("上传必拍机位照","Upload required shot")} run={async f=>{
                const mediaId=await upload(f.get("photo"),"shot");
                await request("/staff/inspection-tasks/"+id+"/shots","POST",{revision:data.revision,component:m.id,shot_code:s.code,media_id:mediaId});
                reload();
              }}><Photo label={copy("选择或拍摄机位照","Select or capture shot")}/></Form>}
            </div>;
          })}
        </div>
      </div>}
    </Panel>)}
    {data.group_id&&(data.content.order_shots?.length??0)>0&&<Panel title={copy("对比组同框必拍照","Group Side-by-Side Required Shots")}>
      <div className="task-shots-grid">
        {data.content.order_shots.map((code:string)=>{
          const matchingGroup=(data.shots??[]).filter((x:Row)=>x.shot_code===code&&["group","order","main",null].includes(x.component));
          return <div className="card" key={code} id={`comp-group-${code}`}>
            <div className="row" style={{marginBottom:6}}>
              <strong>{copy("对比组机位：","Group shot: ")}<span className="code">{code}</span></strong>
              {matchingGroup.length>0?<Tag tone="green">{copy(`已传 ${matchingGroup.length} 张`, `${matchingGroup.length} uploaded`)}</Tag>:<Tag tone="yellow">{copy("待传","Pending")}</Tag>}
            </div>
            {matchingGroup.length>0&&<div className="actions" style={{marginBottom:8}}>
              <MediaButton ids={matchingGroup.map((x:Row)=>x.id)} labels={matchingGroup.map((_:Row,i:number)=>`${copy("对比组","Group")} (${code}) #${i+1}`)} label={copy(`查看对比组照 (${matchingGroup.length})`, `View group shots (${matchingGroup.length})`)}/>
            </div>}
            {writable&&<Form label={copy("上传对比组照","Upload group shot")} run={async f=>{
              const mediaId=await upload(f.get("photo"),"shot");
              await request("/staff/inspection-tasks/"+id+"/shots","POST",{revision:data.revision,component:"group",shot_code:code,media_id:mediaId});
              reload();
            }}><Photo label={copy("拍摄并排对比照","Capture side-by-side comparison")}/></Form>}
          </div>;
        })}
      </div>
    </Panel>}
    <Panel title={copy("提交前完整性检查","Pre-Submission Completeness Check")}>
      {completeness.ok&&drafts.length===0?<p><Tag tone="green">{copy("完整性通过","Completeness passed")}</Tag> {copy("所有必测项、复测、证据照与组件必拍照均已齐全。","All required checks, rechecks, evidence photos, and standard shots are complete.")}</p>:<>
        {drafts.length>0&&<p className="notice">{copy("当前仍有","There are still")} <strong>{drafts.length}</strong> {copy("条未同步的本机离线草稿，请先同步后再提交任务。","unsynced local draft(s); sync them before submitting.")}</p>}
        {!completeness.ok&&<>
          <p className="notice">{copy(`当前仍有 ${completeness.missing.length} 项缺漏，补齐前不可提交任务：`, `${completeness.missing.length} item(s) still missing before submission:`)}</p>
          <ul>{completeness.missing.map((item:Row,idx:number)=><li key={idx}>
            <a href={`#comp-${item.component}-${item.code}`} onClick={()=>{
              setCheckFilter("all");
              const rk=`${item.component}:${item.code}`;
              setExpandedKeys(s=>({...s,[rk]:true}));
              focusNextKeyRef.current=rk;
            }}><strong>{item.sample_id} · {item.label}</strong></a>：{item.hint}
          </li>)}</ul>
        </>}
      </>}
      {writable&&(completeness.ok&&drafts.length===0
        ?<Action primary run={async()=>{await request("/staff/inspection-tasks/"+id+"/submit","POST",{revision:data.revision});location.assign("/wh/inspection");}}>{copy("提交此任务","Submit this task")}</Action>
        :<button type="button" className="button primary" disabled title={copy("请先补齐缺失检查项/机位照并同步本地草稿","Complete missing checks/shots and sync local drafts first")}>{copy(`提交此任务（请先补齐 ${completeness.missing.length + drafts.length} 项待完成内容）`, `Submit task (${completeness.missing.length + drafts.length} incomplete)`)}</button>)}
    </Panel>
    {drafts.length>0&&!conflict&&writable&&<div className="sticky-batch-bar">
      <div><strong>{copy(`本机已暂存 ${drafts.length} 条结果草稿`, `${drafts.length} local draft result(s) saved`)}</strong> <span className="muted">{copy("确认网络畅通后可一键批量写入服务端","Sync all drafts in one click when connected")}</span></div>
      <div className="actions">
        <Action primary sm run={syncAllDrafts}>{copy(`批量同步 ${drafts.length} 项草稿`, `Sync ${drafts.length} draft(s)`)}</Action>
      </div>
    </div>}
  </>;
}
const DIRECTION_ZH: Record<string, { label: string; labelEn: string; tone: "blue" | "yellow" | "green" | "gray" }> = {
  inbound: { label: "入仓运输", labelEn: "Inbound", tone: "blue" },
  return_to_seller: { label: "退回商家", labelEn: "Return to seller", tone: "yellow" },
  to_forwarder: { label: "寄集运仓", labelEn: "To forwarder", tone: "green" },
  to_domestic_address: { label: "国内转寄", labelEn: "Domestic forward", tone: "blue" },
};

const ALERT_STATE_ZH: Record<string, { label: string; labelEn: string; tone: "red" | "yellow" | "green" | "gray" }> = {
  open: { label: "待认领", labelEn: "Open", tone: "red" },
  acknowledged: { label: "跟进中", labelEn: "Acknowledged", tone: "yellow" },
  resolved: { label: "已解除", labelEn: "Resolved", tone: "green" },
};

export function LogisticsDesk({actor,trackerId}:{actor?:Row;trackerId?:string}) {
  const {locale}=useLocale();
  const isZh=locale==="zh-CN";
  const copy=(zh:string,en:string)=>(isZh?zh:en);
  const router=useRouter();
  const {data,error,reload}=useLoad(trackerId?`/staff/tracking/${trackerId}`:"/staff/tracking");
  const monitor=useLoad(trackerId?null:"/staff/tracking/monitor");
  const carriers=useLoad("/carriers");
  const canOpenAdminTracking=Boolean(trackerId||actor?.roles?.some((role:string)=>(staffAccess.tracking as readonly string[]).includes(role)));
  const [tab,setTab]=useState<"all"|"inbound"|"outbound"|"delivered_unreceived"|"alerts">("all");
  const [searchQ,setSearchQ]=useState("");
  const [transportFilter,setTransportFilter]=useState("");
  const [selectedId,setSelectedId]=useState<string>("");
  const [drawer,setDrawer]=useState<StaffObjectTarget|null>(null);
  const rows:Row[]=data?.rows??[];
  const selectedTrack=trackerId&&error?undefined:rows.find(r=>r.id===(trackerId??selectedId));
  const canTranslate=Boolean(actor?.roles?.some((r:string)=>["receiver","support","reviewer","warehouse_admin","super_admin"].includes(r)));
  const canCorrectWaybill=Boolean(actor?.roles?.some((r:string)=>["warehouse_admin","super_admin"].includes(r)));
  const isSuperAdmin=Boolean(actor?.roles?.includes("super_admin"));
  const pendingCount=rows.filter(r=>r.waybill_correction?.review_state==="pending").length;

  const q=searchQ.trim().toLowerCase();
  const filteredRows=rows.filter((r:Row)=>{
    if(tab==="inbound"&&r.direction!=="inbound") return false;
    if(tab==="outbound"&&r.direction==="inbound") return false;
    if(transportFilter&&r.transport_state!==transportFilter) return false;
    if(!q) return true;
    return [
      r.tracking_norm,
      r.receiving_code,
      r.package_code,
      r.carrier_name_zh,
      r.carrier_name_en,
      ...(r.order_numbers??[]),
    ].some(v=>String(v??"").toLowerCase().includes(q));
  });

  const openAlerts:Row[]=monitor.data?.alerts??[];
  const pendingAlertsCount=openAlerts.filter((a:Row)=>a.state!=="resolved").length;
  const unreceivedList:Row[]=monitor.data?.delivered_unreceived??[];
  const errorQueue:Row[]=monitor.data?.error_queue??[];

  const canAdminOrders=Boolean(actor?.roles?.some((r:string)=>["support","super_admin"].includes(r)));
  const renderTrackCustomerAndOrders=(r:Row)=><div className="cell-stack">
    {r.receiving_code&&(canAdminOrders&&r.customer_user_id
      ?<Link className="code nowrap" href={`/admin/customers/${r.customer_user_id}`}>{r.receiving_code}</Link>
      :<span className="code nowrap">{r.receiving_code}</span>)}
    {!r.receiving_code&&<span className="muted">{copy("待归属客户","Customer unassigned")}</span>}
    {(r.order_numbers?.length??0)>0&&<div className="actions">
      {(r.order_numbers as string[]).map(no=>canAdminOrders?<Link key={no} className="code nowrap" href={`/admin/orders/${no}`}>{no}</Link>:<span key={no} className="code nowrap">{no}</span>)}
    </div>}
    {r.package_code&&<CodeButton code={r.package_code} onClick={()=>setDrawer({kind:"package",ref:r.package_code})}/>}
  </div>;
  const carrierLabel=(r:Row)=>isZh?(r.carrier_name_zh??r.carrier_code??"—"):(r.carrier_name_en??r.carrier_code??"—");

  const quotaGlobal=Boolean(monitor.data?.quota_summary?.provider_attempts_global);
  const selectedDirLabel=selectedTrack
    ?((isZh?DIRECTION_ZH[selectedTrack.direction]?.label:DIRECTION_ZH[selectedTrack.direction]?.labelEn)??selectedTrack.direction)
    :"";
  const selectedTransportLabel=selectedTrack
    ?((isZh?TRANSPORT_STATE_ZH[selectedTrack.transport_state]?.label:TRANSPORT_STATE_ZH[selectedTrack.transport_state]?.labelEn)??selectedTrack.transport_state)
    :"";
  const selectedSyncLabel=selectedTrack
    ?((isZh?SYNC_STATE_ZH[selectedTrack.sync_state]?.label:SYNC_STATE_ZH[selectedTrack.sync_state]?.labelEn)??selectedTrack.sync_state)
    :"";
  const selectedWhScanStatus=selectedTrack
    ?(selectedTrack.direction==="inbound"
      ?(selectedTrack.package_code
        ?copy(`已实收 (${selectedTrack.package_code})`, `Checked in (${selectedTrack.package_code})`)
        :selectedTrack.transport_state==="delivered"
          ?copy("签收未实收 (需催查)","Delivered but unreceived")
          :copy("待到仓实收","Awaiting check-in"))
      :copy("出库发运件","Outbound dispatch"))
    :"";
  const selectedWeightText=selectedTrack
    ?(selectedTrack.package_weight_g
      ?`${selectedTrack.package_weight_g} g`
      :selectedTrack.shipment_weight_g
        ?`${selectedTrack.shipment_weight_g} g`
        :copy("待称重","Unweighed"))
    :"";

  return <>
    <div className="page-head row">
      <div>
        <h1>{copy("物流监控与轨迹翻译台","Logistics Monitor & Tracking Translations")}</h1>
        <p className="muted">{copy("统一监控入仓包裹、退回商家与寄出集运仓运单；严格区分「承运商物流签收」与「仓库扫码实收/称重/SKU 核身」，支持全宽双语轨迹翻译与独立复核。","Monitor inbound, return-to-seller, and forwarder waybills; separates carrier delivery from physical warehouse scan, supports bilingual tracking translation & SoD review.")}</p>
      </div>
      <div className="head-actions">
        <button type="button" className="button sm" onClick={()=>{reload();monitor.reload();}}>{copy("刷新监控","Refresh monitor")}</button>
        {isSuperAdmin&&<Link className="button sm" href="/admin/integrations/logistics">{copy("物流接口配置","Carrier integrations")}</Link>}
      </div>
    </div>

    {error&&<ErrorBlock error={error}/>}
    {monitor.error&&<ErrorBlock error={monitor.error}/>}

    {monitor.data&&<div className="stats" aria-label={copy("物流监控指标","Tracking metrics")}>
      <div className="stat"><span className="label">{copy("24h 查询请求","24h queries")}</span><strong className="value">{quotaGlobal?monitor.data.quota_summary.queries_24h:"—"}</strong><small className="detail">{copy(`活跃订阅 ${monitor.data.quota_summary.active_subscriptions} 条`, `${monitor.data.quota_summary.active_subscriptions} active subscription(s)`)}</small></div>
      <div className="stat"><span className="label">{copy("限频 / 额度异常","Rate limit / quota")}</span><strong className="value">{quotaGlobal?monitor.data.quota_summary.rate_limited_24h + monitor.data.quota_summary.quota_exhausted_24h:"—"}</strong><small className="detail">{quotaGlobal?copy(`鉴权报错 ${monitor.data.quota_summary.auth_errors_24h} 次`, `${monitor.data.quota_summary.auth_errors_24h} auth error(s)`):copy("供应商额度为全局指标","Global provider quota")}</small></div>
      <div className="stat"><span className="label">{copy("异常运输告警","Tracking alerts")}</span><strong className="value">{pendingAlertsCount}</strong><small className="detail">{copy(`超 SLA 未处置 ${openAlerts.filter((a:Row)=>a.overdue).length} 起`, `${openAlerts.filter((a:Row)=>a.overdue).length} overdue`)}</small></div>
      <div className="stat"><span className="label">{copy("已签收待实收","Delivered, unreceived")}</span><strong className="value">{unreceivedList.length}</strong><small className="detail">{copy("承运商签收但未扫入仓库","Carrier delivered without check-in")}</small></div>
    </div>}

    {!trackerId&&pendingCount>0&&<p className="notice">{copy(`${pendingCount} 条已交接运单更正待独立复核，优先显示在台账顶部。`, `${pendingCount} handed-over waybill correction(s) awaiting independent review appear first.`)}</p>}
    {trackerId?<div className="actions"><Link className="button sm" href="/admin/logistics">{copy("返回物流监控","Back to tracking monitor")}</Link></div>:<AdminTabs
      active={tab}
      onChange={next=>setTab(next as typeof tab)}
      tabs={[
        {id:"all",label:copy("全部运单台账","All waybills"),count:rows.length},
        {id:"inbound",label:copy("入仓运输 (卖家→仓)","Inbound (seller -> warehouse)"),count:rows.filter(r=>r.direction==="inbound").length},
        {id:"outbound",label:copy("出库运输 (退商/集运)","Outbound (return / forwarder)"),count:rows.filter(r=>r.direction!=="inbound").length},
        {id:"delivered_unreceived",label:copy("签收未实收催办","Delivered, unreceived"),count:unreceivedList.length},
        {id:"alerts",label:copy("异常告警与错误队列","Alerts & sync errors"),count:pendingAlertsCount+errorQueue.length},
      ]}
    />}

    {tab==="delivered_unreceived"&&(
      <Panel title={copy("承运商已签收但仓库尚未登记实收","Carrier Delivered, Pending Warehouse Check-In")} subtitle={copy("此类包裹快递已显示妥投但仓库尚未扫码入库，须核查快递柜/门卫或发起异常处理。","Carrier reports delivered but warehouse has not checked it in yet; inspect lockbox/gate or escalate.")}>
        <Table
          headers={[
            copy("运单号","Waybill"),
            copy("承运商","Carrier"),
            copy("所属客户","Customer"),
            copy("关联订单","Orders"),
            copy("签收时间","Delivered at"),
            copy("最新轨迹摘要","Latest carrier update"),
          ]}
          rows={unreceivedList.map((d:Row)=>[
            <div key="t" className="cell-stack">
              <CodeButton code={d.tracking_norm} onClick={()=>setDrawer({kind:"tracking",ref:d.tracking_norm})}/>
              <CopyId value={d.tracking_norm}/>
            </div>,
            carrierLabel(d),
            d.receiving_code&&(canAdminOrders&&d.customer_user_id?<Link className="code nowrap" href={`/admin/customers/${d.customer_user_id}`}>{d.receiving_code}</Link>:<span className="code nowrap">{d.receiving_code}</span>),
            d.order_no?(canAdminOrders?<Link className="code nowrap" href={`/admin/orders/${d.order_no}`}>{d.order_no}</Link>:<span className="code nowrap">{d.order_no}</span>):"—",
            stamp(d.delivered_at),
            (isZh?d.latest_cn:(d.latest_en??d.latest_cn))??"—",
          ])}
          empty={copy("所有承运商签收包裹均已在仓库完成扫码实收。","All carrier-delivered parcels have been scanned at warehouse intake.")}
        />
      </Panel>
    )}

    {tab==="alerts"&&<>
      <Panel title={copy("异常运输告警队列","Tracking Exception Alerts")} subtitle={copy("涵盖退件、超时停滞、拒收、电话验证等承运商告警，支持认领跟进与解除闭环。","Covers return-to-sender, stalled transit, refusal, and phone verification alerts.")}>
        <Table
          headers={[
            copy("运单号","Waybill"),
            copy("方向与承运商","Direction & carrier"),
            copy("所属客户与订单","Customer & orders"),
            copy("异常类型","Alert kind"),
            copy("状态 / 超期","State / overdue"),
            copy("截止时间","Due"),
            copy("跟进操作","Actions"),
          ]}
          rows={openAlerts.map((a:Row)=>[
            <Link key="tr" className="code" href={`/admin/logistics/${a.tracker_id}`}>{a.tracking_norm}</Link>,
            <div key="dir" className="cell-stack">
              <BizTag dict={DIRECTION_ZH} value={a.direction}/>
              <small className="muted">{carrierLabel(a)}</small>
            </div>,
            renderTrackCustomerAndOrders(a),
            <div key="kind" className="cell-stack">
              <Tag tone="yellow">{trackingAlertKindLabel(a.kind,locale)}</Tag>
              <small className="muted">{copy(`第 ${a.episode} 次异常`, `Episode #${a.episode}`)}</small>
            </div>,
            <div key="st" className="cell-stack">
              <BizTag dict={ALERT_STATE_ZH} value={a.state}/>
              {a.overdue&&<Tag tone="red">{copy("SLA 已超期","SLA overdue")}</Tag>}
            </div>,
            stamp(a.due_at),
            a.state!=="resolved"?<div key="op" className="actions">
              {a.state==="open"&&<Action sm run={async()=>{
                await request(`/staff/tracking-alerts/${a.id}`,"POST",{action:"acknowledge",note:"Operator acknowledged and following up with carrier"});
                monitor.reload();
              }}>{copy("认领跟进","Acknowledge")}</Action>}
              <Action sm primary run={async()=>{
                await request(`/staff/tracking-alerts/${a.id}`,"POST",{action:"resolve",note:"Verified tracking and parcel status"});
                monitor.reload();
              }}>{copy("标记解除","Resolve")}</Action>
            </div>:<Tag tone="green">{copy("已处理完结","Resolved")}</Tag>,
          ])}
          empty={copy("当前无物流异常告警。","No open tracking exception alerts.")}
        />
      </Panel>
      <Panel title={copy("同步错误与需验证运单队列","Sync Errors & Verification Needed")} subtitle={copy("接口报错、限频、缺少手机号后4位或承运商暂不支持的记录集中展示于此。","Shows provider errors, rate-limits, missing phone last-4 verification, or unsupported carriers.")}>
        <Table
          headers={[
            copy("运单号","Waybill"),
            copy("承运商","Carrier"),
            copy("客户与订单","Customer & orders"),
            copy("同步状态","Sync state"),
            copy("最近错误原因","Last error"),
            copy("最近成功同步","Last synced"),
          ]}
          rows={errorQueue.map((e:Row)=>[
            <CodeButton key="t" code={e.tracking_norm} onClick={()=>setDrawer({kind:"tracking",ref:e.tracking_norm})}/>,
            carrierLabel(e),
            renderTrackCustomerAndOrders(e),
            <BizTag key="sy" dict={SYNC_STATE_ZH} value={e.sync_state}/>,
            <span key="err" className="small">{formatLogisticsError(e.last_error_code,locale)}</span>,
            stamp(e.last_success_at),
          ])}
          empty={copy("当前所有运单同步状态健康，无报错队列。","All tracked waybills are syncing without errors.")}
        />
      </Panel>
    </>}

    {selectedTrack&&(
      <Panel
        id="waybill-detail-workbench"
        title={`${copy("运单全宽详情与双语轨迹复核台","Waybill Detail & Bilingual Tracking Review")} · ${selectedTrack.tracking_norm}`}
        subtitle={`${carrierLabel(selectedTrack)} · ${selectedDirLabel}`}
        badge={trackerId?<Tag tone={selectedTrack.closed_at?"gray":"blue"}>{selectedTrack.closed_at?copy("历史","Archived"):copy("当前","Current")}</Tag>:<button type="button" className="button sm" onClick={()=>setSelectedId("")}>{copy("收起运单工作台 ✕","Close panel ✕")}</button>}
      >
        {selectedTrack.closed_at&&<div className="actions"><span>{copy("此运单已归档，只读保留原轨迹。","Archived waybill; historical timeline preserved read-only.")}</span>
          {selectedTrack.successor_id&&<Link className="button sm" href={`/admin/logistics/${selectedTrack.successor_id}`}>{copy("查看更正后的运单","View replacement waybill")}</Link>}
        </div>}
        {Boolean(selectedTrack.alerts?.length)&&<Table headers={[copy("异常","Exception"),copy("状态","State"),copy("负责人","Assignee"),copy("期限","Due")]} rows={selectedTrack.alerts.map((x:Row)=>[
          trackingAlertKindLabel(x.kind,locale),x.state,x.assignee_name??"—",stamp(x.due_at),
        ])}/>}
        <div className="metric-strip" style={{marginBottom:14}} aria-label={copy("运单四阶段状态对照","Four-stage tracking status")}>
          <div className="metric">
            <span>{copy("① 承运商运输与签收","1. Carrier transport & delivery")}</span>
            <strong>{selectedTransportLabel}</strong>
            <small>{copy("同步状态：","Sync: ")}{selectedSyncLabel}</small>
          </div>
          <div className="metric">
            <span>{copy("② 仓库物理扫码实收","2. Warehouse check-in scan")}</span>
            <strong>{selectedWhScanStatus}</strong>
            <small>{selectedTrack.package_received_at?copy(`实收时间 ${stamp(selectedTrack.package_received_at,true)}`, `Checked in ${stamp(selectedTrack.package_received_at,true)}`):copy("以仓库现场扫码为准","Subject to physical intake scan")}</small>
          </div>
          <div className="metric">
            <span>{copy("③ 包裹实测称重","3. Actual parcel weight")}</span>
            <strong>{selectedWeightText}</strong>
            <small>{copy("仓库电子秤实测克重","Weighed on warehouse scale")}</small>
          </div>
          <div className="metric">
            <span>{copy("④ 拆包建档与 SKU 核身","4. Unpack & SKU ID")}</span>
            <strong>{selectedTrack.direction==="inbound"?copy(`拆包 ${selectedTrack.logged_item_count??0} 件 / 核身 ${selectedTrack.identified_item_count??0} 件`, `Logged ${selectedTrack.logged_item_count??0} / ID ${selectedTrack.identified_item_count??0}`):copy("已核身出库","Identified outbound")}</strong>
            <small>{copy("关联：","Linked: ")}{selectedTrack.receiving_code??copy("未归属","Unassigned")} {(selectedTrack.order_numbers??[]).join(", ")}</small>
          </div>
        </div>

        <div className="ops-columns">
          <div>
            <h3 style={{marginTop:0}}>{copy("承运商中文原始轨迹快照","Original Carrier Tracking Timeline")}</h3>
            {selectedTrack.events?.length
              ?<ol className="timeline">{selectedTrack.events.map((e:Row,idx:number)=><li key={e.id??idx}><small className="muted">{stamp(e.occurred_at??e.time)}</small><div>{e.text??e.context??e.description}</div></li>)}</ol>
              :<Empty>{copy("暂无承运商中文轨迹（本地演示未接外部回调或尚无路由回传时保留真实空状态）。","No carrier tracking checkpoints yet (empty state preserved when no carrier events exist).")}</Empty>}
          </div>
          <div>
            {carriers.error && <ErrorBlock error={carriers.error}/>}
            <WaybillCorrection key={selectedTrack.id+":"+(selectedTrack.waybill_correction?.id??"new")+":"+(selectedTrack.waybill_correction?.revision??0)}
              waybill={selectedTrack} carriers={carriers.data?.carriers??[]} actorId={actor?.id} canManage={canCorrectWaybill}
              onChanged={result=>{
                if(trackerId&&result.tracking_id) router.replace("/admin/logistics/"+result.tracking_id);
                else {if(result.tracking_id)setSelectedId(result.tracking_id);reload();monitor.reload();}
              }}/>
          </div>
        </div>

        {(selectedTrack.zh_events?.length??0)>0&&<div style={{marginTop:16}}>
          <h3 style={{marginBottom:8}}>{copy("对客英文轨迹翻译与独立双人复核（禁止起草人自审）","Customer English Tracking Translations & Dual SoD Review")}</h3>
          <Table headers={[
            copy("发生时间","Timestamp"),
            copy("中文原始节点","Chinese checkpoint"),
            copy("当前对客英文译文","Customer English text"),
            copy("复核状态","Review state"),
            copy("人工翻译 / 独立复核操作","Draft / SoD review"),
          ]} rows={selectedTrack.zh_events.map((ev:Row)=>{
            const trStatus=ev.reviewed_at
              ?copy("已独立复核发布","Published after SoD review")
              :ev.translation_id
                ?copy("译稿待第二人复核","Awaiting 2nd-person approval")
                :copy("待翻译","Needs translation");
            return [
              <span key="tm" className="nowrap">{stamp(ev.occurred_at??ev.source_time)}</span>,
              ev.text_zh??"—",
              ev.text_en??<span className="muted">{copy("尚未录入英文译稿","English draft not entered yet")}</span>,
              <Tag key="st" tone={ev.reviewed_at?"green":ev.translation_id?"yellow":"gray"}>{trStatus}</Tag>,
              canTranslate&&!selectedTrack.closed_at?<div key="act" className="stack" style={{gap:6}}>
                <Form inline key={`tr-${ev.id}-${ev.translation_id??"new"}`} label={copy("保存译稿","Save draft")} run={async f=>{
                  await request(`/staff/tracking/${selectedTrack.id}/translations`,"POST",{
                    tracking_event_id:ev.id,
                    source_hash:ev.source_hash,
                    text_en:text(f,"text_en"),
                  });
                  reload();
                }}>
                  <Field name="text_en" label={copy("英文轨迹译文","English checkpoint text")} value={ev.text_en??""}/>
                </Form>
                {ev.translation_id&&!ev.reviewed_at&&(
                  ev.translation_source==="draft:"+actor?.id
                    ?<small className="muted">{copy("本人起草，须由另一名员工独立复核","Drafted by you — requires another staff reviewer")}</small>
                    :<Action sm primary run={async()=>{
                      await request(`/staff/tracking-translations/${ev.translation_id}/approve`,"POST",{});
                      reload();
                    }}>{copy("独立复核通过","Approve translation")}</Action>
                )}
              </div>:"—",
            ];
          })}/>
        </div>}
      </Panel>
    )}

    {!trackerId&&(tab==="all"||tab==="inbound"||tab==="outbound")&&<>
      <div className="admin-toolbar">
        <label>
          {copy("检索运单 / 客户码 / 订单号 / 包裹码","Search waybill / customer / order / parcel")}
          <input type="search" value={searchQ} onChange={e=>setSearchQ(e.target.value)} placeholder={copy("输入单号、QCW-... 或 QW-...","Tracking, QCW-... or QW-...")}/>
        </label>
        <label>
          {copy("承运商状态筛选","Carrier status filter")}
          <select value={transportFilter} onChange={e=>setTransportFilter(e.target.value)}>
            <option value="">{copy("全部运输状态","All transport states")}</option>
            {Object.entries(TRANSPORT_STATE_ZH).map(([k,v])=><option key={k} value={k}>{isZh?v.label:(v.labelEn??v.label)}</option>)}
          </select>
        </label>
        <div className="actions">
          <button type="button" className="button sm" onClick={()=>{setSearchQ("");setTransportFilter("");}}>{copy("清空筛选","Clear filters")}</button>
        </div>
      </div>

      <Panel
        title={tab==="inbound"?copy("入仓运单监控","Inbound Waybills"):tab==="outbound"?copy("出库发运监控","Outbound Waybills"):copy("全部入仓与出库运单","All Inbound & Outbound Waybills")}
        subtitle={copy(`共匹配 ${filteredRows.length} 条记录；点击右侧「展开轨迹与复核」可在上方全宽工作区核对四阶段入库状态、审核英文译文或更正运单。`, `${filteredRows.length} matching waybill(s); expand a row on the right to inspect 4-stage custody, review translations, or correct waybills.`)}
      >
        {filteredRows.length===0?(
          <EmptyState
            kind={q||transportFilter?"filtered":"empty"}
            title={copy("没有符合筛选条件的运单记录","No matching waybill records")}
            description={copy("请检查单号/客户码关键词，或清空筛选查看全量运输监控记录。","Check search filters or clear to view all tracking monitors.")}
            actionLabel={copy("重置筛选","Reset filters")}
            onAction={()=>{setSearchQ("");setTransportFilter("");}}
          />
        ):(
          <Table
            headers={[
              copy("运单号 / 方向","Waybill / direction"),
              copy("承运商","Carrier"),
              copy("客户码与关联订单","Customer & orders"),
              copy("承运商运输状态","Transport state"),
              copy("仓库实收 / 称重 / 核身状态","Warehouse check-in / weight / ID"),
              copy("同步状态","Sync"),
              copy("轨迹数","Events"),
              copy("最近同步","Last sync"),
              copy("全宽工作区","Detail"),
            ]}
            rows={filteredRows.map((r:Row)=>{
              const whNode=r.direction==="inbound"
                ?(r.package_code
                  ?(
                    <div key="wh" className="cell-stack">
                      <div className="actions">
                        <Tag tone="green">{copy("已实收","Checked in")} {r.package_code}</Tag>
                        {r.package_weight_g&&<small className="code">{r.package_weight_g}g</small>}
                      </div>
                      <small>{copy(`拆包 ${r.logged_item_count??r.package_received_quantity??0} 件 · 已核身 ${r.identified_item_count??0} 件`, `Logged ${r.logged_item_count??r.package_received_quantity??0} · ID ${r.identified_item_count??0}`)}</small>
                    </div>
                  )
                  :(r.transport_state==="delivered"
                    ?<Tag key="wh" tone="red">{copy("承运商已签收·待仓库扫码实收","Delivered · pending scan")}</Tag>
                    :<span key="wh" className="muted">{copy("在途待到仓","In transit to warehouse")}</span>))
                :(
                  <div key="wh" className="cell-stack">
                    <Tag tone={r.shipment_state==="delivered"?"green":r.shipment_state==="returned"||r.shipment_state==="exception"?"red":"blue"}>{label(r.shipment_state,locale)}</Tag>
                    <small>{r.shipment_weight_g?copy(`称重 ${r.shipment_weight_g}g`, `Weight ${r.shipment_weight_g}g`):copy("出库批次发运","Dispatch shipment")}</small>
                  </div>
                );
              return [
                <div key="tr" className="cell-stack">
                  {canOpenAdminTracking?<Link className="code" href={`/admin/logistics/${r.id}`}>{r.tracking_norm}</Link>:<CodeButton code={r.tracking_norm} onClick={()=>setSelectedId(prev=>prev===r.id?"":r.id)}/>}
                  <BizTag dict={DIRECTION_ZH} value={r.direction}/>
                  {r.waybill_correction?.review_state==="pending"&&<Tag tone="yellow">{r.waybill_correction.submitted_by===actor?.id?copy("待他人复核","Awaiting 2nd reviewer"):copy("待独立复核","Pending SoD review")}</Tag>}
                </div>,
                <div key="ca" className="cell-stack">
                  <strong>{carrierLabel(r)}</strong>
                  <small className="code">{r.carrier_code??"—"}</small>
                </div>,
                renderTrackCustomerAndOrders(r),
                <BizTag key="ts" dict={TRANSPORT_STATE_ZH} value={r.transport_state}/>,
                whNode,
                <BizTag key="ss" dict={SYNC_STATE_ZH} value={r.sync_state}/>,
                <span key="cnt" className="nowrap">{copy(`${(r.zh_events?.length||r.events?.length)||0} 条`, `${(r.zh_events?.length||r.events?.length)||0} event(s)`)}</span>,
                stamp(r.last_success_at),
                <button
                  key="btn"
                  type="button"
                  className={"button sm nowrap"+(selectedId===r.id?"":" primary")}
                  onClick={()=>setSelectedId(prev=>prev===r.id?"":r.id)}
                >{selectedId===r.id?copy("收起工作区","Close panel"):copy("展开轨迹与复核","Inspect & review")}</button>,
              ];
            })}
          />
        )}
      </Panel>
    </>}
    <StaffObjectDrawer target={drawer} actor={actor} onClose={()=>setDrawer(null)}/>
  </>;
}
export function LogisticsConfiguration() {
  const {locale}=useLocale();
  const isZh=locale==="zh-CN";
  const copy=(zh:string,en:string)=>(isZh?zh:en);
  const {data,error,reload}=useLoad("/staff/admin/tracking/health");
  const monitor=useLoad("/staff/tracking/monitor");
  return <>
    <div className="page-head row">
      <div>
        <h1>{copy("物流供应商接入与承运商字典","Logistics Provider & Carrier Directory")}</h1>
        <p className="muted">{copy("检查服务端快递100（Express100）密钥接入状态、回调安全开关与首发承运商校验规则。","Check server-side Kuaidi100 API readiness, webhook security flags, and carrier validation rules.")}</p>
      </div>
      <div className="head-actions">
        <button type="button" className="button sm" onClick={()=>{reload();monitor.reload();}}>{copy("重新读取配置","Reload config")}</button>
        <Link className="button sm" href="/admin/logistics">{copy("返回物流监控台","Back to logistics monitor")}</Link>
      </div>
    </div>
    <StatusBanner
      tone={data?.queryConfigured&&data?.subscribeConfigured?"info":"warning"}
      title={data?.queryConfigured&&data?.subscribeConfigured?copy("快递100服务端配置已就绪","Kuaidi100 server integration configured"):copy("当前环境未配置快递100实时密钥","Live Kuaidi100 API keys not configured in this environment")}
    >
      {data?.queryConfigured&&data?.subscribeConfigured
        ?copy("服务端已检测到快递100 API 配置：仍需使用生产实寄单完成联调验证并核对订阅额度。","Kuaidi100 server configuration detected: live waybill reconciliation and subscription quota verification still required before production.")
        :copy("当前环境边界：承运商字典与人工纠偏已就绪，但快递100实时查询/订阅密钥尚未配置（密钥只允许配置在服务端环境变量，不可在前端硬编码）。","Carrier directory and manual waybill correction are ready; live Kuaidi100 credentials live strictly in server environment variables and are not configured here.")}
    </StatusBanner>
    <Panel title={copy("快递100服务端配置预检","Kuaidi100 Server Preflight")} subtitle={copy("所有敏感密钥仅由环境变量加载，后台页面仅做只读健康检查。","All API secrets load strictly from server environment variables; admin UI shows read-only health checks.")}>
      {error?<ErrorBlock error={error}/>:data?<Table headers={[copy("接入检查项","Integration check"),copy("状态","Status"),copy("运维说明","Notes")]} rows={[
        [copy("运单实时查询接口","Live waybill query API"),<Tag tone={data.queryConfigured?"green":"yellow"}>{data.queryConfigured?copy("已配置","Configured"):copy("未配置","Not configured")}</Tag>,copy("用于主动拉取中通/圆通/顺丰等国内轨迹","Fetches ZTO/YTO/SF and domestic carrier tracking events")],
        [copy("HTTPS 签名回调地址","Signed HTTPS webhook"),<Tag tone={data.httpsCallbackConfigured?"green":"yellow"}>{data.httpsCallbackConfigured?copy("已配置","Configured"):copy("未配置","Not configured")}</Tag>,copy("接收承运商推送并执行签名与状态机校验","Receives carrier webhooks with signature & state validation")],
        [copy("主动订阅推送开关","Push subscription toggle"),<Tag tone={data.subscribeConfigured?"green":"yellow"}>{data.subscribeConfigured?copy("已配置","Configured"):copy("未配置","Not configured")}</Tag>,copy("新运单建档后向快递100发起订阅","Subscribes newly recorded waybills to Kuaidi100 push updates")],
        [copy("后台轮询补采 Worker","Background polling worker"),<Tag tone={data.workerEnabled?"green":"yellow"}>{data.workerEnabled?copy("已启用","Enabled"):copy("未启用","Disabled")}</Tag>,copy("对沉默运单与重试队列按频控周期补采","Rate-limited fallback polling for stalled/retried trackers")],
      ]}/>:<p role="status">{copy("正在读取服务端配置…","Loading server configuration…")}</p>}
    </Panel>
    {monitor.data&&<Panel title={copy("首发承运商字典与手机号验证规则","Supported Carrier Directory & Phone Check Rules")}>
      <Table headers={[
        copy("承运商编码","Code"),
        copy("中文名称","Chinese name"),
        copy("英文名称","English name"),
        copy("手机号尾号校验要求","Phone verification rule"),
        copy("启用状态","Active"),
      ]} rows={monitor.data.carriers.map((c:Row)=>[
        <strong className="code">{c.code}</strong>,
        c.name_zh,
        c.name_en,
        c.requires_phone?<Tag tone="yellow">{copy("顺丰等须收/寄件人手机尾号后4位","Requires last 4 digits of recipient/sender phone (e.g. SF)")}</Tag>:copy("免手机号校验","No phone required"),
        <Tag tone={c.active?"green":"gray"}>{c.active?copy("已启用","Active"):copy("已停用","Inactive")}</Tag>,
      ])} empty={copy("暂无承运商配置。","No carriers configured.")}/>
    </Panel>}
  </>;
}
const LEGAL_STATE_ZH: Record<string, { label: string; labelEn: string; tone: "green" | "yellow" | "gray" }> = {
  published: { label: "生效发布中", labelEn: "Published", tone: "green" },
  draft: { label: "草稿待发布", labelEn: "Draft", tone: "yellow" },
  archived: { label: "历史已归档", labelEn: "Archived", tone: "gray" },
};

const CATEGORY_STATUS_ZH: Record<string, { label: string; labelEn: string; tone: "green" | "yellow" | "gray" }> = {
  ACTIVE: { label: "正式可售 (Active)", labelEn: "Active", tone: "green" },
  PAUSED: { label: "已暂停售卖 (Paused)", labelEn: "Paused", tone: "yellow" },
  DRAFT: { label: "规划筹备中 (Draft)", labelEn: "Draft", tone: "gray" },
};

const TEMPLATE_STATE_ZH: Record<string, { label: string; labelEn: string; tone: "green" | "yellow" | "gray" | "blue" }> = {
  PUBLISHED: { label: "已审核发布", labelEn: "Published", tone: "green" },
  IN_REVIEW: { label: "待独立审核", labelEn: "In review", tone: "yellow" },
  DRAFT: { label: "草稿", labelEn: "Draft", tone: "gray" },
  ARCHIVED: { label: "已归档", labelEn: "Archived", tone: "gray" },
};

const LEGAL_KIND_LABEL: Record<string, [string, string]> = {
  terms: ["客户服务条款 (Terms of Service)", "Terms of Service"],
  privacy: ["隐私与数据保护政策 (Privacy Policy)", "Privacy Policy"],
  restricted_items: ["禁限寄与高风险品说明 (Restricted Items)", "Restricted & High-Risk Items"],
  report_notice: ["质检报告使用与责任限制 (Report Notice)", "Inspection Report Notice & Liability"],
};

export function AdminDesk({actor,path,demo=false}:{actor:Row;path:string;demo?:boolean}) {
  if (path === "/admin/setup" && actor.roles.includes("super_admin")) return <OpeningDesk/>;
  if (path === "/admin/privacy") return <AdminPrivacyDesk actor={actor}/>;
  if (path === "/admin/golden-samples") return <AdminGoldenDesk actor={actor}/>;
  if (path === "/admin/settings/regions") return <RegionAdministration actor={actor}/>;
  if (["/admin/warehouses","/admin/workstations","/admin/devices"].includes(path)) {
    return <FacilityAdministration key={path} actor={actor} path={path}/>;
  }
  if (path === "/admin/invitations" || path === "/admin/roles") {
    return <StaffAdministration key={path} actor={actor} rolesPage={path === "/admin/roles"}/>;
  }
  return <AdminConfigurationDesk actor={actor} path={path} demo={demo}/>;
}

function AdminConfigurationDesk({actor,path,demo=false}:{actor:Row;path:string;demo?:boolean}) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const legalKindLabel = (kind: string) => {
    const pair = LEGAL_KIND_LABEL[kind];
    return pair ? (isZh ? pair[0] : pair[1]) : kind;
  };
  const templateId = path.match(/^\/admin\/templates\/([a-f0-9-]{36})$/i)?.[1]?.toLowerCase();
  const templateReview = useLoad(templateId?`/staff/admin/templates/${templateId}`:null);
  const isTemplateList=path==="/admin/templates"||path==="/admin/settings/templates";
  const templateHome=actor.roles.some((r:string)=>r==="reviewer"||r==="super_admin")?"/admin/templates":"/admin/settings/templates";
  const {data:deskData,error,reload}=useLoad(templateId?null:isTemplateList?"/staff/admin/templates":"/staff/admin/desk");
  const terms=useLoad(templateId||isTemplateList?null:"/public/terms");
  const [configTab,setConfigTab]=useState<"addresses"|"quote_policy"|"calendar"|"inventory">("addresses");
  const [catalogTab,setCatalogTab]=useState<"categories"|"offers">("categories");
  const [previewLegal,setPreviewLegal]=useState<Row|null>(null);
  const [localPreview,setPreviewTemplate]=useState<Row|null>(null);
  const previewTemplate = templateId ? (templateReview.error?null:templateReview.data?.template??null) : localPreview;
  const [compareTemplateId,setCompareTemplateId]=useState<string>("");
  const [admittingCategory,setAdmittingCategory]=useState<Row|null>(null);
  const [translatingCategory,setTranslatingCategory]=useState<Row|null>(null);
  const [drawer,setDrawer]=useState<StaffObjectTarget|null>(null);

  if(templateId&&templateReview.error)return <section className="panel"><ErrorBlock error={templateReview.error}/><Link href={templateHome}>{copy("返回模板工作台", "Back to templates")}</Link></section>;
  if(!templateId&&error)return <ErrorBlock error={error}/>;
  if(templateId ? !templateReview.data : !deskData)return <p role="status">{copy("正在加载管理工作台配置…", "Loading admin configuration desk…")}</p>;
  const data:Row=deskData??{};
  const rawPage=path.split("/")[2]??"overview";
  const page=rawPage==="categories"?"catalog":isTemplateList?"templates":rawPage;
  const superAdmin=actor.roles.includes("super_admin");
  const canReviewTemplate=actor.roles.some((r:string)=>["reviewer","super_admin"].includes(r));
  const canAuthorTemplate=actor.roles.some((r:string)=>["template_admin","super_admin"].includes(r));

  const alertBanner = !templateId&&superAdmin&&data?.warehouseAddressAlert ? (
    <StatusBanner tone="warning" title={copy("待发布默认公共收件仓址", "Default public warehouse address pending publication")}>
      {copy("客户注册已开始领码，请尽快核对并启用默认收件仓址。", "Customer sign-ups are issuing receiving codes; verify and publish the default receiving warehouse address.")}{" "}
      <Link className="button sm" href="/admin/config">{copy("前往仓库地址配置 →", "Open warehouse address settings →")}</Link>
    </StatusBanner>
  ) : null;

  if(page==="overview") return <>{alertBanner}<AdminOverviewDashboard deskData={data} error={error} reload={reload} actor={actor}/></>;
  if(page==="orders") return <>{alertBanner}<AdminOrdersWorkbench deskData={data} reloadDesk={reload} actor={actor}/></>;
  if(page==="dispositions") return <>{alertBanner}<AdminDispositionsWorkbench deskData={data} reloadDesk={reload} actor={actor} terms={terms.data?.terms??[]}/></>;
  if(page==="incidents") return <>{alertBanner}<AdminIncidentsWorkbench actor={actor}/></>;
  if(page==="refunds") return <>{alertBanner}<AdminRefundsWorkbench/></>;
  if(page==="payments") return <>{alertBanner}<AdminPaymentsWorkbench demo={demo} actor={actor}/></>;
  if(page==="finance") return <>{alertBanner}<AdminFinanceAnalytics demo={demo} actor={actor}/></>;

  const heading:Record<string,[string,string]>={
    catalog:[copy("品类与检验模板","Categories & Inspection Templates"),copy("管理品类准入、服务类型与已批准模板；商业费率由版本化价目表管理。","Manage category admissions, service types, and approved templates; commercial rates are governed by versioned pricing books.")],
    templates:[copy("品类检验能力与检查模板","Capabilities & Inspection Templates"),copy("所有检验能力与模板版本须经作者提交 + 独立审核人双人发布；已绑定历史订单保留原模板版本快照。","Every capability and template revision requires separate author submission and independent reviewer publication; existing orders preserve their original snapshots.")],
    "shipping-rates":[copy("国内运费阶梯费率与试算","Domestic Freight Tiers & Calculator"),copy("严格分离「运费费率版本发布管理」与「独立多包裹运费试算器」，所有已确认发运报价沿用签发时费率版本。","Keep freight version governance separate from the multi-parcel freight calculator; confirmed dispatch quotes lock their issued rate version.")],
    config:[copy("业务参数、收货公仓与工作日历","Business Rules, Receiving Warehouses & Calendar"),copy("配置多版本公仓地址、报价有效期及 SLA 节假日/调休规则，禁止在前端写死业务参数。","Configure versioned public warehouse addresses, quote validity windows, and SLA calendar holidays without client hardcoding.")],
    legal:[copy("合规条款、隐私政策与声明版本","Legal Terms, Privacy Policy & Disclosures"),copy("支持先保存草稿并全宽审阅 Markdown 正文与 SHA-256 哈希，自动拦截/告警开发夹具文本，客户历史签约版本全量可追溯。","Draft, full-width review Markdown & SHA-256 digests, block dev fixture text before go-live, and preserve signed consent snapshots.")],
    users:[copy("员工账号角色与 RBAC 权限管控","Staff Roles & RBAC Governance"),copy("按职责分离 (SoD) 配置岗位权限；客户 360 档案已独立迁往「客户档案」工作台。","Configure SoD-enforced staff roles; customer 360 records live in the Customer Directory desk.")],
    settings:[
      superAdmin?copy("系统参数与模板准入","System Settings & Template Admission"):copy("检查能力与模板准入","Capabilities & Template Admission"),
      copy("集中维护当前业务参数、类目准入与品类检查模板版本。","Manage active operational parameters, category admission, and inspection template revisions."),
    ],
  };
  const currentHeading=heading[page]??[copy("平台配置","Platform Settings"),copy("维护受控业务规则与版本记录。","Maintain controlled business rules and version history.")];
  const defaultAddr=(data.addresses??[]).find((a:Row)=>a.is_default&&a.active);
  const looksLikeDemoAddr=Boolean(defaultAddr && /\u6f14\u793a|test|demo/i.test(`${defaultAddr.address_zh??""} ${defaultAddr.address_en??""}`));
  const activeDemoTerms=(data.termsVersions??[]).filter((t:Row)=>t.is_current_active && (t.is_demo_fixture || /Development fixture/i.test(t.content_md??"")));
  const sameKeyTemplates=previewTemplate?(templateId ? templateReview.data?.versions??[] : (data?.templates??[]).filter((t:Row)=>t.template_key===previewTemplate.template_key && t.id!==previewTemplate.id)):[];
  const supportsLinkedReview = Boolean(templateId);
  const compareTarget=sameKeyTemplates.find((t:Row)=>t.id===compareTemplateId)??sameKeyTemplates[0]??null;

  return <>
    <div className="page-head row">
      <div>
        <h1>{currentHeading[0]}</h1>
        <p className="muted">{currentHeading[1]}</p>
      </div>
      <div className="head-actions">
        {page==="users"&&<>
          <Link className="button sm primary" href="/admin/invitations">{copy("员工入离职与邀请","Staff Onboarding & Invites")}</Link>
          <Link className="button sm" href="/admin/roles">{copy("自定义角色与授权","Custom Roles & Permissions")}</Link>
          <Link className="button sm" href="/admin/customers">{copy("打开客户 360 档案目录 →","Open Customer 360 Directory →")}</Link>
        </>}
        {page==="templates"&&<Link className="button sm" href="/admin/inspections">{copy("前往质检任务与报告监督 →","Open Inspection & Report Oversight →")}</Link>}
        {page==="catalog"&&superAdmin&&<Link className="button sm" href="/admin/templates">{copy("管理品类检查模板 →","Manage Inspection Templates →")}</Link>}
        <button type="button" className="button sm" onClick={reload}>{copy("刷新配置","Refresh")}</button>
      </div>
    </div>
    {alertBanner}

    {(page==="config"||page==="settings")&&superAdmin&&<>
      <AdminTabs
        active={configTab}
        onChange={next=>setConfigTab(next as typeof configTab)}
        tabs={[
          {id:"addresses",label:copy("收货公仓地址版本","Receiving Warehouse Addresses"),count:(data.addresses??[]).length},
          {id:"quote_policy",label:copy("报价有效期规则","Quote Validity Policy")},
          {id:"calendar",label:copy("工作日历与 SLA 节假日","Work Calendar & SLA Holidays")},
          {id:"inventory",label:copy("28域配置总览与治理","28-Domain Config Inventory"),count:28},
        ]}
      />
      {configTab==="addresses"&&<>
        {looksLikeDemoAddr&&<StatusBanner tone="warning" title={copy("当前默认仓址带有演示/测试字样","Default warehouse address appears to be a test/demo fixture")}>
          {copy(`当前生效公仓：${defaultAddr.address_zh}。正式对外开放接单前，请新增并切换为真实运营仓址（历史在途单仍可正常扫入旧仓址）。`,`Active default address: ${defaultAddr.address_en ?? defaultAddr.address_zh}. Replace with a production warehouse address before public go-live (in-transit parcels to legacy addresses still resolve).`)}
        </StatusBanner>}
        <Panel title={copy("仓库收货地址版本列表","Public Warehouse Address Versions")} subtitle={copy("切换唯一默认公仓地址不会影响发往历史仓址的在途包裹正常入库。","Switching the sole default address does not interrupt receiving for parcels sent to prior warehouse addresses.")}>
          <Table
            headers={[
              copy("中文收货地址","Address (ZH)"),
              copy("英文参考地址","Address (EN)"),
              copy("收件人 / 电话","Contact / Phone"),
              copy("关联预报运单数","Advised Parcels"),
              copy("启用状态","Status"),
              copy("版本操作","Actions"),
            ]}
            rows={(data.addresses??[]).map((a:Row)=>[
              <div key="zh" className="cell-stack">
                <span>{a.address_zh}</span>
                <CopyId value={a.id}/>
              </div>,
              a.address_en,
              <div key="c" className="cell-stack">
                <strong>{a.contact_name}</strong>
                <small className="code nowrap">{a.contact_phone}</small>
              </div>,
              <span key="cnt" className="nowrap">{copy(`${a.advice_count??0} 单`,`${a.advice_count??0} advised`)}</span>,
              <Tag key="st" tone={a.is_default?"green":a.active?"blue":"gray"}>{a.is_default?copy("唯一默认公仓","Active Default"):a.active?copy("候选启用","Standby Active"):copy("已停用(历史保留)","Disabled (Archived)")}</Tag>,
              <div key="op" className="actions">
                {!a.is_default&&<Action sm primary run={async()=>{
                  if(!window.confirm(copy(`确认将「${a.address_zh}」切换为唯一默认公共收货仓址？新注册与新建单客户将看到此地址，历史在途预报包裹仍保留原地址快照。`,`Set "${a.address_en ?? a.address_zh}" as the sole default public receiving address? Historical orders retain their original snapshot.`))) return;
                  await request("/staff/admin/warehouse-addresses/"+a.id,"POST",{is_default:true});
                  reload();
                }}>{copy("设为唯一默认","Set as Default")}</Action>}
                {!a.is_default&&<Action sm run={async()=>{
                  await request("/staff/admin/warehouse-addresses/"+a.id,"POST",{active:!a.active});
                  reload();
                }}>{a.active?copy("停用","Disable"):copy("恢复启用","Enable")}</Action>}
              </div>,
            ])}
            empty={copy("暂无仓库收货地址版本。","No warehouse address versions yet.")}
          />
          <hr className="divider"/>
          <Form label={copy("新增公共收件仓址版本","Add Public Receiving Warehouse Address")} run={async f=>{
            const regionId=text(f,"region_id").trim();
            await request("/staff/admin/warehouse-addresses","POST",{
              address_zh:text(f,"address_zh"),
              address_en:text(f,"address_en"),
              contact_name:text(f,"contact_name"),
              contact_phone:text(f,"contact_phone"),
              is_default:text(f,"is_default")==="true",
              ...(regionId?{region_id:regionId}:{}),
            });
            reload();
          }}>
            <Field name="address_zh" label={copy("中文地址（含专属码占位提示）","Address (ZH, with customer code placeholder)")}/>
            <Field name="address_en" label={copy("英文参考地址","Address (EN)")}/>
            <Field name="contact_name" label={copy("仓库收件人","Warehouse Contact")}/>
            <Field name="contact_phone" label={copy("仓库电话","Warehouse Phone")}/>
            <RegionPicker/>
            <Select name="is_default" label={copy("生效策略","Activation Policy")} choices={[
              {id:"true",label:copy("立即设为唯一默认公仓","Set immediately as sole default")},
              {id:"false",label:copy("先作为候选地址保存","Save as standby address")},
            ]}/>
          </Form>
        </Panel>
      </>}
      {configTab==="quote_policy"&&<QuotePolicyEditor policy={data.quote_policy} onSave={reload}/>}
      {configTab==="calendar"&&<BusinessCalendarEditor calendar={data.calendar} onSave={reload}/>}
      {configTab==="inventory"&&<GlobalConfigInventoryDesk onSaved={reload}/>}
    </>}

    {page==="legal"&&superAdmin&&<>
      {activeDemoTerms.length>0&&(
        <StatusBanner tone="warning" title={copy(`合规阻断提醒：检测到 ${activeDemoTerms.length} 类当前生效协议仍为开发夹具文本 (demo fixture)`,`Compliance warning: ${activeDemoTerms.length} active legal document(s) still use demo fixture text`)}>
          {copy(
            `当前生效的 ${activeDemoTerms.map((t:Row)=>`${t.kind} (${t.version})`).join("、")} 包含 Development fixture. Use test parcels and simulated payments only. 占位文案。正式对外开放生产接单前，必须在下方起草并发布经法务审核的正式英文协议版本！`,
            `Active ${activeDemoTerms.map((t:Row)=>`${t.kind} (${t.version})`).join(", ")} contain "Development fixture. Use test parcels and simulated payments only." placeholder text. Draft and publish reviewed production legal versions below before opening live orders.`,
          )}
        </StatusBanner>
      )}

      {previewLegal&&(
        <Panel
          id="legal-preview-workbench"
          title={copy(`条款全文审阅与发布工作区 · ${legalKindLabel(previewLegal.kind)} (${previewLegal.version})`,`Legal Full-Text Review & Publish · ${legalKindLabel(previewLegal.kind)} (${previewLegal.version})`)}
          subtitle={copy(`SHA-256 内容哈希：${previewLegal.content_hash??"—"} · 已关联客户同意记录：${previewLegal.consent_count??0} 份`,`SHA-256 Digest: ${previewLegal.content_hash??"—"} · Linked customer consents: ${previewLegal.consent_count??0}`)}
          badge={<button type="button" className="button sm" onClick={()=>setPreviewLegal(null)}>{copy("收起全文审阅 ✕","Close review ✕")}</button>}
        >
          <div className="actions" style={{marginBottom:12}}>
            <BizTag dict={LEGAL_STATE_ZH} value={previewLegal.state}/>
            {previewLegal.is_current_active&&<Tag tone="blue">{copy("当前对外生效版本","Currently Active")}</Tag>}
            {(previewLegal.is_demo_fixture||/Development fixture/i.test(previewLegal.content_md??""))&&(
              <Tag tone="red">{copy("警告：包含开发夹具占位文本（禁用于正式生产）","Warning: Demo fixture placeholder (blocked in production)")}</Tag>
            )}
            <CopyId value={previewLegal.content_hash??"—"} short={false}/>
            {previewLegal.state==="draft"&&<Action sm primary run={async()=>{
              await request("/staff/admin/terms/"+previewLegal.id+"/publish","POST",{});
              setPreviewLegal(null);
              reload();
            }}>{copy("确认正文无误并正式发布生效","Confirm & Publish")}</Action>}
          </div>
          <pre className="card-soft" style={{whiteSpace:"pre-wrap",fontFamily:"var(--font-mono)",fontSize:13,lineHeight:1.65,maxHeight:"56vh",overflow:"auto",padding:16}}>
            {previewLegal.content_md??copy("（该记录仅返回元数据，未附带 Markdown 正文）","(Metadata-only record; Markdown body omitted)")}
          </pre>
          {String(previewLegal.content_md??"").trim().length>0&&(
            <div style={{marginTop:14}}>
              <BilingualEntityPanel
                key={String(previewLegal.id)}
                entityType="terms_version"
                entityId={String(previewLegal.id)}
                entityLabel={`${legalKindLabel(previewLegal.kind)} (${previewLegal.version})`}
                purposeCode="CMS_TEMPLATE_TRANSLATION_DRAFT"
                sourceLocale="en-US"
                targetLocale="zh-CN"
                actor={actor}
                fields={[{
                  field_key:"content_md",
                  label:copy("条款正文 (Markdown)","Terms Body (Markdown)"),
                  source_text:String(previewLegal.content_md),
                }]}
              />
            </div>
          )}
        </Panel>
      )}

      <Panel title={copy("合规文档与条款发布版本列表","Compliance & Legal Document Versions")} subtitle={copy("点击「展开全文审阅」在上方全宽区域核对完整 Markdown 条款与内容 SHA-256 摘要；自动标记开发夹具文本。","Click Review Full Text above to inspect the full Markdown document and SHA-256 digest; demo fixture text is automatically flagged.")}>
        <Table
          headers={[
            copy("文档类型","Document Type"),
            copy("版本号","Version"),
            copy("发布与合规状态","Status"),
            copy("生效时间","Effective At"),
            copy("客户签约同意数","Consents"),
            copy("SHA-256 内容摘要","SHA-256 Digest"),
            copy("审阅与发布","Actions"),
          ]}
          rows={(data.termsVersions??[]).map((t:Row)=>{
            const isFixture = Boolean(t.is_demo_fixture || /Development fixture/i.test(t.content_md ?? ""));
            const isSelected = previewLegal?.id === t.id;
            return [
              <div key="k" className="cell-stack">
                <strong>{legalKindLabel(t.kind)}</strong>
                <small className="code">{t.kind}</small>
              </div>,
              <strong key="v" className="code">{t.version}</strong>,
              <div key="st" className="cell-stack">
                <div className="actions">
                  <BizTag dict={LEGAL_STATE_ZH} value={t.state}/>
                  {t.is_current_active&&<Tag tone="blue">{copy("当前生效","Active")}</Tag>}
                </div>
                {isFixture&&<Tag tone="red">{copy("开发夹具文本 (Demo Fixture)","Demo Fixture Text")}</Tag>}
              </div>,
              t.effective_at?stamp(t.effective_at,isZh):copy("草稿待发布","Draft"),
              <span key="cc" className="nowrap"><strong>{t.consent_count??0}</strong> {copy("户/次","consents")}</span>,
              <CopyId key="h" value={t.content_hash??"—"}/>,
              <div key="op" className="actions">
                <button type="button" className={`button sm${isSelected?"":" primary"}`} onClick={()=>setPreviewLegal(isSelected?null:t)}>
                  {isSelected?copy("收起审阅","Hide Review"):copy("展开全文审阅","Review Full Text")}
                </button>
                {t.state==="draft"&&<Action sm primary run={async()=>{
                  await request("/staff/admin/terms/"+t.id+"/publish","POST",{});
                  reload();
                }}>{copy("正式发布生效","Publish")}</Action>}
              </div>,
            ];
          })}
          empty={copy("暂无合规条款版本。","No legal document versions yet.")}
        />
      </Panel>
      <Panel title={copy("起草或发布新条款版本","Draft or Publish New Legal Version")} subtitle={copy("建议先保存草稿并全文审阅无误后再切换发布。","Save as draft first to review full text and SHA-256 digest before publishing.")}>
        <Form label={copy("提交条款版本","Submit Legal Version")} run={async f=>{
          await request("/staff/admin/terms","POST",{
            kind:text(f,"kind"),
            version:text(f,"version"),
            content_md:text(f,"content_md"),
            publish_now:text(f,"publish_now")==="true",
          });
          reload();
        }}>
          <div className="fields three">
            <Select name="kind" label={copy("条款类型","Document Kind")} choices={[
              {id:"terms",label:copy("服务条款 (terms)","Terms of Service (terms)")},
              {id:"privacy",label:copy("隐私政策 (privacy)","Privacy Policy (privacy)")},
              {id:"restricted_items",label:copy("禁限寄说明 (restricted_items)","Restricted Items (restricted_items)")},
              {id:"report_notice",label:copy("报告使用声明 (report_notice)","Report Notice (report_notice)")},
            ]}/>
            <Field name="version" label={copy("版本号 (如 2026.2)","Version (e.g. 2026.2)")}/>
            <Select name="publish_now" label={copy("发布方式","Publish Mode")} choices={[
              {id:"false",label:copy("先保存草稿预览","Save draft first")},
              {id:"true",label:copy("立即发布生效","Publish immediately")},
            ]}/>
          </div>
          <label>{copy("Markdown 正文","Markdown Body")}<textarea name="content_md" rows={8} required minLength={10}/></label>
        </Form>
      </Panel>
    </>}

    {page==="users"&&superAdmin&&<StaffAndCustomerUsersDesk
      staffUsers={data.staffUsers??[]}
      customerCount={Number(data.overviewMetrics?.active_customers??0)}
      actor={actor}
      onSave={reload}
    />}

    {(page==="catalog"||page==="settings")&&<>
      <div className="row between flexwrap" style={{marginBottom:10,gap:8}}>
        <AdminTabs
          active={catalogTab}
          onChange={next=>setCatalogTab(next as typeof catalogTab)}
          tabs={[
            {id:"categories",label:copy("类目运营准入","Category Admissions"),count:(data.categories??[]).length},
            ...(superAdmin?[{id:"offers",label:copy("服务模板与历史费率","Service Offers & Legacy Rates"),count:(data.offers??[]).length}]:[]),
          ]}
        />
        <Link className="button sm" href="/admin/knowledge">{copy("服装知识库与模块目录 →","Catalog & Apparel Knowledge Hub →")}</Link>
      </div>
      {catalogTab==="categories"&&<>
        {admittingCategory&&superAdmin&&(
          <Panel
            id="category-admission-workbench"
            title={copy(`品类准入审核与激活工作台 · ${admittingCategory.labels["zh-CN"]} (${admittingCategory.slug})`,`Category Admission Review · ${admittingCategory.labels.en ?? admittingCategory.labels["zh-CN"]} (${admittingCategory.slug})`)}
            subtitle={copy("激活类目上线前，须登记已通过验证的仓库作业 SOP 编号、影子模板试运行证据，并确认质检台设备与人员培训到位。","Before activating a category, register the verified warehouse SOP reference, shadow-template pilot evidence, equipment verification, and staff training.")}
            badge={<button type="button" className="button sm" onClick={()=>setAdmittingCategory(null)}>{copy("取消审核 ✕","Cancel ✕")}</button>}
          >
            <Form label={copy(`核准激活「${admittingCategory.labels["zh-CN"]}」为正式可售品类`,`Approve & Activate "${admittingCategory.labels.en ?? admittingCategory.labels["zh-CN"]}"`)} run={async f=>{
              await request("/staff/admin/categories/"+admittingCategory.id+"/status","POST",{
                status:"ACTIVE",
                admission_snapshot:{
                  sop_ref:text(f,"sop_ref"),
                  pilot_evidence:text(f,"pilot_evidence"),
                  training_completed:true,
                  equipment_verified:true,
                },
              });
              setAdmittingCategory(null);
              reload();
            }}>
              <div className="fields">
                <Field name="sop_ref" label={copy("仓库标准作业 SOP 编号（必填，如 SOP-BAGS-2026-V1）","Warehouse SOP Reference (required, e.g. SOP-BAGS-2026-V1)")} value={admittingCategory.admission_snapshot?.sop_ref??`SOP-${String(admittingCategory.slug).toUpperCase()}-2026-V1`}/>
                <Field name="pilot_evidence" label={copy("影子模板与实样试运行验证记录（必填）","Shadow Template Pilot & Sample Trial Record (required)")} value={admittingCategory.admission_snapshot?.pilot_evidence??copy("已完成影子模板全流程检验、拍照机位与报告渲染验证","Completed shadow template end-to-end inspection, capture stations, and report render trial")}/>
              </div>
            </Form>
          </Panel>
        )}

        <Panel title={copy("品类准入管控","Category Admission Control")} subtitle={copy("仅已完成 SOP 与质检设备验证的品类可设为正式可售（服装 Apparel 为首发运营品类）；暂停类目不会影响已建在途订单。","Only categories with verified SOPs and inspection equipment can go live (Apparel is the launch category); pausing does not impact active orders.")}>
          <Table
            headers={[
              copy("类目编码","Slug"),
              copy("中文名称","Name (ZH)"),
              copy("英文名称","Name (EN)"),
              copy("准入状态","Status"),
              copy("SOP 与试运行准入材料","SOP & Pilot Evidence"),
              copy("关联已发布模板数","Published Templates"),
              copy("准入操作","Actions"),
            ]}
            rows={(data.categories??[]).map((c:Row)=>{
              const publishedTplCount = (data.templates??[]).filter((t:Row)=>t.category_id===c.id && t.state==="PUBLISHED").length;
              return [
                <span key="sl" className="code"><strong>{c.slug}</strong></span>,
                c.labels["zh-CN"],
                c.labels.en,
                <BizTag key="st" dict={CATEGORY_STATUS_ZH} value={c.status}/>,
                c.admission_snapshot
                  ? <div key="adm" className="cell-stack">
                      <span>SOP: <code className="code">{c.admission_snapshot.sop_ref??(c.admission_snapshot.demo?copy("演示夹具","Demo fixture"):copy("已登记","Recorded"))}</code></span>
                      {c.admission_snapshot.pilot_evidence&&<small className="muted">{c.admission_snapshot.pilot_evidence}</small>}
                    </div>
                  : <span key="adm" className="muted">{copy("尚未登记准入材料","No admission evidence yet")}</span>,
                <span key="tc" className="nowrap">{copy(`${publishedTplCount} 个已发布模板`,`${publishedTplCount} published`)}</span>,
                <div key="ops" className="row flexwrap" style={{gap:6}}>
                  <button type="button" className="button sm" onClick={()=>setTranslatingCategory(translatingCategory?.id===c.id?null:c)}>
                    {translatingCategory?.id===c.id?copy("收起双语","Hide Translations"):copy("双语译文","Translations")}
                  </button>
                  {superAdmin&&c.status!=="ACTIVE"?(
                    <button key="act" type="button" className="button sm primary nowrap" onClick={()=>setAdmittingCategory(c)}>
                      {copy("填写准入并激活 →","Admit & Activate →")}
                    </button>
                  ):superAdmin&&c.status==="ACTIVE"?(
                    <Action key="pa" sm run={async()=>{
                      if(!window.confirm(copy(`确认暂停「${c.labels["zh-CN"]}」对外新建订单？已创建的在途订单仍正常履约。`,`Pause new orders for "${c.labels.en ?? c.labels["zh-CN"]}"? In-flight orders continue normally.`))) return;
                      await request("/staff/admin/categories/"+c.id+"/status","POST",{status:"PAUSED"});reload();
                    }}>{copy("暂停可售","Pause Category")}</Action>
                  ):null}
                </div>,
              ];
            })}
            empty={copy("暂无类目记录。","No categories found.")}
          />
        </Panel>
        {canAuthorTemplate&&<CategoryLocalizationDesk key={translatingCategory?.id??"catalog"}
          actor={actor} initialSlug={translatingCategory?.slug} onPublished={reload}/>}
      </>}

      {catalogTab==="offers"&&superAdmin&&<Panel title={copy("服务模板与历史费率","Service Offers & Historical Reference Rates")} subtitle={copy("此处仅管理履约模板关联。旧费率为历史参考，不用于新单报价。","Manage fulfillment offer bindings only; historical rates are retained for reference and do not quote new orders.")}>
        <Link href="/admin/pricing" className="button primary sm">{copy("管理版本化价目表","Manage Versioned Pricing Books")}</Link>
        <Table
          headers={[
            copy("模板编码","SKU Code"),
            copy("模板名称","Offer Name"),
            copy("历史价格版本","Legacy Price Ver."),
            copy("原费率","Legacy Rate"),
            copy("原数量区间与交期","Legacy Tier & Lead"),
            copy("原生效时间","Effective From"),
            copy("模板状态","Status"),
            copy("操作","Action"),
          ]}
          rows={(data.offers??[]).map((o:Row)=>[
            <strong key="s" className="code">{o.sku_code}</strong>,
            <div key="t" className="cell-stack">
              <strong>{isZh ? (o.title?.["zh-CN"]??o.sku_code) : (o.title?.en??o.title?.["zh-CN"]??o.sku_code)}</strong>
              <small className="muted">{isZh ? (o.title?.en??"") : (o.title?.["zh-CN"]??"")}</small>
            </div>,
            <span key="pv" className="code nowrap">{o.price_version?`v${o.price_version}`:"—"}</span>,
            o.rules?<div key="pr" className="cell-stack"><Money cents={o.rules.package_cents??o.rules.unit_cents} align="left"/><small className="muted">{o.rules.package_cents!=null?copy("整包一口价","Flat package fee"):copy("按件单价","Per-unit fee")}</small></div>:"—",
            o.rules?<span key="rg" className="nowrap">{copy(`${o.rules.minimum}–${o.rules.maximum} 件 · ${o.rules.business_days} 工作日`,`${o.rules.minimum}–${o.rules.maximum} pcs · ${o.rules.business_days} bd`)}</span>:"—",
            o.effective_from?stamp(o.effective_from,isZh):"—",
            <Tag key="en" tone={o.enabled?"green":"gray"}>{o.enabled?copy("已启用","Enabled"):copy("已停用","Disabled")}</Tag>,
            <Action key="op" sm run={async()=>{
              await request("/staff/admin/skus/"+o.sku_code+"/status","POST",{enabled:!o.enabled});
              reload();
            }}>{o.enabled?copy("停用模板关联","Disable Offer"):copy("恢复模板关联","Enable Offer")}</Action>,
          ])}
          empty={copy("暂无已关联模板。","No linked service offers yet.")}
        />
        {(data.templates??[]).some((t:Row)=>t.state==="PUBLISHED")&&<details className="card" style={{marginTop:14}}>
          <summary>{copy("关联已发布的服务模板","Bind Published Inspection Template to Offer")}</summary>
          <p className="small muted">{copy("新准入品类完成能力审批与模板发布后，可在此建立履约关联。绑定模板不发布费率。","Link a newly admitted category's published template here. Binding an offer does not publish pricing rates.")}</p>
          <Form label={copy("保存模板关联","Save Offer Binding")} run={async f=>{
            const tplId=text(f,"template_version_id");
            const tpl=(data.templates??[]).find((t:Row)=>t.id===tplId);
            if(!tpl) throw new Error(copy("请选择已发布的检验模板版本。","Select a published inspection template version."));
            await request("/staff/admin/offers","POST",{
              sku_code:text(f,"sku_code").toLowerCase(),
              category_id:tpl.category_id,
              service_type_id:tpl.service_type_id,
              template_version_id:tpl.id,
              title:{en:text(f,"title_en"),"zh-CN":text(f,"title_zh")},
              enabled:true,
            });
            reload();
          }}>
            <Select name="template_version_id" label={copy("绑定已发布检验模板","Published Template Version")} choices={(data.templates??[]).filter((t:Row)=>t.state==="PUBLISHED").map((t:Row)=>{
              const cat=(data.categories??[]).find((c:Row)=>c.id===t.category_id);
              const svc=(data.services??[]).find((s:Row)=>s.id===t.service_type_id);
              return {id:t.id,label:`${isZh ? (cat?.labels?.["zh-CN"]??cat?.slug??"类目") : (cat?.labels?.en??cat?.slug??"Category")} · ${isZh ? (svc?.labels?.["zh-CN"]??svc?.code??"服务") : (svc?.labels?.en??svc?.code??"Service")} · ${t.template_key} v${t.version}`};
            })}/>
            <div className="inline-form">
              <Field name="sku_code" label={copy("履约编码（小写字母/数字/连字符）","SKU Code (lowercase/digits/hyphen)")}/>
              <Field name="title_zh" label={copy("模板中文名称","Offer Title (ZH)")}/>
              <Field name="title_en" label={copy("模板英文名称","Offer Title (EN)")}/>
            </div>
          </Form>
        </details>}
      </Panel>}
    </>}

    {(page==="templates"||page==="settings")&&<>
      {page==="settings"&&<div className="actions"><Link className="button sm" href={templateHome}>{copy("检查模板工作台","Inspection templates")}</Link></div>}
      {previewTemplate&&(
        <Panel
          id="template-detail-workbench"
          title={copy(`检查模板全宽审阅与版本对比工作台 · ${previewTemplate.template_key} v${previewTemplate.version}`,`Template Full-Width Review & Diff · ${previewTemplate.template_key} v${previewTemplate.version}`)}
          subtitle={copy(
            `适用类目：${previewTemplate.category_label??"—"} · 服务类型：${previewTemplate.service_label??"—"} · 绑定检验能力：${(previewTemplate.capability_codes??[]).join("、")||"无"} · 已关联订单：${previewTemplate.order_count??0} 单`,
            `Category: ${previewTemplate.category_label_en??previewTemplate.category_label??"—"} · Service: ${previewTemplate.service_label_en??previewTemplate.service_label??"—"} · Capabilities: ${(previewTemplate.capability_codes??[]).join(", ")||"None"} · Linked orders: ${previewTemplate.order_count??0}`,
          )}
          badge={supportsLinkedReview?<Link className="button sm" href={templateHome}>{copy("返回版本仓库","Back to versions")}</Link>:<button type="button" className="button sm" onClick={()=>setPreviewTemplate(null)}>{copy("收起模板审阅 ✕","Close review ✕")}</button>}
        >
          <div className="row between flexwrap" style={{marginBottom:12,gap:10}}>
            <div className="actions">
              <BizTag dict={TEMPLATE_STATE_ZH} value={previewTemplate.state}/>
              <span className="small muted">{copy(
                `作者：${previewTemplate.author_name??"系统预置"} · 审核人：${previewTemplate.reviewer_name??(previewTemplate.state==="PUBLISHED"?"已审核":"待独立复核")}`,
                `Author: ${previewTemplate.author_name??"System Seed"} · Reviewer: ${previewTemplate.reviewer_name??(previewTemplate.state==="PUBLISHED"?"Reviewed":"Pending Review")}`,
              )}</span>
              <CopyId value={previewTemplate.id}/>
              {previewTemplate.state==="IN_REVIEW"&&canReviewTemplate&&previewTemplate.author_id!==actor.id&&<Action sm primary run={async()=>{
                await request("/staff/admin/templates/"+previewTemplate.id+"/publish","POST",{});
                if(templateId) templateReview.reload(); else {setPreviewTemplate(null);reload();}
              }}>{copy("确认全部字段无误并独立发布","Confirm All Fields & Publish")}</Action>}
            </div>
            {sameKeyTemplates.length>0&&(
              <label className="row" style={{gap:6,fontSize:12.5}}>
                <span>{copy("对比同模板其他版本：","Compare against version:")}</span>
                <select value={compareTarget?.id??""} onChange={e=>setCompareTemplateId(e.target.value)}>
                  {sameKeyTemplates.map((st:Row)=>{
                    const meta=TEMPLATE_STATE_ZH[st.state];
                    const lbl=meta?(isZh?meta.label:meta.labelEn):st.state;
                    return <option key={st.id} value={st.id}>v{st.version} ({lbl})</option>;
                  })}
                </select>
              </label>
            )}
          </div>

          {previewTemplate.content?.measure_conditions&&(
            <div className="notice" style={{marginBottom:14}}>
              <strong>{copy("锁定测量环境与工器具条件：","Locked Measurement Conditions & Tools:")}</strong> {previewTemplate.content.measure_conditions}
            </div>
          )}

          {compareTarget&&(
            <div className="card-soft" style={{marginBottom:14}}>
              <strong>{copy(`版本差异摘要（当前 v${previewTemplate.version} vs 对照 v${compareTarget.version}）：`,`Version Diff Summary (v${previewTemplate.version} vs v${compareTarget.version}):`)}</strong>
              <p className="small muted" style={{margin:"4px 0 0"}}>
                {copy(
                  `检查项数量：v${previewTemplate.version} 共 ${(previewTemplate.content?.checks??[]).length} 项 vs v${compareTarget.version} 共 ${(compareTarget.content?.checks??[]).length} 项；必拍机位：v${previewTemplate.version} 共 ${(previewTemplate.content?.shots??[]).length} 个 vs v${compareTarget.version} 共 ${(compareTarget.content?.shots??[]).length} 个。`,
                  `Checks: v${previewTemplate.version} has ${(previewTemplate.content?.checks??[]).length} vs v${compareTarget.version} has ${(compareTarget.content?.checks??[]).length}; Required shots: v${previewTemplate.version} has ${(previewTemplate.content?.shots??[]).length} vs v${compareTarget.version} has ${(compareTarget.content?.shots??[]).length}.`,
                )}
              </p>
            </div>
          )}

          <div className="ops-columns">
            <div style={{gridColumn:"1 / -1"}}>
              <h3 style={{marginTop:0}}>{copy(`受控检查字段明细 (${(previewTemplate.content?.checks??[]).length} 项)`,`Controlled Check Fields (${(previewTemplate.content?.checks??[]).length})`)}</h3>
              <Table
                headers={[
                  copy("字段键 (Key)","Key"),
                  copy("中文检查项名称","Check Name (ZH)"),
                  copy("英文报告标签 (Report Label)","Report Label (EN)"),
                  copy("值类型 / 单位","Type / Unit"),
                  copy("标准测量与检验方法","Inspection Method"),
                  copy("必检属性","Required"),
                  copy("强制拍照","Photo Gate"),
                  copy("版本变更","Diff"),
                ]}
                rows={(previewTemplate.content?.checks??[]).map((c:Row)=>{
                  const prevCheck=(compareTarget?.content?.checks??[]).find((x:Row)=>x.key===c.key);
                  const diffKey=!compareTarget
                    ?"base"
                    :!prevCheck
                      ?"added"
                      :(prevCheck.method!==c.method||prevCheck.type!==c.type||prevCheck.required!==c.required||prevCheck.evidence!==c.evidence)
                        ?"changed"
                        :"same";
                  const diffLabel = diffKey==="base"
                    ? copy("基准版本","Baseline")
                    : diffKey==="added"
                      ? copy("新增字段","Added")
                      : diffKey==="changed"
                        ? copy("规则已调整","Modified")
                        : copy("与对照版一致","Unchanged");
                  return [
                    <span key="k" className="code nowrap">{c.key}</span>,
                    <strong key="zh">{c.zh??c.label??"—"}</strong>,
                    c.label??"—",
                    <span key="t" className="nowrap">{c.type}{c.unit?` (${c.unit})`:""}</span>,
                    c.method??"—",
                    c.required?<Tag key="r" tone="blue">{copy("必检","Required")}</Tag>:<Tag key="r" tone="gray">{copy("选检","Optional")}</Tag>,
                    c.evidence?<Tag key="e" tone="yellow">{copy("必拍证据图","Photo Required")}</Tag>:copy("按需拍照","Optional Photo"),
                    <Tag key="d" tone={diffKey==="added"?"green":diffKey==="changed"?"yellow":"gray"}>{diffLabel}</Tag>,
                  ];
                })}
                empty={copy("未配置检查项。","No checks configured.")}
              />
            </div>
          </div>

          <div style={{marginTop:14}}>
            <h3>{copy(`必拍标准证据机位 (${(previewTemplate.content?.shots??[]).length} 个)`,`Mandatory Camera Shots (${(previewTemplate.content?.shots??[]).length})`)}</h3>
            <Table
              headers={[
                copy("机位编码","Shot Code"),
                copy("中文拍摄说明","Description (ZH)"),
                copy("英文报告标签","Report Label (EN)"),
                copy("适用组件","Component"),
              ]}
              rows={(previewTemplate.content?.shots??[]).map((s:Row)=>[
                <span key="k" className="code">{s.code}</span>,
                s.zh??"—",
                s.name??"—",
                s.component??copy("整件默认 (main)","Main unit (main)"),
              ])}
              empty={copy("未配置必拍机位。","No mandatory shots configured.")}
            />
          </div>

          <div style={{marginTop:14}}>
            <BilingualEntityPanel
              key={String(previewTemplate.id)}
              entityType="inspection_template"
              entityId={String(previewTemplate.id)}
              entityLabel={copy(`检查模板：${String(previewTemplate.template_key)} v${previewTemplate.version}`,`Template: ${String(previewTemplate.template_key)} v${previewTemplate.version}`)}
              actor={actor}
              fields={[
                {
                  field_key: "measure_conditions",
                  label: copy("测量环境与工器具条件","Measurement Conditions & Tools"),
                  source_text: String(previewTemplate.content?.measure_conditions??""),
                  source_revision: Number(previewTemplate.version??1),
                },
                ...(previewTemplate.content?.checks??[]).map((c:Row)=>({
                  field_key: `check_${String(c.key)}`,
                  label: copy(`检查项：${String(c.zh??c.label??c.key)}`,`Check: ${String(c.label??c.zh??c.key)}`),
                  source_text: String(c.method??c.zh??""),
                  source_revision: Number(previewTemplate.version??1),
                })),
              ]}
            />
          </div>
        </Panel>
      )}

      {!supportsLinkedReview&&<>
      <Panel title={copy("检验能力准入与独立审批","Inspection Capability Admission & Dual Approval")} subtitle={copy("检查模板必须绑定已获独立批准的检验能力；能力创建人与审批人不得为同一人。","Templates must bind approved capabilities; creator and approver cannot be the same user.")} badge={<div className="actions"><Link className="button sm" href="/admin/knowledge">{copy("服装专业知识库 →","Apparel Knowledge Hub →")}</Link><Link className="button sm" href="/admin/measurement-templates">{copy("动态测量 SVG 模板 →","Measurement SVG Templates →")}</Link></div>}>
        <Table headers={[
          copy("能力编码","Capability Code"),
          copy("标准检验方法与工器具","Standard Method & Tools"),
          copy("审批状态","Approval Status"),
          copy("操作","Action"),
        ]} rows={(data.allCapabilities??data.capabilities).map((cap:Row)=>[
          <span key="c" className="code">{cap.code}</span>,
          cap.method,
          <Tag key="st" tone={cap.revoked_at?"red":cap.approved_by?"green":"yellow"}>{cap.revoked_at?copy("已撤销","Revoked"):cap.approved_by?copy("已独立批准","Approved"):copy("待独立审批","Pending Approval")}</Tag>,
          !cap.revoked_at&&!cap.approved_by&&canReviewTemplate&&cap.approval?.author_id!==actor.id?
            <Action key="a" sm primary run={async()=>{await request("/staff/admin/capabilities/"+cap.id+"/approve","POST",{});reload();}}>{copy("独立批准能力","Approve Capability")}</Action>:
          !cap.revoked_at&&cap.approved_by&&superAdmin?
            <Action key="r" sm run={async()=>{await request("/staff/admin/capabilities/"+cap.id+"/revoke","POST",{reason:"Admin revoked capability admission"});reload();}}>{copy("撤销能力","Revoke")}</Action>:null,
        ])} empty={copy("暂无检验能力记录。","No capabilities found.")}/>
        {canAuthorTemplate&&<>
          <hr className="divider"/>
          <Form inline label={copy("提交新增检验能力","Submit New Inspection Capability")} run={async f=>{
            await request("/staff/admin/capabilities","POST",{code:text(f,"code"),method:text(f,"method")});reload();
          }}><Field name="code" label={copy("能力编码","Capability Code")}/><Field name="method" label={copy("标准方法与工具说明","Method & Equipment")}/></Form>
        </>}
      </Panel>
      <Panel title={copy("模板版本仓库与独立审核发布","Template Repository & Dual-Control Release")} subtitle={copy("点击「全宽审阅与对比」在上方展开完整检查项、测量条件及版本差异对比；已绑定订单锁定下单时的模板版本。","Click Review & Diff to expand full checks, conditions, and version comparisons; orders lock the template revision at purchase.")}>
        <Table headers={[
          copy("模板键","Template Key"),
          copy("版本","Version"),
          copy("适用类目 / 服务","Category / Service"),
          copy("发布状态","Status"),
          copy("关联能力","Capabilities"),
          copy("检查项 / 机位","Checks / Shots"),
          copy("作者 / 审核人","Author / Reviewer"),
          copy("关联订单","Orders"),
          copy("操作","Actions"),
        ]} rows={(data.templates??[]).map((t:Row)=>{
          const isSelected = previewTemplate?.id === t.id;
          return [
            <strong key="k" className="code">{t.template_key}</strong>,
            <span key="v" className="code nowrap">v{t.version}</span>,
            <span key="cs">{t.category_label??"—"} · {t.service_label??"—"}</span>,
            <BizTag key="st" dict={TEMPLATE_STATE_ZH} value={t.state}/>,
            (t.capability_codes??[]).join(", ")||"—",
            t.content?.checks?copy(`${t.content.checks.length} 项 / ${(t.content.shots??[]).length} 机位`,`${t.content.checks.length} checks / ${(t.content.shots??[]).length} shots`):"—",
            <span key="au" className="small">{t.author_name??copy("系统","System")} / {t.reviewer_name??(t.state==="PUBLISHED"?copy("已审","Reviewed"):copy("待审","Pending"))}</span>,
            <span key="oc" className="nowrap">{copy(`${t.order_count??0} 单`,`${t.order_count??0} orders`)}</span>,
            <div key="op" className="actions">
              <button type="button" className={`button sm nowrap${isSelected?"":" primary"}`} onClick={()=>setPreviewTemplate(isSelected?null:t)}>
                {isSelected?copy("收起审阅","Hide Review"):copy("全宽审阅与对比","Review & Diff")}
              </button>
              <Link className="button sm" href={`/admin/templates/${t.id}`}>{copy("版本直达","Open version")}</Link>
              {t.state==="IN_REVIEW"&&canReviewTemplate&&t.author_id!==actor.id&&
                <Action sm primary run={async()=>{await request("/staff/admin/templates/"+t.id+"/publish","POST",{});reload();}}>{copy("独立审核发布","Publish")}</Action>}
              {t.state==="IN_REVIEW"&&t.author_id===actor.id&&<small className="muted">{copy("须非作者独立复核","Requires independent reviewer")}</small>}
            </div>,
          ];
        })} empty={copy("暂无模板版本。","No template versions found.")}/>
        {!!data.categories.length&&canAuthorTemplate&&<TemplateAuthorForm
          categories={data.categories}
          services={data.services}
          capabilities={data.capabilities}
          onSave={reload}
        />}
      </Panel>
      </>}
    </>}

    {page==="shipping-rates"&&superAdmin&&<ShippingRateConfigPanel rates={data.shippingRates??[]} onSave={reload}/>}

    <StaffObjectDrawer target={drawer} actor={actor} onClose={()=>setDrawer(null)}/>
  </>;
}

const STAFF_ROLE_OPTIONS:[string,[string,string],[string,string]][]=[
  ["receiver",["收货员 (receiver)","Receiver (receiver)"],["扫描运单、包裹实收建档、拆包上架与实物识别","Scan waybills, receive & unpack parcels, put away, identify items"]],
  ["inspector",["检查员 (inspector)","Inspector (inspector)"],["领取质检任务、录入实测数据与上传机位证据照","Claim QC tasks, record measurements & upload camera evidence"]],
  ["reviewer",["独立复核员 (reviewer)","Independent QA Reviewer (reviewer)"],["非本人报告复核批准、检查能力与模板独立审核","Review/approve other inspectors' reports, capabilities & templates"]],
  ["warehouse_admin",["仓管主管 (warehouse_admin)","Warehouse Admin (warehouse_admin)"],["库位管理、出库称重报价、打包交接与盘点复核","Bins, outbound weigh/quote, packing/handover & stocktake approval"]],
  ["support",["客服专员 (support)","Customer Support (support)"],["订单查询、工单回复、未匹配包裹认领与异常跟进","Order tracking, support tickets, unclaimed binding & manual quotes"]],
  ["finance",["财务专员 (finance)","Finance Specialist (finance)"],["联合对账账本、退款核验与事故赔付打款核销","Reconciliation ledger, refund review & incident compensation payout"]],
  ["template_admin",["模板管理员 (template_admin)","Template Admin (template_admin)"],["规划品类、提交检验能力与编写品类检查模板","Author category admissions, capabilities & inspection templates"]],
  ["super_admin",["超级管理员 (super_admin)","Super Admin (super_admin)"],["全局配置、条款发布、价格上架、权限管控与双人终审","Global settings, legal publish, pricing, RBAC & dual-control sign-off"]],
];

function QuotePolicyEditor({policy,onSave}:{policy?:Row;onSave:()=>void}) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const [saved,setSaved]=useState(false);
  if(!policy)return <p role="status">{copy("正在读取报价有效期…","Loading quote validity policy…")}</p>;
  return <Panel title={copy("报价有效期","Quote Validity Policy")} subtitle={copy("仅影响保存后新生成的报价；历史报价和已提交订单保留原截止时间。人工报价仍可单独指定截止时间。","Applies only to quotes created after saving; existing quotes and submitted orders retain their original deadlines. Manual quotes can still specify custom validity windows.")}>
    <p className="muted">{copy("单位为分钟：60分钟=1小时，1440分钟=1天。保存需要最近10分钟内完成员工MFA。报价到期后原价失效，已打开的收银台同样需要关闭。","Units are in minutes (60 min = 1 hr, 1440 min = 1 day). Requires recent staff MFA within 10 minutes. Expired quotes invalidate open checkout sessions.")}</p>
    <Form key={policy.updated_at??"default"} label={copy("保存报价有效期","Save Quote Validity")} run={async fields=>{
      setSaved(false);
      await request("/staff/admin/quote-policy","POST",{
        inspection_minutes:Number(text(fields,"inspection_minutes")),dispatch_minutes:Number(text(fields,"dispatch_minutes")),
        storage_minutes:Number(text(fields,"storage_minutes")),expected_updated_at:policy.updated_at,
      });setSaved(true);onSave();
    }}>
      <Field name="inspection_minutes" label={copy("自动质检及范围补款报价（分钟）","Auto QC & Scope Adjustment Quotes (min)")} type="number" min={30} max={43200} step={1} value={policy.inspection_minutes}/>
      <Field name="dispatch_minutes" label={copy("发运报价（分钟）","Outbound Dispatch Quotes (min)")} type="number" min={30} max={43200} step={1} value={policy.dispatch_minutes}/>
      <Field name="storage_minutes" label={copy("续存报价（分钟）","Storage Extension Quotes (min)")} type="number" min={30} max={43200} step={1} value={policy.storage_minutes}/>
    </Form>
    {saved&&<p role="status">{copy("报价有效期已保存。已有报价未作修改。","Quote validity saved. Historical quotes remain unchanged.")}</p>}
  </Panel>;
}

function BusinessCalendarEditor({calendar,onSave}:{calendar?:Row;onSave:()=>void}) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const [holidays,setHolidays]=useState<string[]>(()=>[...(calendar?.holidays??[])].sort());
  const [workdays,setWorkdays]=useState<string[]>(()=>[...(calendar?.extra_workdays??[])].sort());
  const [pickHoliday,setPickHoliday]=useState("");
  const [pickWorkday,setPickWorkday]=useState("");
  useEffect(()=>{
    setHolidays([...(calendar?.holidays??[])].sort());
    setWorkdays([...(calendar?.extra_workdays??[])].sort());
  },[calendar]);
  const addDate=(list:string[],setter:(v:string[])=>void,ymd:string)=>{
    if(!/^\d{4}-\d{2}-\d{2}$/.test(ymd) || list.includes(ymd)) return;
    setter([...list,ymd].sort());
  };
  return <Panel title={copy("工作日历与节假日配置","Business Calendar & SLA Holidays")} subtitle={copy("通过日历点选添加或移除日期，SLA 承诺工作日自动跳过法定节假日并计入调休补班日。","Pick dates to add or remove; SLA business-day calculations skip statutory holidays and include adjusted workdays.")}>
    <div className="ops-columns">
      <div className="card" style={{margin:0}}>
        <h3 style={{marginTop:0}}>{copy("法定节假日","Statutory Holidays")} ({holidays.length})</h3>
        <div className="inline-form">
          <div style={{flex:"1 1 200px"}}>
            <DateInput name="pick_holiday" onValueChange={setPickHoliday}/>
          </div>
          <button type="button" className="button sm" disabled={!pickHoliday} onClick={()=>addDate(holidays,setHolidays,pickHoliday)}>{copy("+ 添加节假日","+ Add Holiday")}</button>
        </div>
        <div className="date-chips">
          {holidays.length?holidays.map(d=><span key={d} className="date-chip">{d}<button type="button" aria-label={copy(`移除 ${d}`,`Remove ${d}`)} onClick={()=>setHolidays(holidays.filter(x=>x!==d))}>×</button></span>):<span className="muted small">{copy("暂未配置节假日","No holidays configured")}</span>}
        </div>
      </div>
      <div className="card" style={{margin:0}}>
        <h3 style={{marginTop:0}}>{copy("调休补班工作日","Adjusted Workdays")} ({workdays.length})</h3>
        <div className="inline-form">
          <div style={{flex:"1 1 200px"}}>
            <DateInput name="pick_workday" onValueChange={setPickWorkday}/>
          </div>
          <button type="button" className="button sm" disabled={!pickWorkday} onClick={()=>addDate(workdays,setWorkdays,pickWorkday)}>{copy("+ 添加补班日","+ Add Workday")}</button>
        </div>
        <div className="date-chips">
          {workdays.length?workdays.map(d=><span key={d} className="date-chip">{d}<button type="button" aria-label={copy(`移除 ${d}`,`Remove ${d}`)} onClick={()=>setWorkdays(workdays.filter(x=>x!==d))}>×</button></span>):<span className="muted small">{copy("暂未配置调休补班日","No adjusted workdays configured")}</span>}
        </div>
      </div>
    </div>
    <div className="actions" style={{marginTop:12}}>
      <Action primary run={async()=>{
        await request("/staff/admin/calendar","POST",{holidays,extra_workdays:workdays});
        onSave();
      }}>{copy("保存工作日历配置","Save Calendar")}</Action>
    </div>
  </Panel>;
}

function StaffAndCustomerUsersDesk({
  staffUsers,customerCount,actor,onSave,
}:{
  staffUsers:Row[];customerCount:number;actor:Row;onSave:()=>void;
}) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const [editingStaff,setEditingStaff]=useState<Row|null>(null);
  const [selectedRoles,setSelectedRoles]=useState<string[]>([]);
  const openStaffEditor=(u:Row)=>{
    setSelectedRoles([...(u.roles??[])]);
    setEditingStaff(u);
  };
  return <>
    <StatusBanner tone="info" title={copy(`客户 360 档案目录与账号管控（累计注册客户 ${customerCount} 户）`,`Customer 360 Directory & Account Governance (${customerCount} registered accounts)`)}>
      {copy("按永久收件码 ","Search customers by permanent receiving code ")}
      <span className="code">QCW-...</span>
      {copy(" 检索客户、排查归属与收支往来、或管控账号风控状态，请进入专用客户工作台。"," for ownership, billing ledger, or risk controls in the Customer Directory.")}{" "}
      <Link className="button sm primary" href="/admin/customers">{copy("前往客户档案目录 →","Open Customer Directory →")}</Link>
    </StatusBanner>
    <Panel title={copy("内部员工账号与 RBAC 角色列表","Staff Accounts & RBAC Roles")} subtitle={copy("点击「配置角色权限」通过多选卡片调整岗位权限；变更角色或停用账号均记录审计原因并即时生效。","Click Configure Roles to adjust staff roles; role changes and suspensions require an audit reason and take effect immediately.")}>
      <Table headers={[
        copy("员工账号","Staff Account"),
        copy("账号状态","Status"),
        copy("已分配岗位角色","Assigned Roles"),
        copy("权限与账号管控","Actions"),
      ]} rows={staffUsers.map((u:Row)=>[
        <div key="u" className="cell-stack">
          <strong>{u.display_name??u.id.slice(0,8)}</strong>
          <small className="code">{u.email??"—"}</small>
        </div>,
        <Tag key="st" tone={u.status==="disabled"?"red":"green"}>{u.status==="disabled"?copy("已停用","Disabled"):copy("正常在岗","Active")}</Tag>,
        <div key="roles" className="actions">
          {(u.roles??[]).length?(u.roles as string[]).map(r=><Tag key={r} tone="blue">{roleLabel(r,locale)}</Tag>):<span className="muted">{copy("未分配角色","Unassigned")}</span>}
        </div>,
        <div key="ops" className="actions">
          <button type="button" className="button sm primary" onClick={()=>openStaffEditor(u)}>{copy("配置角色权限","Configure Roles")}</button>
          {u.id!==actor.id&&<Action sm run={async()=>{
            const nextStatus=u.status==="disabled"?"active":"disabled";
            await request("/staff/users/"+u.id+"/status","POST",{status:nextStatus,reason:nextStatus==="disabled"?"Admin disabled staff account":"Admin reactivated staff account"});
            onSave();
          }}>{u.status==="disabled"?copy("恢复账号","Enable"):copy("停用账号","Disable")}</Action>}
        </div>,
      ])} empty={copy("暂无员工账号。","No staff accounts found.")}/>
    </Panel>
    <Panel title={copy("各岗位业务模块访问与隐私隔离边界矩阵","Role Access & Privacy Redaction Matrix")} subtitle={copy("所有权限以服务端角色校验为准；非超管角色访问客户邮箱自动脱敏，非财务角色隐藏实付与赔付金额。","Enforced server-side; non-super-admin staff see masked customer emails and non-finance staff cannot inspect cash/compensation figures.")}>
      <Table headers={[
        copy("岗位名称","Role"),
        copy("可进入工作台","Workspaces"),
        copy("核心可执行业务能力","Authorized Capabilities"),
        copy("禁止越权与脱敏边界","Restricted Boundaries"),
      ]} rows={[
        [
          copy("收货与库管员 (receiver)","Receiver (receiver)"),
          copy("仓库台 + 物流监控","Warehouse + Logistics"),
          copy("扫码实收包裹、拆包生成实物条码、绑定订单预期行、SKU 核身、库位移转、盘点录入","Parcel intake, unpack & item labeling, order line assignment, verification, bin moves, stocktake entry"),
          copy("不可进入财务/退款/模板发布；客户完整邮箱不可见","No admin finance/refunds/template publish; full customer email masked"),
        ],
        [
          copy("现场质检员 (inspector)","Inspector (inspector)"),
          copy("仓库检查执行台","Warehouse Inspection Workbench"),
          copy("领取待检任务、录入多次实测数据与异常取证照、上传必拍机位照、提交检查任务","Claim QC tasks, record multi-round readings & defect photos, upload mandatory shots, submit tasks"),
          copy("严禁批准本人或他人报告 (QA 复核)；不可修改订单状态或财务数据","Cannot QA-approve any report; no order-state overrides or finance actions"),
        ],
        [
          copy("独立 QA 复核员 (reviewer)","QA Reviewer (reviewer)"),
          copy("仓库报告复核台","Warehouse Report Review"),
          copy("校对报告英文表述与瑕疵标注、独立批准或退回非本人报告、独立审批检验能力与模板","Proofread reports, approve/return other inspectors' reports, approve capabilities & templates"),
          copy("严禁批准本人提交的报告或本人编写的模板；不可执行退款或收货","SoD blocks self-approval of reports/templates; no refunds or receiving"),
        ],
        [
          copy("仓库主管 (warehouse_admin)","Warehouse Admin (warehouse_admin)"),
          copy("仓库全模块 + 物流","Full Warehouse + Logistics"),
          copy("出库批次称重与运费报价、打包与承运商交接、盘点差异独立复核、运单号纠偏","Outbound weigh & freight quote, pack & handover, stocktake variance approval, waybill correction"),
          copy("不可执行退款终审或修改系统级条款与员工角色","Cannot execute refund final approval or edit legal terms / staff roles"),
        ],
        [
          copy("客服与运营专员 (support)","Support Specialist (support)"),
          copy("管理后台 (订单/客户/工单/物流)","Admin (Orders/Customers/Tickets/Logistics)"),
          copy("订单全链路追踪、人工报价核定、无主包裹认领核验、工单回复与转派、质检只读监督","Order trace, manual quotes, unclaimed binding review, tickets, read-only QC monitoring"),
          copy("客户邮箱脱敏显示 (如 c***@...)；财务实付/赔付金额隐藏；不可现场录入质检数据","Customer email masked; finance amounts hidden; no shop-floor QC data entry"),
        ],
        [
          copy("财务专员 (finance)","Finance Specialist (finance)"),
          copy("管理后台 (财务/支付/退款/客户)","Admin (Finance/Payments/Refunds/Customers)"),
          copy("支付流水与渠道对账、争议冻结解冻、事故赔付方案审批与打款水单核销、导出账本 CSV","Payment reconciliation, dispute freezes, incident compensation payouts, ledger CSV exports"),
          copy("客户邮箱脱敏显示；不可操作仓库收货、质检录入或修改系统配置","Customer email masked; no receiving, inspection entry, or global configuration writes"),
        ],
        [
          copy("模板管理员 (template_admin)","Template Admin (template_admin)"),
          copy("管理后台 (仓址及模板)","Admin (Catalog & Templates)"),
          copy("新建规划类目、提交新增检验能力、编写品类检查模板版本提交审核","Draft category admissions, submit capabilities, author inspection template revisions"),
          copy("严禁自行批准本人提交的检验能力或模板版本 (须独立 reviewer/super_admin 审核)","Cannot self-approve capabilities or templates (requires independent reviewer)"),
        ],
        [
          copy("超级管理员 (super_admin)","Super Admin (super_admin)"),
          copy("管理后台 + 仓库台全模块","All Admin & Warehouse Modules"),
          copy("全局配置、法务条款发布、可售套餐定价、员工角色授权、非本人退款/处置/事故终审","Global config, legal publish, pricing, RBAC, second-person refund/disposal/incident sign-off"),
          copy("同样受双人职责分离 (SoD) 约束：本人发起的退款、事故方案、处置单或模板不可自审","Still bound by SoD: cannot approve own refunds, compensations, disposals, or templates"),
        ],
      ]}/>
    </Panel>
    <Panel title={copy("平台核心职责分离 (SoD) 守卫矩阵","Separation of Duties (SoD) Guard Matrix")}>
      <Table headers={[
        copy("敏感业务操作","Sensitive Operation"),
        copy("授权角色","Authorized Roles"),
        copy("强制服务端守卫","Mandatory Server-Side Guard"),
      ]} rows={[
        [copy("报告录入与独立复核","Inspection & QA Review"),copy("检查员 / 独立复核员","Inspector / Independent Reviewer"),copy("检查员不得批准本人生成的检查报告，且须逐项覆盖图片/测量字段","Inspectors cannot approve their own reports; all readings & required photos must be complete")],
        [copy("退款独立审批与驳回","Refund Approval / Rejection"),copy("超级管理员（第二人）","Super Admin (Second Person)"),copy("申请人不得审批本人发起的退款，须 15 分钟内员工 MFA 确认","Requester cannot approve their own refund; requires staff MFA within 15 minutes")],
        [copy("价格与检查模板发布","Pricing & Template Publication"),copy("模板管理员 + 独立审核人","Author + Independent Reviewer"),copy("非作者独立审阅全部字段后方可发布；已确认订单永久保留快照","Separate reviewer checks all fields before publish; orders freeze purchase-time snapshots")],
        [copy("逾期/违禁件双人处置","Overdue / Prohibited Disposal"),copy("仓管提交 + 另一管理员复核","Proposer + Second Admin Reviewer"),copy("执行须受控开关开启且保留通知与毁弃见证记录","Requires execution policy gate, customer notifications, and witness evidence")],
        [copy("物流密钥与接口管理","Carrier Keys & Endpoints"),copy("超级管理员","Super Admin"),copy("供应商密钥仅在服务端环境变量加密加载","Provider secrets load strictly via encrypted server configuration")],
      ]}/>
    </Panel>
    <ModalDrawer
      open={Boolean(editingStaff)}
      onClose={()=>setEditingStaff(null)}
      title={editingStaff?copy(`配置员工角色权限 · ${editingStaff.display_name??editingStaff.email}`,`Configure Staff Roles · ${editingStaff.display_name??editingStaff.email}`):""}
      subtitle={copy("勾选该员工需承担的岗位角色（至少保留 1 项或停用账号），保存后立即更新服务端权限。","Select the roles assigned to this staff member (keep at least 1 role or disable account). Updates apply server-side immediately.")}
    >
      {editingStaff&&<Form label={copy("保存角色权限变更","Save Role Assignments")} run={async f=>{
        if(!selectedRoles.length) throw new Error(copy("请至少勾选一个员工角色，或直接停用该账号。","Select at least one role or disable the account instead."));
        await request("/staff/users/"+editingStaff.id+"/roles","POST",{
          roles:selectedRoles,
          reason:text(f,"reason"),
        });
        setEditingStaff(null);
        onSave();
      }}>
        <div className="role-grid">
          {STAFF_ROLE_OPTIONS.map(([code,titlePair,descPair])=><label key={code} className="role-chip">
            <input
              type="checkbox"
              checked={selectedRoles.includes(code)}
              onChange={e=>setSelectedRoles(prev=>e.target.checked?[...prev,code]:prev.filter(x=>x!==code))}
            />
            <div>
              <div>{isZh?titlePair[0]:titlePair[1]}</div>
              <small>{isZh?descPair[0]:descPair[1]}</small>
            </div>
          </label>)}
        </div>
        <Field name="reason" label={copy("权限变更原因（审计必填）","Role Change Audit Reason (required)")} value={copy("岗位职责调整","Role responsibility adjustment")}/>
      </Form>}
    </ModalDrawer>
  </>;
}

function TemplateAuthorForm({
  categories,services,capabilities,onSave,
}:{
  categories:Row[];services:Row[];capabilities:Row[];onSave:()=>void;
}) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const [editorMode,setEditorMode]=useState<"visual"|"json">("visual");
  const [selectedCaps,setSelectedCaps]=useState<string[]>(()=>capabilities[0]?.id?[capabilities[0].id]:[]);
  const [checks,setChecks]=useState<Row[]>([
    {key:"overall_appearance",label:"Overall appearance",zh:"\u6574\u4f53\u5916\u89c2",type:"string",unit:"",method:"Visual inspection",required:true,evidence:false},
    {key:"length_cm",label:"Length",zh:"\u957f\u5ea6",type:"number",unit:"cm",method:"Calibrated tape",required:true,evidence:true},
  ]);
  const [shots,setShots]=useState<Row[]>([
    {code:"front",name:"Front overview",zh:"\u6b63\u9762\u5168\u8c8c"},
    {code:"label",name:"Brand / care label",zh:"\u54c1\u724c\u4e0e\u6d17\u6c34\u6807"},
  ]);
  const [measureCond,setMeasureCond]=useState("Natural flat without tension, measured with calibrated tape.");
  const [rawJson,setRawJson]=useState("");
  const buildJsonObj=()=>({
    measure_conditions:measureCond,
    checks:checks.map(c=>({
      key:c.key,label:c.label,zh:c.zh,type:c.type,
      ...(c.unit?{unit:c.unit}:{}),
      method:c.method,required:Boolean(c.required),evidence:Boolean(c.evidence),
    })),
    shots:shots.filter(s=>s.code.trim()).map(s=>({code:s.code.trim(),name:s.name.trim()||s.code.trim(),zh:s.zh.trim()||s.code.trim()})),
  });
  const switchMode=(next:"visual"|"json")=>{
    if(next==="json") {
      setRawJson(JSON.stringify(buildJsonObj(),null,2));
    } else if(rawJson.trim()) {
      try {
        const parsed=JSON.parse(rawJson);
        if(Array.isArray(parsed.checks)) setChecks(parsed.checks);
        if(Array.isArray(parsed.shots)) setShots(parsed.shots);
        if(typeof parsed.measure_conditions==="string") setMeasureCond(parsed.measure_conditions);
      } catch {}
    }
    setEditorMode(next);
  };
  return <div className="card" style={{marginTop:14}}>
    <div className="row" style={{marginBottom:10}}>
      <h3 style={{margin:0}}>{copy("编写并提交新模板版本","Author & Submit New Template Revision")}</h3>
      <div className="actions">
        <button type="button" className={"button sm"+(editorMode==="visual"?" primary":"")} onClick={()=>switchMode("visual")}>{copy("可视化构建器","Visual Builder")}</button>
        <button type="button" className={"button sm"+(editorMode==="json"?" primary":"")} onClick={()=>switchMode("json")}>{copy("高级 JSON 模式","Advanced JSON")}</button>
      </div>
    </div>
    <Form label={copy("提交模板至独立审核","Submit Template for Review")} run={async f=>{
      if(!selectedCaps.length) throw new Error(copy("请至少勾选一项已批准的检验能力。","Select at least one approved inspection capability."));
      const content=editorMode==="json"?JSON.parse(text(f,"content")):buildJsonObj();
      await request("/staff/admin/templates","POST",{
        template_key:text(f,"key"),
        category_id:text(f,"category"),
        service_type_id:text(f,"service"),
        capability_ids:selectedCaps,
        content,
      });
      onSave();
    }}>
      <div className="fields three">
        <Field name="key" label={copy("模板键 (如 bags-std)","Template Key (e.g. bags-std)")}/>
        <Select name="category" label={copy("适用类目","Category")} choices={categories.map((c:Row)=>({id:c.id,label:isZh?(c.labels["zh-CN"]??c.labels.en):(c.labels.en??c.labels["zh-CN"])}))}/>
        <Select name="service" label={copy("服务类型","Service Type")} choices={services.map((x:Row)=>({id:x.id,label:isZh?(x.labels["zh-CN"]??x.labels.en):(x.labels.en??x.labels["zh-CN"])}))}/>
      </div>
      <div>
        <span style={{fontWeight:650,fontSize:12.5,display:"block",marginBottom:6}}>{copy("绑定获批检验能力（支持多选）","Bind Approved Capabilities (multi-select)")}</span>
        <div className="role-grid">
          {capabilities.map((cap:Row)=><label key={cap.id} className="role-chip">
            <input
              type="checkbox"
              checked={selectedCaps.includes(cap.id)}
              onChange={e=>setSelectedCaps(prev=>e.target.checked?[...prev,cap.id]:prev.filter(x=>x!==cap.id))}
            />
            <div>
              <div className="code">{cap.code}</div>
              <small>{cap.method}</small>
            </div>
          </label>)}
        </div>
      </div>
      {editorMode==="visual"?<>
        <label>{copy("测量与拍摄环境说明","Measurement & Capture Conditions")}
          <input value={measureCond} onChange={e=>setMeasureCond(e.target.value)}/>
        </label>
        <div>
          <div className="row" style={{marginBottom:6}}>
            <strong>{copy("检查项列表","Check Items")} ({checks.length})</strong>
            <button type="button" className="button sm" onClick={()=>setChecks([...checks,{key:`check_${checks.length+1}`,label:"New check",zh:copy("新增检查项","New check"),type:"string",unit:"",method:"Visual",required:true,evidence:false}])}>{copy("+ 新增检查项","+ Add Check")}</button>
          </div>
          {checks.map((ck,idx)=><div key={idx} className="card" style={{padding:10,marginBottom:8}}>
            <div className="fields three">
              <label>{copy("字段键 (key)","Field Key")}<input value={ck.key} onChange={e=>setChecks(checks.map((x,i)=>i===idx?{...x,key:e.target.value}:x))} required/></label>
              <label>{copy("中文名称","Label (ZH)")}<input value={ck.zh??""} onChange={e=>setChecks(checks.map((x,i)=>i===idx?{...x,zh:e.target.value}:x))} required/></label>
              <label>{copy("英文标签 (Report Label)","Report Label (EN)")}<input value={ck.label??""} onChange={e=>setChecks(checks.map((x,i)=>i===idx?{...x,label:e.target.value}:x))} required/></label>
            </div>
            <div className="fields three" style={{marginTop:8}}>
              <label>{copy("值类型","Value Type")}
                <select value={ck.type??"string"} onChange={e=>setChecks(checks.map((x,i)=>i===idx?{...x,type:e.target.value}:x))}>
                  <option value="string">{copy("文本观察 (string)","Text note (string)")}</option>
                  <option value="number">{copy("数值测量 (number)","Numeric measurement (number)")}</option>
                  <option value="boolean">{copy("布尔判断 (boolean)","Pass/Fail boolean (boolean)")}</option>
                </select>
              </label>
              <label>{copy("单位（数值选填，如 cm / g）","Unit (optional, e.g. cm / g)")}<input value={ck.unit??""} onChange={e=>setChecks(checks.map((x,i)=>i===idx?{...x,unit:e.target.value}:x))}/></label>
              <label>{copy("检验方法/工具","Inspection Method / Tool")}<input value={ck.method??""} onChange={e=>setChecks(checks.map((x,i)=>i===idx?{...x,method:e.target.value}:x))} required/></label>
            </div>
            <div className="row" style={{marginTop:8}}>
              <div className="actions">
                <label className="check"><input type="checkbox" checked={Boolean(ck.required)} onChange={e=>setChecks(checks.map((x,i)=>i===idx?{...x,required:e.target.checked}:x))}/> {copy("必检项","Required")}</label>
                <label className="check"><input type="checkbox" checked={Boolean(ck.evidence)} onChange={e=>setChecks(checks.map((x,i)=>i===idx?{...x,evidence:e.target.checked}:x))}/> {copy("强制拍照取证","Photo Required")}</label>
              </div>
              {checks.length>1&&<button type="button" className="button sm" onClick={()=>setChecks(checks.filter((_,i)=>i!==idx))}>{copy("移除此项","Remove")}</button>}
            </div>
          </div>)}
        </div>
        <div>
          <div className="row" style={{marginBottom:6}}>
            <strong>{copy("组件必拍机位","Mandatory Camera Shots")} ({shots.length})</strong>
            <button type="button" className="button sm" onClick={()=>setShots([...shots,{code:`shot_${shots.length+1}`,name:"Detail view",zh:copy("细节机位","Detail view")}])}>{copy("+ 新增必拍机位","+ Add Shot")}</button>
          </div>
          {shots.map((sh,idx)=><div key={idx} className="inline-form" style={{marginBottom:6}}>
            <label>{copy("机位编码","Shot Code")}<input value={sh.code} onChange={e=>setShots(shots.map((x,i)=>i===idx?{...x,code:e.target.value}:x))} required/></label>
            <label>{copy("中文名称","Label (ZH)")}<input value={sh.zh??""} onChange={e=>setShots(shots.map((x,i)=>i===idx?{...x,zh:e.target.value}:x))} required/></label>
            <label>{copy("英文名称","Label (EN)")}<input value={sh.name??""} onChange={e=>setShots(shots.map((x,i)=>i===idx?{...x,name:e.target.value}:x))} required/></label>
            {shots.length>1&&<button type="button" className="button sm" onClick={()=>setShots(shots.filter((_,i)=>i!==idx))}>{copy("移除","Remove")}</button>}
          </div>)}
        </div>
      </>:<label>{copy("模板结构 JSON","Template Structure JSON")}<textarea name="content" rows={10} value={rawJson} onChange={e=>setRawJson(e.target.value)} required/></label>}
    </Form>
  </div>;
}

function ShippingRateConfigPanel({rates,onSave}:{rates:Row[];onSave:()=>void}) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const [preview,setPreview]=useState<Row>();
  const latestRate=rates[0];
  return <>
    <Panel title={copy("01 / 国内运费费率版本管理","01 / Domestic Freight Tier Versions")} subtitle={copy("所有已签发的出库运费报价永久锁定签发时的费率版本；发布新版本仅对后续新称重报价生效。","Issued dispatch quotes permanently lock their effective rate version; publishing a new version affects only future quotes.")}>
      {latestRate&&(
        <div className="metric-strip" style={{marginBottom:14}} aria-label={copy("当前生效运费版本摘要","Active freight rate version summary")}>
          <div className="metric"><span>{copy("当前生效版本","Active Version")}</span><strong>v{latestRate.version}</strong><small>{copy("生效于 ","Effective ")}{stamp(latestRate.effective_at??latestRate.published_at,isZh)}</small></div>
          <div className="metric"><span>{copy(`首重标准 (${latestRate.rules?.first_weight_g??1000} g)`,`First Weight (${latestRate.rules?.first_weight_g??1000} g)`)}</span><strong><Money cents={latestRate.rules?.first_cents??0} align="left"/></strong><small>{copy("单个包裹基础首重费","Base first-weight charge per parcel")}</small></div>
          <div className="metric"><span>{copy(`续重阶梯 (每 ${latestRate.rules?.extra_step_g??500} g)`,`Extra Tier (per ${latestRate.rules?.extra_step_g??500} g)`)}</span><strong><Money cents={latestRate.rules?.extra_cents??0} align="left"/></strong><small>{copy("超出首重后向上取整计费","Rounded up in steps past first weight")}</small></div>
          <div className="metric"><span>{copy("每批次打包操作费","Batch Handling Fee")}</span><strong><Money cents={latestRate.rules?.handling_cents??0} align="left"/></strong><small>{copy("按出库批次固定收取一次","Flat fee per outbound batch")}</small></div>
        </div>
      )}
      <Table headers={[
        copy("费率版本","Version"),
        copy("状态","Status"),
        copy("首重上限 (g)","First Limit (g)"),
        copy("首重费 (USD)","First Fee (USD)"),
        copy("续重步长 (g)","Extra Step (g)"),
        copy("续重单价 (USD)","Extra Fee (USD)"),
        copy("每批操作费 (USD)","Handling (USD)"),
        copy("发布生效时间","Effective At"),
      ]} rows={rates.map((r:Row,idx:number)=>[
        <strong key="v" className="code">v{r.version}</strong>,
        idx===0?<Tag key="st" tone="green">{copy("当前生效版本","Current Active")}</Tag>:<Tag key="st" tone="gray">{copy("历史锁定版本","Archived Locked")}</Tag>,
        <span key="fw" className="nowrap">{r.rules?.first_weight_g??1000} g</span>,
        <Money key="fc" cents={r.rules?.first_cents??0}/>,
        <span key="es" className="nowrap">{r.rules?.extra_step_g??500} g</span>,
        <Money key="ec" cents={r.rules?.extra_cents??0}/>,
        <Money key="hc" cents={r.rules?.handling_cents??0}/>,
        stamp(r.effective_at??r.published_at,isZh),
      ])} empty={copy("暂无运价版本。","No shipping rate versions yet.")}/>
      <hr className="divider"/>
      <h3 style={{marginTop:0}}>{copy("发布新国内运费阶梯版本","Publish New Domestic Freight Version")}</h3>
      <Form label={copy("正式发布新运价版本","Publish Freight Rate Version")} run={async f=>{
        await request("/staff/admin/shipping-rates","POST",{
          first_weight_g:Number(text(f,"first_weight_g")),
          first_cents:Math.round(Number(text(f,"first_usd"))*100),
          extra_step_g:Number(text(f,"step_g")),
          extra_cents:Math.round(Number(text(f,"step_usd"))*100),
          handling_cents:Math.round(Number(text(f,"handling_usd"))*100),
        });
        onSave();
      }}>
        <div className="inline-form">
          <Field name="first_weight_g" label={copy("首重克重 (g)","First Weight (g)")} type="number" min={1} value={1000}/>
          <Field name="first_usd" label={copy("首重费用 (USD)","First Fee (USD)")} type="number" min={0} step=".01" value={8}/>
          <Field name="step_g" label={copy("续重步长 (g)","Extra Step (g)")} type="number" min={1} value={500}/>
          <Field name="step_usd" label={copy("续重单价 (USD)","Extra Fee (USD)")} type="number" min={0} step=".01" value={2}/>
          <Field name="handling_usd" label={copy("每批操作费 (USD)","Handling Fee (USD)")} type="number" min={0} step=".01" value={1}/>
        </div>
      </Form>
    </Panel>

    <Panel title={copy("02 / 独立多包裹运费试算器","02 / Standalone Multi-Parcel Freight Calculator")} subtitle={copy("仅用于运营或客服试算单票/多包裹合批出库运费，不会修改或发布任何线上费率版本。","Calculate estimates for single or multi-parcel dispatch batches without modifying live rate versions.")}>
      <Form inline label={copy("执行运费试算","Calculate Freight Estimate")} run={async f=>{
        const weights=text(f,"weights").split(",").map(s=>Number(s.trim())).filter(n=>n>0);
        if(!weights.length) throw new Error(copy("请输入至少一个大于 0 的包裹克重。","Enter at least one positive parcel weight in grams."));
        const res=await request("/staff/admin/shipping-rates/calculate","POST",{
          ...(text(f,"rate_version_id")?{rate_version_id:text(f,"rate_version_id")}:{}),
          parcels:weights.map(weight_g=>({weight_g})),
        });
        setPreview(res);
      }}>
        <Select name="rate_version_id" label={copy("选用试算费率版本（默认最新生效版本）","Rate Version (defaults to active)")} required={false}
          choices={rates.map(r=>({id:r.id,label:copy(`v${r.version}（首重 $${((r.rules?.first_cents??0)/100).toFixed(2)} / ${r.rules?.first_weight_g??1000}g）`,`v${r.version} (First $${((r.rules?.first_cents??0)/100).toFixed(2)} / ${r.rules?.first_weight_g??1000}g)`)}))}/>
        <Field name="weights" label={copy("包裹重量列表（单位：克，多包裹用逗号分隔，如 800, 1350）","Parcel Weights (grams, comma-separated, e.g. 800, 1350)")} value="1200"/>
      </Form>
      {preview&&<div className="card-soft" style={{marginTop:14}} role="status">
        <div className="row between" style={{marginBottom:8}}>
          <strong>{copy(`试算结果明细 · 适用费率版本 v${preview.version}`,`Estimate Breakdown · Rate v${preview.version}`)}</strong>
          <span className="actions"><strong>{copy("应收运费总计：","Total Freight:")}</strong><Money cents={preview.total_cents}/></span>
        </div>
        <Table
          headers={[copy("计费项","Item"),copy("实测克重","Measured Weight"),copy("费用金额 (USD)","Amount (USD)")]}
          rows={[
            ...(preview.parcels??[]).map((p:Row,idx:number)=>[
              copy(`出库包裹 #${idx+1}`,`Outbound Parcel #${idx+1}`),`${p.weight_g} g`,<Money key={`p-${idx}`} cents={p.amount_cents}/>,
            ]),
            [copy("批次打包与面单操作费","Batch Packing & Label Handling"),copy("按批次固定计收","Flat per batch"),<Money key="h" cents={preview.handling_cents??0}/>],
          ]}
        />
      </div>}
    </Panel>
  </>;
}

const ZONE_LABELS:Record<string,[string,string]>={
  receiving:["收货区","Receiving"],
  queue:["待检区","QC Queue"],
  inspecting:["检查区","Inspecting"],
  post_inspection:["检后区","Post-Inspection"],
  storage:["在库保管区","General Storage"],
  quarantine:["隔离区","Quarantine"],
  unmatched:["未认领区","Unmatched Hold"],
  reference:["确认样专柜 (REF_SAFE)","Golden Vault (REF_SAFE)"],
};
const SCAN_ACTION_LABELS:Record<string,[string,string]>={
  open_package:["打开包裹工作台","Open Package Workbench"],
  unpack_items:["拆包建档","Unpack Items"],
  print_label:["打印标签","Print Label"],
  open_item:["打开样品详情","Open Item Details"],
  move_storage:["移转库位","Move Storage Bin"],
  assign_order_position:["绑定委托位置","Assign Order Position"],
  open_inspection_task:["打开质检任务","Open Inspection Task"],
  open_order:["打开订单详情","Open Order Details"],
  open_customer:["打开客户档案","Open Customer Profile"],
  open_storage:["前往库位移转","Go to Storage Move"],
  start_stocktake:["发起库区盘点","Start Zone Stocktake"],
  view_location:["仅查看库位明细","View Bin Details Only"],
  open_dispatch_batch:["打开出库批次","Open Dispatch Batch"],
  open_logistics:["查看物流监控","View Logistics Monitor"],
  select_carrier:["选择承运商重查","Select Carrier"],
  check_in:["前往收货实收","Go to Receiving Intake"],
};
export function WarehouseScan({actor}:{actor?:Row}={}) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const zoneLabel = (zone?: string) => (zone && ZONE_LABELS[zone] ? (isZh ? ZONE_LABELS[zone][0] : ZONE_LABELS[zone][1]) : zone ?? "—");
  const scanActionLabel = (act: string) => (SCAN_ACTION_LABELS[act] ? (isZh ? SCAN_ACTION_LABELS[act][0] : SCAN_ACTION_LABELS[act][1]) : act);
  const [match,setMatch]=useState<{title:string;detail:string;link?:string|null;action?:string;allowed?:string[];raw?:Row}>();
  const scanSearchParams = useSearchParams();
  const initialQueryCode = (scanSearchParams?.get("code") ?? scanSearchParams?.get("q") ?? "").trim();
  const [scanText,setScanText]=useState(initialQueryCode);
  const [scanCarrier,setScanCarrier]=useState("");
  const [scanErr,setScanErr]=useState("");
  const [cameraNotice,setCameraNotice]=useState<string>();
  const scanInputRef=useRef<HTMLInputElement>(null);
  const carriers=useLoad("/carriers");
  const roles:string[]=actor?.roles??[];
  const canIntakeWrite=roles.some(r=>["receiver","warehouse_admin"].includes(r));
  const canIntakeRead=roles.some(r=>["receiver","warehouse_admin","super_admin"].includes(r));
  const canMove=roles.some(r=>["receiver","warehouse_admin"].includes(r));
  function applyScanResult(result:Row) {
    const actionLabel=result.kind==="package"?copy("打开包裹详情","Open Package")
      :result.kind==="item"?(result.link?.startsWith("/wh/task/")?copy("打开质检任务","Open QC Task"):copy("打开实物详情","Open Item"))
      :result.kind==="location"?copy("前往库位移转","Go to Storage Move")
      :result.kind==="order"?(result.link?.startsWith("/wh/task/")?copy("打开质检任务","Open QC Task"):result.link?.startsWith("/admin/orders/")?copy("打开管理订单","Open Admin Order"):copy("打开收货工作台","Open Receiving"))
      :result.kind==="customer"?(result.link?.startsWith("/admin/customers/")?copy("查看客户档案","View Customer"):copy("查看关联包裹","View Parcels"))
      :result.kind==="reference_seal"?copy("查看确认样详情","View Reference Seal")
      :result.kind==="outbound_waybill"?(result.link?.startsWith("/wh/dispatch/")?copy("打开发运批次","Open Dispatch Batch"):copy("查看物流监控","View Logistics"))
      :result.package_id?copy("打开包裹详情","Open Package"):copy("前往收货核对","Go to Receiving");
    setMatch({
      title:result.code,
      detail:result.summary,
      link:result.link,
      action:actionLabel,
      allowed:result.allowed_actions,
      raw:result,
    });
  }
  async function lookupScan(code:string,carrier?:string) {
    setScanErr("");
    try {
      const query=carrier?"?"+new URLSearchParams({carrier_code:carrier}):"";
      const result=await request("/staff/scan/"+encodeURIComponent(code.trim())+query);
      applyScanResult(result);
    } catch(e) {
      setScanErr(e instanceof Error?e.message:copy("未找到匹配对象，请核对条码并确认类型或承运商。","No matching entity found. Verify the barcode and carrier."));
    }
  }
  useEffect(() => {
    if (!initialQueryCode) return;
    setScanText(initialQueryCode);
    void lookupScan(initialQueryCode);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialQueryCode]);
  return <>
    <div className="page-head row">
      <div><h1>{copy("扫码查询与对象工作台","Barcode Scan & Object Lookup")}</h1>
        <p className="muted">{copy("支持扫码枪连续回车扫描（卖家运单、出库运单、订单 QW、客户码 QCW/@QCW...@、包裹 P、实物 S/DSP、铅封 GS-、库位码），扫后直达对应作业上下文。","Supports continuous barcode scanner input (seller waybills, outbound tracking, QW orders, QCW codes, P parcels, S/DSP items, GS- seals, bin codes) to jump straight to operations.")}</p></div>
      <div className="head-actions">
        {canIntakeWrite&&<Link className="button primary sm" href="/wh/intake">{copy("收货入库台","Receiving Intake")}</Link>}
      </div>
    </div>
    <Panel title={copy("连续扫码 / 条码图像识别","Continuous Scan / Barcode Image Decode")}>
      <div className="actions" style={{marginBottom:10}}>
        <button type="button" className="button sm" onClick={async()=>{
          setCameraNotice(undefined);
          if(typeof navigator==="undefined" || !navigator.mediaDevices?.getUserMedia) {
            setCameraNotice(copy("当前设备或浏览器未开放相机扫码权限，请使用扫码枪、上传条码图片或下方手动输入。","Camera scanning unavailable in this browser; use a hardware scanner, upload an image, or enter the code below."));
            return;
          }
          try {
            const stream=await navigator.mediaDevices.getUserMedia({video:{facingMode:"environment"}});
            stream.getTracks().forEach(t=>t.stop());
            setCameraNotice(copy("相机权限已就绪，推荐使用蓝牙/USB 扫码枪直扫或上传条码照片自动识别。","Camera access ready; hardware scanner or barcode photo upload is recommended."));
          } catch {
            setCameraNotice(copy("未能获取相机权限，已切换为扫码枪/图片解码/手动输入模式。","Camera permission denied; switched to scanner/image upload/manual input."));
          }
        }}>{copy("测试相机扫码","Test Camera Access")}</button>
      </div>
      {cameraNotice&&<p className="muted small" role="status">{cameraNotice}</p>}
      <form className="form inline-form" onSubmit={async e=>{
        e.preventDefault();
        const code=scanText.trim();
        if(!code) return;
        await lookupScan(code,scanCarrier||undefined);
        setScanText("");
        scanInputRef.current?.focus();
      }}>
        <label>{copy("扫描或输入编码（自动清空以便连扫）","Scan or Enter Code (auto-clears)")}
          <input ref={scanInputRef} autoFocus name="scan_code" value={scanText} onChange={e=>setScanText(e.target.value)} placeholder={copy("QW261121835 / QCW56084 / P86425 / S39204 / DSP / GS- / 库位 / 运单","QW... / QCW... / P... / S... / DSP... / GS- / Bin / Tracking")} required/>
        </label>
        <label>{copy("承运商（运单歧义时选填）","Carrier (if waybill ambiguous)")}
          <select value={scanCarrier} onChange={e=>setScanCarrier(e.target.value)}>
            <option value="">{copy("自动识别","Auto-detect")}</option>
            {(carriers.data?.carriers??[]).map((c:Row)=><option key={c.code} value={c.code}>{isZh?(c.labels["zh-CN"]??c.labels.en):(c.labels.en??c.labels["zh-CN"])}</option>)}
          </select>
        </label>
        <button type="submit" className="button primary">{copy("扫码定位","Lookup")}</button>
      </form>
      <Form inline label={copy("上传条码照片自动解码","Decode Barcode Photo")} run={async f=>{
        const file=f.get("barcode_image");
        if(!(file instanceof File)||!file.size) throw new Error(copy("请选择包含 QR 或 Code-128 条码的图片。","Select an image containing a QR or Code-128 barcode."));
        const buf=await file.arrayBuffer();
        const bytes=new Uint8Array(buf);
        let binary="";
        for(let i=0;i<bytes.length;i++) binary+=String.fromCharCode(bytes[i]!);
        const res=await request("/staff/scan/decode-image","POST",{image_base64:btoa(binary)});
        if(res.scan_result) applyScanResult(res.scan_result);
        else if(res.decoded_code) await lookupScan(res.decoded_code);
        else throw new Error(copy("未能从该图像中识别出有效条码，请确认条码清晰度后手动补录编号。","Could not decode a valid barcode from that image; please verify clarity or enter the code manually."));
      }}>
        <label>{copy("条码照片 (QR / Code-128)","Barcode Image (QR / Code-128)")}<FileInput name="barcode_image" accept="image/*"/></label>
      </Form>
      {scanErr&&<div className="notice" role="alert" style={{borderLeft:"4px solid #dc2626"}}>
        <p style={{margin:"0 0 6px"}}>{scanErr}</p>
        {canIntakeWrite&&<Link className="button sm" href={"/wh/intake?"+new URLSearchParams(scanText?{tracking:scanText.trim()}:{})}>{copy("前往收货入库手动补录 / 登记隔离 →","Open Receiving Intake to Log / Quarantine →")}</Link>}
      </div>}
      {match&&match.raw&&(()=>{
        const r=match.raw;
        return <div className="panel" role="status" style={{marginTop:12,background:"#f8fafd"}}>
          <div className="row" style={{marginBottom:8}}>
            <div>
              <Tag tone="blue">{r.kind}</Tag> <strong className="code" style={{fontSize:"1.1rem"}}>{match.title}</strong>
              <p style={{margin:"4px 0 0"}}>{match.detail}</p>
            </div>
            <div className="actions">
              {match.link&&match.action&&<Link className="button primary" href={match.link}>{match.action} →</Link>}
            </div>
          </div>
          {r.custody_state&&["disposed","outbound"].includes(r.custody_state)&&<p className="notice small"><Tag tone="gray">{label(r.custody_state,locale)}</Tag> {copy("该实物已出库或已处置完成，不得再次上架或补打内部标签。","This item is outbound or disposed and cannot be put away or relabeled.")}</p>}
          <div className="inline-workbench-grid">
            {r.receiving_code&&<div className="task-ctx-cell"><small>{copy("客户专属码","Customer Code")}</small><strong className="code">{r.receiving_code}</strong></div>}
            {r.order_number&&<div className="task-ctx-cell"><small>{copy("关联订单","Order")}</small><strong className="code">{r.order_number}</strong></div>}
            {r.package_code&&<div className="task-ctx-cell"><small>{copy("来源包裹","Parcel")}</small><strong className="code">{r.package_code}</strong></div>}
            {r.location&&<div className="task-ctx-cell"><small>{copy("当前库位","Bin Location")}</small><strong className="code">{r.location}</strong></div>}
            {r.tracking_norm&&<div className="task-ctx-cell"><small>{copy("关联运单","Waybill")}</small><strong className="code">{r.tracking_norm}</strong></div>}
            {r.product_name&&<div className="task-ctx-cell"><small>{copy("商品 / 款号","Product / SKU")}</small><strong>{r.product_name} {r.sku_code?`(${r.sku_code})`:""}</strong></div>}
            {r.kind==="order"&&<div className="task-ctx-cell"><small>{copy("订单状态 / 数量口径","Order State / Quantities")}</small><strong>{label(r.state,locale)} · {copy(`预计 ${r.expected_qty??0} / 实收 ${r.logged_qty??0} / 核身 ${r.identified_qty??0}`,`Exp ${r.expected_qty??0} / Rec ${r.logged_qty??0} / ID ${r.identified_qty??0}`)}</strong></div>}
            {r.kind==="waybill"&&<div className="task-ctx-cell"><small>{copy("承运商 / 物流状态","Carrier / Transit")}</small><strong>{r.carrier_code??copy("待识别","Pending")} · {r.transport_state?label(r.transport_state,locale):copy("未查询","Unchecked")}</strong></div>}
            {r.kind==="location"&&<div className="task-ctx-cell"><small>{copy("库位容量占用","Bin Occupancy")}</small><strong>{zoneLabel(r.zone)} · {r.occupied}/{r.capacity??"∞"} {copy("件","pcs")}</strong></div>}
            {r.kind==="reference_seal"&&<div className="task-ctx-cell"><small>{copy("铅封状态","Seal State")}</small><strong>{label(r.state,locale)} · {copy("实物","Item")} {r.item_code}</strong></div>}
          </div>
          {r.kind==="package"&&Array.isArray(r.items_preview)&&r.items_preview.length>0&&<Table
            headers={[copy("包内实物预览（前 10 件）","Parcel Items Preview (Top 10)"),copy("身份状态","Identity"),copy("库位","Bin"),copy("操作","Action")]}
            rows={r.items_preview.map((it:Row)=>[
              <span key="c" className="code">{it.code}</span>,
              <Tag key="id" tone={it.identity_state==="identified"?"green":"yellow"}>{label(it.identity_state,locale)}</Tag>,
              <span key="lc" className="code">{it.location??"—"}</span>,
              canIntakeRead?<Link key="go" className="button sm" href={"/wh/samples/"+encodeURIComponent(it.code)}>{copy("详情","Open")}</Link>:"—",
            ])}
          />}
          {r.kind==="location"&&<Table
            headers={[copy("库位内实物编码","Item Code"),copy("库存与身份","Custody & Identity"),copy("关联订单","Order"),copy("包裹","Parcel"),copy("操作","Actions")]}
            rows={(r.items??[]).map((it:Row)=>[
              <span key="c" className="code">{it.code}</span>,
              <span key="s">{label(it.custody_state,locale)} · {label(it.identity_state,locale)}</span>,
              <span key="o" className="code">{it.order_number??"—"}</span>,
              <span key="p" className="code">{it.package_code??"—"}</span>,
              <div key="op" className="actions">
                {canIntakeRead&&<Link className="button sm" href={"/wh/samples/"+encodeURIComponent(it.code)}>{copy("查看实物","View Item")}</Link>}
                {canMove&&<Link className="button sm" href={"/wh/storage?"+new URLSearchParams({item:it.code})}>{copy("移位","Move")}</Link>}
              </div>,
            ])}
            empty={copy("当前库位内无在库登记实物。","No items stored in this bin.")}
          />}
          {(r.allowed_actions?.length??0)>0&&<p className="small muted" style={{margin:"8px 0 0"}}>{copy("当前岗位可执行动作：","Permitted actions: ")}{r.allowed_actions.map(scanActionLabel).join(" · ")}</p>}
        </div>;
      })()}
    </Panel>
  </>;
}

function LabelPrintPanel({targetType,targetId,code}:{targetType:"package"|"item"|"location";targetId:string;code:string}) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const [printed,setPrinted]=useState<{print_id:string;pdf_url:string;preview_png_url?:string;reprint:boolean;print_count:number;label_size?:string}>();
  const [verified,setVerified]=useState(false);
  return <Panel title={copy("内部标签打印与扫码回读","Internal Label Print & Readback Check")}>
    <p className="muted">{copy("内部标签采用标准 ISO/IEC 18004 QR Code + ISO/IEC 15417 Code-128B 双码生成，仅含 ","Internal labels encode ISO/IEC 18004 QR + Code-128B containing only ")}<span className="code">{code}</span>{copy("，不含客户姓名、邮箱或外部地址。",", with no customer name, email, or external address.")}</p>
    <Form inline label={copy("打印 / 重打标签","Print / Reprint Label")} run={async f=>{
      const reason=text(f,"reprint_reason");
      const labelSize=text(f,"label_size")||"standard_80x50";
      const res=await request("/staff/labels/print","POST",{
        ...(targetType==="package"?{package_id:targetId}:targetType==="location"?{location_ids:[targetId]}:{item_ids:[targetId]}),
        label_size:labelSize,
        ...(reason?{reprint_reason:reason}:{}),
      });
      const first=res.labels?.[0];
      setPrinted({
        print_id:res.print_id,
        pdf_url:res.pdf_url,
        preview_png_url:res.preview_png_url,
        reprint:Boolean(first?.reprint),
        print_count:first?.print_count??1,
        label_size:res.label_size,
      });
      setVerified(false);
    }}>
      <Select name="label_size" label={copy("标签尺寸","Label Size")} value="standard_80x50" choices={[
        {id:"standard_80x50",label:copy("80×50mm 标准热敏标签","80×50mm Standard Thermal Label")},
        {id:"compact_50x30",label:copy("50×30mm 样品吊牌小签","50×30mm Compact Sample Tag")},
        {id:"shelf_100x60",label:copy("100×60mm 货架/外箱大签","100×60mm Shelf / Carton Label")},
      ]}/>
      <Field name="reprint_reason" label={copy("重打原因（首次打印可留空）","Reprint Reason (blank on first print)")} required={false}/>
    </Form>
    {printed&&<div className="notice" role="status">
      <p>{copy(`已生成标签（第 ${printed.print_count} 次打印 · 规格 ${printed.label_size??"standard_80x50"}）`,`Generated label (print #${printed.print_count} · ${printed.label_size??"standard_80x50"})`)} · <a href={"/api/v1/staff/labels/"+printed.print_id+"/file"} target="_blank" rel="noreferrer">{copy("打开标签 PDF","Open PDF")}</a> · <a href={"/api/v1/staff/labels/"+printed.print_id+"/preview.png"} target="_blank" rel="noreferrer">{copy("打开条码 PNG","Open PNG")}</a></p>
      <img src={"/api/v1/staff/labels/"+printed.print_id+"/preview.png"} alt={copy(`条码预览 ${code}`,`Barcode preview ${code}`)} style={{maxWidth:320,border:"1px solid #cbd5e1",borderRadius:6,marginTop:6}}/>
    </div>}
    <Form inline label={copy("回读核验标签","Verify Label Scanback")} run={async f=>{
      await request("/staff/labels/verify","POST",{expected_code:code,scanned_code:text(f,"scanned_code")});
      setVerified(true);
    }}>
      <label>{copy("请扫码枪扫入贴好后的标签码以核验一致","Scan applied label to confirm readback")}<input name="scanned_code" placeholder={copy(`扫入 ${code}`,`Scan ${code}`)} required/></label>
    </Form>
    {verified&&<p className="notice" role="status">{copy("标签回读核验通过：","Label readback verified: ")}<span className="code">{code}</span></p>}
  </Panel>;
}

export function WarehousePackageView({code,actor}:{code:string;actor?:Row}) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const {data,error,reload}=useLoad("/staff/packages/by-code/"+code);
  const [itemSearch,setItemSearch]=useState("");
  const [itemPage,setItemPage]=useState(1);
  const parcel=data?.parcel;
  const canIntakeWrite=Boolean(!actor?.roles || actor.roles.some((r:string)=>["receiver","warehouse_admin"].includes(r)));
  const canBindOwner=Boolean(!actor?.roles || actor.roles.some((r:string)=>["receiver","warehouse_admin","support","super_admin"].includes(r)));
  const canPrintLabels=Boolean(!actor?.roles || actor.roles.some((r:string)=>["receiver","warehouse_admin","super_admin"].includes(r)));
  const pkgItems:Row[]=data?.items??[];
  const filteredPkgItems=pkgItems.filter((it:Row)=>{
    const q=itemSearch.trim().toLowerCase();
    if(!q) return true;
    return [it.code,it.location,it.order_number,it.declared_fields?.sku_code,it.declared_fields?.name].some(v=>String(v??"").toLowerCase().includes(q));
  });
  const pkgItemTotalPages=Math.max(1,Math.ceil(filteredPkgItems.length/15));
  const pkgItemCurPage=Math.min(itemPage,pkgItemTotalPages);
  const pkgItemSlice=filteredPkgItems.slice((pkgItemCurPage-1)*15,pkgItemCurPage*15);
  const skuGroups:Row[]=(data?.intake_context?.orders??[]).flatMap((ord:Row)=>
    (ord.expected_lines_summary?.lines_breakdown??[]).map((row:Row)=>({...row,order_public_no:ord.public_no}))
  );
  const inTransitCount=Number(data?.intake_context?.in_transit_advices_count??0);
  const unreceivedGap=data?.intake_context?.remaining_unreceived_qty??Math.max(0,(data?.intake_context?.total_declared_qty??0)-(data?.intake_context?.cumulative_received_qty??0));
  return <>
    <div className="page-head row"><div><p className="eyebrow">WAREHOUSE / PACKAGE RECORD</p><h1>{copy("包裹详情","Parcel Details")}</h1>
      <p className="code">{code}</p></div>
      <div className="head-actions">
        {parcel&&canIntakeWrite&&parcel.state!=="quarantined"&&<Link className="button primary" href={"/wh/intake?package="+parcel.id+"#intake-unpack"}>{copy("打开拆包登记","Open Unpack Desk")}</Link>}
        <Link className="button" href="/wh/packages">{copy("返回包裹列表","Back to Parcels")}</Link>
      </div></div>
    {!canIntakeWrite&&<div className="notice" style={{marginBottom:12}}><strong>{copy("只读监督模式：","Read-only view:")}</strong> {copy("收货拆包、包裹隔离与库位操作仅限收货员（receiver）及仓库主管（warehouse_admin）执行。","Receiving, unpacking, quarantine, and bin operations require receiver or warehouse_admin role.")}</div>}
    {error&&<><ErrorBlock error={error}/><button type="button" onClick={reload}>{copy("重试","Retry")}</button></>}
    {!data&&!error&&<p role="status">{copy("正在读取包裹…","Loading parcel…")}</p>}
    {data&&parcel&&<>
      {parcel.late_sample_review&&<Panel title={copy("对比检迟到包裹核验","Late Compare Sample Verification")} subtitle={copy(`工单 ${parcel.late_sample_review}。核对外箱证据、收件码和原委托后再放行拆包。`,`Case ${parcel.late_sample_review}. Verify carton evidence, receiving code, and order scope before releasing for unpack.`)}>
        {canIntakeWrite&&<Form label={copy("核验通过并转拆包","Approve & Release for Unpack")} idempotent run={async(fields,key)=>{
          await request(`/staff/packages/${parcel.id}/late-sample-review`,"POST",{revision:parcel.revision,reason:text(fields,"reason")},key);
          reload();
        }}><label>{copy("核验依据（必填）","Verification Reason (required)")}<textarea name="reason" required minLength={4} maxLength={1000}/></label></Form>}
      </Panel>}
      <div className="ops-columns">
        <Panel title={copy("仓库实收与外箱证据","Warehouse Intake & Outer Box Evidence")}>
          <dl className="location-facts">
            <div><dt>{copy("包裹状态","Parcel State")}</dt><dd><Tag>{label(parcel.state,locale)}</Tag></dd></div>
            <div><dt>{copy("外箱状况","Outer Condition")}</dt><dd><Tag tone={parcel.outer_condition&&parcel.outer_condition!=="intact"?"red":"green"}>{label(parcel.outer_condition??"intact",locale)}</Tag></dd></div>
            <div><dt>{copy("实际入仓时间","Received At")}</dt><dd>{stamp(parcel.received_at,isZh)}</dd></div>
            <div><dt>{copy("实收件数","Received Qty")}</dt><dd>{copy(`${parcel.received_quantity} 件`,`${parcel.received_quantity} pcs`)}</dd></div>
            <div><dt>{copy("外箱实重","Carton Weight")}</dt><dd>{parcel.weight_g==null?copy("未记录","Unrecorded"):`${parcel.weight_g} g`}</dd></div>
            <div><dt>{copy("存放库位","Bin Location")}</dt><dd className="code">{parcel.location_code??copy("未设定","Unassigned")}</dd></div>
            <div><dt>{copy("客户收件码","Receiving Code")}</dt><dd className="code">{parcel.receiving_code??copy("待核验","Pending")}</dd></div>
            <div><dt>{copy("关联委托","Linked Orders")}</dt><dd className="code">{parcel.order_numbers.join(isZh?"、":", ")||copy("尚未关联","Unlinked")}</dd></div>
            {parcel.outer_media_ids?.length>0&&<div><dt>{copy("入库外箱实拍照","Outer Carton Photos")}</dt><dd><MediaButton ids={parcel.outer_media_ids} label={copy(`查看外箱照 (${parcel.outer_media_ids.length})`,`View Outer Photos (${parcel.outer_media_ids.length})`)}/></dd></div>}
            {parcel.open_media_ids?.length>0&&<div><dt>{copy("开箱清点照","Unpack Photos")}</dt><dd><MediaButton ids={parcel.open_media_ids} label={copy(`查看开箱照 (${parcel.open_media_ids.length})`,`View Unpack Photos (${parcel.open_media_ids.length})`)}/></dd></div>}
            {parcel.condition_note&&<div><dt>{copy("外箱异常与隔离说明","Condition & Quarantine Note")}</dt><dd>{parcel.condition_note}</dd></div>}
          </dl>
        </Panel>
        <Panel title={copy("承运商运输","Carrier Tracking")}>
          <p>{copy("卖家运单","Seller Waybill")} <strong className="code">{parcel.tracking_norm??copy("尚无运单","No waybill")}</strong></p>
          {parcel.tracking_norm&&<p>{label(parcel.transport_state,locale)} · {label(parcel.sync_state,locale)}</p>}
          {parcel.tracking_events?.length?<ol className="timeline">{parcel.tracking_events.map((event:Row)=>
            <li key={event.id}>{stamp(event.occurred_at,isZh)} · {event.text}</li>)}</ol>:<Empty>{copy("暂无承运商轨迹。","No carrier events recorded.")}</Empty>}
        </Panel>
      </div>
      {data.intake_context&&data.intake_context.orders?.length>0&&<Panel title={copy("SKU 数量汇总与到货差额对照","SKU Quantity & Arrival Gap Summary")}>
        <p className="small muted">
          {copy(
            `订单申报总件数：${data.intake_context.total_declared_qty} 件 · 仓库累计实收：${data.intake_context.cumulative_received_qty} 件`,
            `Declared qty: ${data.intake_context.total_declared_qty} pcs · Cumulative received: ${data.intake_context.cumulative_received_qty} pcs`,
          )} · {inTransitCount>0
            ? copy(`仍差在途件数：${unreceivedGap} 件（在途未到仓运单 ${inTransitCount} 单）`,`Remaining in-transit gap: ${unreceivedGap} pcs (${inTransitCount} waybill(s) in transit)`)
            : copy(`全部预报运单已到仓 · 实收差额：${unreceivedGap} 件`,`All advised waybills arrived · Receipt gap: ${unreceivedGap} pcs`)}
        </p>
        <Table
          headers={[
            copy("订单号","Order"),
            copy("品名 / SKU","Product / SKU"),
            copy("颜色 / 尺码","Color / Size"),
            copy("供应商","Supplier"),
            copy("预计","Expected"),
            copy("已关联","Linked"),
            copy("待核身","Unidentified"),
            copy("确认短少","Shortage"),
          ]}
          rows={skuGroups.map((sg:Row)=>[
            <span key="o" className="code">{sg.order_public_no}</span>,
            <span key="s">{sg.product_name||"—"} {sg.sku_code?<span className="code">({sg.sku_code})</span>:null}</span>,
            [sg.color_declared,sg.size_label].filter(Boolean).join(" / ")||"—",
            sg.supplier_alias||"—",
            sg.expected_qty,sg.arrived_qty,sg.unidentified_pending_qty??0,sg.missing_qty??0,
          ])}
          empty={copy("暂无客户 SKU 汇总。","No customer SKU breakdown.")}
        />
        {(data.intake_context.declared_items?.length??0)>0&&<details style={{marginTop:8}}>
          <summary className="small" style={{cursor:"pointer"}}>{copy(`展开客户逐件申报位置槽位 (${data.intake_context.declared_items.length})`,`Expand Declared Position Slots (${data.intake_context.declared_items.length})`)}</summary>
          <Table
            headers={[
              copy("订单号 / 位置","Order / Slot"),
              copy("款号","Style"),
              copy("颜色 / 尺码","Color / Size"),
              copy("申报运单","Advised Waybill"),
              copy("当前绑定实物","Bound Item"),
            ]}
            rows={data.intake_context.declared_items.slice(0,50).map((di:Row)=>[
              <span key="p" className="code">{di.order_public_no} #{di.position}</span>,
              <span key="s" className="code">{di.sample_code??"—"}</span>,
              [di.color,di.size].filter(Boolean).join(" / ")||"—",
              <span key="t" className="code">{di.declared_tracking_no??"—"}</span>,
              di.bound_item_code?<Link key="b" className="code" href={"/wh/samples/"+encodeURIComponent(di.bound_item_code)}>{di.bound_item_code}</Link>:<Tag key="b" tone="yellow">{copy("待绑定","Unbound")}</Tag>,
            ])}
          />
        </details>}
      </Panel>}
      {canBindOwner&&parcel.state==="unmatched"&&<Panel title={copy("无预报包裹归属核验","Unmatched Parcel Ownership Binding")}>
        <p className="muted">{copy("若外箱面单写有客户专属收件码（如 QCW56084 或 @QCW56084@），上传面单标签照并核验绑定归属。","If the shipping label shows a customer receiving code (e.g. QCW56084), upload a label photo and bind ownership.")}</p>
        <Form label={copy("核验面单并绑定客户","Verify Label & Bind Customer")} run={async f=>{
          const proof=await upload(f.get("photo"),"label_photo");
          await request("/staff/packages/"+parcel.id+"/bind-owner","POST",{
            revision:parcel.revision,
            receiving_code:text(f,"receiving_code"),
            reason:text(f,"reason"),
            evidence_ids:[proof],
          });
          reload();
        }}>
          <Field name="receiving_code" label={copy("面单上的客户专属收件码","Receiving Code on Label")}/>
          <Field name="reason" label={copy("核验依据说明","Verification Reason")}/>
          <Photo label={copy("面单收件码核对照","Label Verification Photo")}/>
        </Form>
      </Panel>}
      {canIntakeWrite&&(parcel.state!=="quarantined"||parcel.late_sample_review)&&<Panel title={copy("禁限品与异常包裹隔离","Prohibited & Exception Parcel Quarantine")}>
        <details className="card">
          <summary>{copy("登记为禁限品或拒收异常并转入隔离区（Quarantine）","Flag Restricted/Exception & Move to Quarantine")}</summary>
          <Form label={copy("确认转入隔离区","Confirm Quarantine")} run={async f=>{
            await request("/staff/packages/"+parcel.id+"/quarantine","POST",{
              revision:parcel.revision,
              reason:text(f,"reason"),
            });
            reload();
          }}>
            <Field name="reason" label={copy("禁限品或异常原因","Restricted / Exception Reason")}/>
          </Form>
        </details>
      </Panel>}
      {canPrintLabels&&parcel.state!=="quarantined"&&<LabelPrintPanel targetType="package" targetId={parcel.id} code={parcel.code}/>}
      <Panel title={copy(`拆包实物明细 (${pkgItems.length} 件)`,`Unpacked Items (${pkgItems.length})`)}>
        <div className="admin-toolbar" style={{marginBottom:10}}>
          <label>{copy("筛选包内实物编号 / 库位 / SKU","Filter by Item Code / Bin / SKU")}
            <input type="search" value={itemSearch} onChange={e=>{setItemSearch(e.target.value);setItemPage(1);}} placeholder={copy("S-... / DSP-... / 库位","S-... / DSP-... / Bin")}/>
          </label>
          {pkgItemTotalPages>1&&<div className="actions">
            <button type="button" className="button sm" disabled={pkgItemCurPage<=1} onClick={()=>setItemPage(pkgItemCurPage-1)}>{copy("上一页","Previous")}</button>
            <span className="small muted">{copy(`第 ${pkgItemCurPage} / ${pkgItemTotalPages} 页`,`Page ${pkgItemCurPage} / ${pkgItemTotalPages}`)}</span>
            <button type="button" className="button sm" disabled={pkgItemCurPage>=pkgItemTotalPages} onClick={()=>setItemPage(pkgItemCurPage+1)}>{copy("下一页","Next")}</button>
          </div>}
        </div>
        <Table headers={[
          copy("实物码","Item Code"),
          copy("类型","Kind"),
          copy("身份/库存状态","Identity / Custody"),
          copy("质检阶段","QC Stage"),
          copy("当前位置","Bin"),
          copy("操作","Action"),
        ]} rows={pkgItemSlice.map((item:Row)=>[
          <span key="c" className="code">{item.code}</span>,
          item.parent_item_id?copy("套装组件","Suit Component"):copy("主件","Main Unit"),
          `${label(item.identity_state,locale)} · ${label(item.custody_state,locale)}`,
          <Tag key="qc" tone={item.inspection_stage==="in_inspection"?"yellow":item.inspection_stage==="inspected"?"green":"gray"}>{label(item.inspection_stage??"pending",locale)}</Tag>,
          item.location??"—",
          <Link key="go" href={"/wh/samples/"+encodeURIComponent(item.code)}>{copy("核对实物","Inspect Item")}</Link>,
        ])} empty={copy("尚未登记包内实物。","No unpacked items yet.")}/>
      </Panel>
      <Panel title={copy(`包裹与包内件操作历史 (${(data.history??[]).length})`,`Parcel & Item History (${(data.history??[]).length})`)}>
        <Table
          headers={[
            copy("时间","Timestamp"),
            copy("操作动作","Action"),
            copy("实物码","Item Code"),
            copy("原库位 → 目标库位","From → To Bin"),
            copy("操作人","Operator"),
          ]}
          rows={(data.history??[]).map((h:Row)=>[
            stamp(h.created_at,isZh),
            h.action,
            h.item_code?<span className="code">{h.item_code}</span>:copy("包裹级","Parcel-level"),
            [h.from_location,h.to_location].some(Boolean)?`${h.from_location??"—"} → ${h.to_location??"—"}`:"—",
            h.actor_name??"—",
          ])}
          empty={copy("暂无历史记录。","No history recorded.")}
        />
      </Panel>
    </>}
  </>;
}

function ItemIdentity({data,actor,onSave}:{data:Row;actor?:Row;onSave:()=>void}) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const {item}=data;
  const positions:Row[]=data.positions;
  const canIntakeWrite=Boolean(!actor?.roles || actor.roles.some((r:string)=>["receiver","warehouse_admin"].includes(r)));
  const [selectedPosId,setSelectedPosId]=useState<string>(positions[0]?.id??"");
  useEffect(()=>{
    if(!positions.some(p=>p.id===selectedPosId)) {
      setSelectedPosId(positions[0]?.id??"");
    }
  },[positions,selectedPosId]);
  const selectedPos=positions.find(p=>p.id===selectedPosId)??positions[0];
  const actualTrack=String(item.source_tracking_no??"").trim().toUpperCase();
  const posPerItemTrack=String(selectedPos?.per_item_tracking_no??"").trim().toUpperCase();
  const posAdvisedTracks:string[]=Array.isArray(selectedPos?.advised_tracking_nos)?selectedPos.advised_tracking_nos.map((x:string)=>String(x).trim().toUpperCase()).filter(Boolean):[];
  const hasTrackingMismatch=Boolean(
    actualTrack && (
      (posPerItemTrack && posPerItemTrack!==actualTrack) ||
      (!posPerItemTrack && posAdvisedTracks.length>0 && !posAdvisedTracks.includes(actualTrack))
    )
  );
  const expectedTrackDisplay=posPerItemTrack || posAdvisedTracks.join(", ") || "—";
  const storageEvents:Row[]=data.storage_events??[];
  const inspectionTasks:Row[]=data.inspection_tasks??[];
  const activeTickets:Row[]=data.active_tickets??[];
  const ticketStateMap:Record<string,[string,string]>={open:["待处理","Open"],in_progress:["跟进中","In progress"],waiting_customer:["待客户回复","Awaiting customer"],resolved:["已解决","Resolved"],closed:["已结案","Closed"]};
  return <>
    {!canIntakeWrite&&<div className="notice" style={{marginBottom:12}}><strong>{copy("只读监督模式：","Read-only view:")}</strong> {copy("实物核身确认、绑定委托、解绑与违禁隔离仅限收货员（receiver）或仓库主管（warehouse_admin）执行；当前账号仅查看关联状态与证据。","Item verification, order binding, unassigning, and quarantine require receiver or warehouse_admin permissions.")}</div>}
    <div className="task-ctx-grid" style={{marginBottom:12}}>
      <div className="task-ctx-cell"><small>{copy("实物编码 / 保管状态","Item Code / Custody")}</small><strong className="code">{item.code} · {label(item.custody_state,locale)}</strong></div>
      <div className="task-ctx-cell"><small>{copy("核身 / 质检状态","Identity / QC Stage")}</small><span><Tag tone={item.identity_state==="identified"?"green":item.identity_state==="quarantined"?"red":"yellow"}>{label(item.identity_state,locale)}</Tag> <Tag tone={item.inspection_stage==="inspected"?"green":"outline"}>{item.inspection_stage==="inspected"?copy("已质检","Inspected"):item.inspection_stage==="in_progress"?copy("质检中","Inspecting"):copy("待质检","Pending QC")}</Tag></span></div>
      <div className="task-ctx-cell"><small>{copy("来源包裹与运单","Source Parcel & Waybill")}</small><span><Link className="code" href={"/wh/packages/"+encodeURIComponent(item.package_code)}>{item.package_code}</Link>{item.source_tracking_no?<> · <span className="code">{item.source_tracking_no}</span></>:""}</span></div>
      <div className="task-ctx-cell"><small>{copy("客户 / 订单 / 服务","Customer / Order / Service")}</small><span><strong className="code">{item.customer_receiving_code??copy("无主待核验","Unclaimed")}</strong>{item.order_number?<> · <span className="code">{item.order_number}</span></>:copy(" · 未绑单"," · Unassigned")}{item.service_title?` (${isZh?(item.service_title["zh-CN"]??item.service_title.en):(item.service_title.en??item.service_title["zh-CN"])})`:""}</span></div>
      <div className="task-ctx-cell"><small>{copy("当前库位 / 免费保管至","Bin Location / Free Storage Until")}</small><strong className="code">{item.location??copy("未上架","Not put away")}{item.location_zone?` (${item.location_zone})`:""} · {stamp(item.storage_until,isZh)}</strong></div>
      <div className="task-ctx-cell"><small>{copy("冻结 / 处置去向","Hold / Disposition")}</small><span>{item.handling_hold?<Tag tone="red">{copy("冻结：","Hold: ")}{item.handling_hold}</Tag>:item.active_disposition?<Tag tone="yellow">{item.active_disposition.action} · {item.active_disposition.state}</Tag>:copy("正常在库","Normal Custody")}</span></div>
    </div>
    {item.components?.length>0&&<p className="small">{copy("包含套装组件：","Suit components: ")}{item.components.map((c:Row)=>c.code).join(isZh?"、":", ")}</p>}
    {(item.is_reference_sample||item.reference_sample_state)&&<div className="notice" style={{marginBottom:10}}>
      <Tag tone="yellow">{copy("确认样记录","Golden Sample")} ({item.reference_sample_state})</Tag> {copy("铅封号","Seal Code")} <span className="code">{item.reference_seal_code??"—"}</span> · {copy("到期","Expires")} {stamp(item.reference_expires_at,isZh)} {item.reference_in_use?copy(" · 当前正被批次引用锁定中"," · Currently locked by batch"):""}
      {item.reference_zone_warning&&<p className="bad" style={{margin:"4px 0 0"}}>{item.reference_zone_warning}</p>}
    </div>}
    {!item.ownership_verified&&<p className="notice">{copy("待核验客户归属。完成认领后才能关联委托。","Pending customer ownership verification before binding to an order.")}</p>}
    {item.declared_fields&&<div className="card">
      <strong>{copy(`客户委托申报与实物标签核对依据（位置 #${item.expected_position}）`,`Customer Declaration vs Physical Label Check (Slot #${item.expected_position})`)}</strong>
      <p className="small">
        {copy("品名：","Product: ")}{item.declared_summary?.product_name||"—"} · {copy("款号：","Style: ")}<span className="code">{item.declared_summary?.sample_code||item.declared_fields.sample_code||"—"}</span> · {copy("颜色：","Color: ")}{item.declared_summary?.color||item.declared_fields.color_declared||"—"} · {copy("尺码：","Size: ")}{item.declared_summary?.size||item.declared_fields.size_label||"—"} · {copy("供应商：","Supplier: ")}{item.declared_summary?.supplier_alias||item.declared_fields.supplier_alias||"—"}
      </p>
      {item.actual_label_info&&<p className="small muted">{copy(`实际吊牌核对：尺码 ${item.actual_label_info.size_label??"—"} · 颜色 ${item.actual_label_info.color_found??"—"}`,`Measured label tags: Size ${item.actual_label_info.size_label??"—"} · Color ${item.actual_label_info.color_found??"—"}`)}</p>}
      {(item.label_media_ids?.length??0)>0&&<MediaButton ids={item.label_media_ids} label={copy(`查看标签/实物证据照 (${item.label_media_ids.length})`,`View Label/Item Photos (${item.label_media_ids.length})`)}/>}
      {item.declared_fields.mismatch_note&&<p className="bad small">{copy("当前登记不符：","Logged mismatch: ")}{item.declared_fields.mismatch_note}</p>}
    </div>}
    {inspectionTasks.length>0&&<div className="card">
      <strong>{copy("关联质检任务","Linked QC Tasks")} ({inspectionTasks.length})</strong>
      <div className="actions" style={{marginTop:6,flexWrap:"wrap"}}>
        {inspectionTasks.map((t:Row)=><Link key={t.id} className="button sm" href={`/wh/task/${t.id}`}>{copy("任务","Task")} #{t.id.slice(0,8)} · {label(t.state,locale)} ({t.assignee_name??copy("待领取","Unclaimed")}) →</Link>)}
      </div>
    </div>}
    {activeTickets.length>0&&<div className="card">
      <strong>{copy("关联异常工单","Linked Exception Tickets")} ({activeTickets.length})</strong>
      <ul>{activeTickets.map((tk:Row)=>{const tp=ticketStateMap[tk.state];return <li key={tk.id}><span className="code">{tk.public_no}</span> · {tk.subject} (<Tag>{tp?(isZh?tp[0]:tp[1]):tk.state}</Tag>)</li>;})}</ul>
    </div>}
    {storageEvents.length>0&&<details className="card">
      <summary style={{cursor:"pointer"}}>{copy(`查看实物库位流转历史 (${storageEvents.length})`,`View Item Bin History (${storageEvents.length})`)}</summary>
      <Table
        headers={[copy("时间","Timestamp"),copy("动作","Action"),copy("原库位","From Bin"),copy("目标库位","To Bin"),copy("操作员","Operator")]}
        rows={storageEvents.map((ev:Row)=>[stamp(ev.created_at,isZh),ev.action,ev.from_location??"—",ev.to_location??"—",ev.operator_name??"—"])}
      />
    </details>}
    {canIntakeWrite&&item.can_identify&&<details className="card" open={item.identity_state==="mismatch"}>
      <summary>{copy("实物身份核对与收货不符登记","Item Identity Check & Mismatch Logging")}</summary>
      <Form label={copy("提交身份核对结论","Submit Identity Check")} run={async f=>{
        const matches=text(f,"matches_advice")==="true";
        const file=f.get("photo");
        const mediaIds:string[]=[];
        if(file instanceof File && file.size>0) {
          mediaIds.push(await upload(file,"label_photo"));
        }
        await request("/staff/items/"+item.id+"/identify","POST",{
          revision:item.revision,
          matches_advice:matches,
          actual_label_info:{
            size_label:text(f,"actual_size")||undefined,
            color_found:text(f,"actual_color")||undefined,
          },
          mismatch_note:matches?undefined:text(f,"mismatch_note"),
          media_ids:mediaIds.length?mediaIds:undefined,
        });
        onSave();
      }}>
        <Select name="matches_advice" label={copy("核对结论","Verification Verdict")} choices={[
          {id:"true",label:copy("实物标签与客户申报一致（确认 identified）","Physical tag matches declaration (mark identified)")},
          {id:"false",label:copy("实物与申报不符（暂停订单并通知客户确认）","Mismatch vs declaration (hold order & notify customer)")},
        ]}/>
        <Field name="actual_size" label={copy("实拍吊牌/洗标尺码（选填）","Observed Hangtag/Care Size (optional)")} required={false}/>
        <Field name="actual_color" label={copy("实收外观颜色（选填）","Observed Physical Color (optional)")} required={false}/>
        <Field name="mismatch_note" label={copy("不符说明（客户可见英文，不符时必填）","Mismatch Note (shown to customer, required on mismatch)")} required={false}/>
        <label>{copy("补充标签核对照（选填）","Optional Label Verification Photo")}<FileInput name="photo" accept="image/jpeg,image/png,image/webp"/></label>
      </Form>
    </details>}
    {canIntakeWrite&&(positions.length>0?<>
      <div className="card" style={{marginBottom:10}}>
        <strong>{copy("候选待绑定委托位置明细（请核对款号、颜色、尺码、供应商及运单来源）","Candidate Order Slots for Binding (check style, color, size, supplier & waybill)")}</strong>
        <Table
          headers={[
            copy("订单与位置","Order & Slot"),
            copy("服务","Service"),
            copy("款号 (Sample Code)","Style Code"),
            copy("颜色","Color"),
            copy("尺码","Size"),
            copy("供应商","Supplier"),
            copy("服装子类","Garment Type"),
            copy("申报运单","Advised Waybill"),
          ]}
          rows={positions.map(p=>[
            <span className="code">{p.public_no} #{p.position}</span>,
            isZh?(p.title["zh-CN"]??p.title.en):(p.title.en??p.title["zh-CN"]),
            <span className="code">{p.sample_code??"—"}</span>,
            p.color??"—",
            p.size??"—",
            p.supplier_alias??"—",
            p.garment_type??"—",
            <span className="code">{p.declared_tracking_no||p.source_tracking_no||"—"}</span>,
          ])}
        />
      </div>
      <Form key={item.id} label={copy("核对并绑定","Verify & Bind")} run={async f=>{
        const position=positions.find(p=>p.id===text(f,"position"));
        if(!position)throw new Error(copy("请选择同一客户的委托位置。","Select an order slot owned by this customer."));
        const proof=await upload(f.get("photo"),"label_photo");
        const forceMismatch=checked(f,"force_tracking_mismatch");
        const overrideReason=text(f,"override_reason");
        await request("/staff/items/"+item.id+"/assign","POST",{
          revision:item.revision,
          order_line_id:position.order_line_id,
          expected_item_id:position.id,
          evidence_ids:[proof],
          ...(forceMismatch?{force_tracking_mismatch:true}:{}),
          ...(overrideReason?{override_reason:overrideReason}:{}),
        });
        onSave();
      }}>
        <label>{copy("同一客户的待收委托位置（含款号/颜色/尺码/供应商/运单）","Customer's Pending Order Slot (style/color/size/supplier/waybill)")}
          <select name="position" value={selectedPos?.id??""} onChange={e=>setSelectedPosId(e.target.value)} required>
            {positions.map(p=><option key={p.id} value={p.id}>
              {`${p.public_no} · ${isZh?(p.title["zh-CN"]??p.title.en):(p.title.en??p.title["zh-CN"])} · #${p.position}${p.sample_code?` · ${p.sample_code}`:""}${p.color?` · ${p.color}`:""}${p.size?` · ${p.size}`:""}${p.supplier_alias?` · ${p.supplier_alias}`:""}${(p.declared_tracking_no||p.source_tracking_no)?` · ${p.declared_tracking_no||p.source_tracking_no}`:""}`}
            </option>)}
          </select>
        </label>
        {hasTrackingMismatch&&<div className="notice" style={{borderLeft:"4px solid #dc2626"}}>
          <p className="bad" style={{margin:"0 0 6px"}}>
            <strong>{copy("运单不一致拦截预警：","Waybill Mismatch Guard:")}</strong>{" "}
            {copy(`当前实物实际入库运单为 ${actualTrack}，所选委托申报运单为 ${expectedTrackDisplay}。禁止静默跨运单绑定！`,`Actual inbound waybill is ${actualTrack}, while selected slot advised ${expectedTrackDisplay}. Silent cross-waybill binding is blocked.`)}
          </p>
          <p className="small muted" style={{margin:"0 0 8px"}}>
            {copy("若经核对卖家发货凭证确认属于换单/拆包到货，请勾选下方受控异常处理确认框、填写不少于 4 字的核实依据并上传标签/面单核对照，系统将写入审计日志。","If verified split-parcel/re-shipped, check the override box below, provide a reason (>= 4 chars), and attach label proof (logged to audit).")}
          </p>
          <label className="check"><input type="checkbox" name="force_tracking_mismatch"/>{copy("确认已核实换单/分包依据，执行受控跨运单绑定（写入审计）","Confirm verified re-shipped/split parcel for audited cross-waybill binding")}</label>
          <Field name="override_reason" label={copy("跨运单核实依据说明（受控绑定时必填，≥4字）","Cross-Waybill Audit Reason (required for override, >=4 chars)")} required={false}/>
        </div>}
        <Photo label={copy("商品标签核对照","Item Label Verification Photo")}/>
      </Form>
    </>:item.ownership_verified&&!item.order_number&&<Empty>{copy("当前实物没有可绑定的委托位置（可保留为无委托实物或由客户直接发起退回/转运）。","No open order slots to bind (may remain unallocated or customer may request return/forwarding).")}</Empty>)}
    {canIntakeWrite&&item.can_unassign&&<details className="card">
      <summary>{copy("解除当前委托绑定（跨本人订单重新映射）","Unbind Current Order Assignment (Remap Within Account)")}</summary>
      <Form label={copy("确认解除委托位置关联","Confirm Unassign")} run={async f=>{
        await request("/staff/items/"+item.id+"/unassign","POST",{revision:item.revision,reason:text(f,"reason")});
        onSave();
      }}>
        <Field name="reason" label={copy("解除并重新映射原因","Reason for Unbinding")}/>
      </Form>
    </details>}
    {canIntakeWrite&&item.identity_state!=="quarantined"&&["received","stored"].includes(item.custody_state)&&<details className="card">
      <summary>{copy("将单件实物隔离为违禁/受损异常件 (Quarantine)","Quarantine Item (Prohibited / Damaged)")}</summary>
      <Form label={copy("确认转入隔离区","Confirm Quarantine")} run={async f=>{
        await request("/staff/items/"+item.id+"/quarantine","POST",{revision:item.revision,reason:text(f,"reason")});
        onSave();
      }}>
        <Field name="reason" label={copy("单件异常/禁限原因（≥4 字）","Exception / Restricted Reason (>=4 chars)")}/>
      </Form>
    </details>}
    {canIntakeWrite&&item.movable&&<Link className="button" href={"/wh/storage?"+new URLSearchParams({item:item.code})}>{copy("移转此实物","Move This Item")}</Link>}
  </>;
}

export function WarehouseItemView({code,actor}:{code:string;actor?:Row}) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const {data,error,reload}=useLoad("/staff/items/by-code?"+new URLSearchParams({code}));
  const canPrintLabels=Boolean(!actor?.roles || actor.roles.some((r:string)=>["receiver","warehouse_admin","super_admin"].includes(r)));
  const itemState=data?.item?.custody_state;
  return <>
    <div className="page-head row"><div><p className="eyebrow">WAREHOUSE / ITEM RECORD</p><h1>{copy("实物建档与识别","Item Record & Identification")}</h1>
      <p className="code">{code}</p></div><Link className="button" href="/wh/scan">{copy("返回扫码","Back to Scan")}</Link></div>
    {error&&<><ErrorBlock error={error}/><button type="button" onClick={reload}>{copy("重试","Retry")}</button></>}
    {!data&&!error&&<p role="status">{copy("正在读取实物…","Loading item…")}</p>}
    {data&&!error&&<>
      <Panel title={copy("库存与委托","Custody & Assignment")}><ItemIdentity data={data} actor={actor} onSave={reload}/></Panel>
      {canPrintLabels&&!["disposed","outbound"].includes(itemState)&&data.item.identity_state!=="quarantined"&&<LabelPrintPanel targetType="item" targetId={data.item.id} code={data.item.code}/>}
    </>}
  </>;
}
