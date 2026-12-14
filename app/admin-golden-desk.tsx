"use client";

import Link from "next/link";
import { useState } from "react";
import { useLocale } from "./locale-context";
import { Action, ErrorBlock, Form, ModalDrawer, Panel, RequestError, Select, Table, Tag, checked, request, text, useLoad, useWorkspaceStamp, type Row } from "./ui";
import type { Locale } from "./admin-staff-desk";

const base = "/staff/golden-samples";
const states = [
  ["candidate","待独立质审","Needs QA"],["qa_approved","待封存","Awaiting seal"],["sealed","已封存未签约","Sealed, no contract"],
  ["contract_pending_payment","保管待付款","Payment due"],["active","保管生效","In custody"],["frozen","已冻结","Frozen"],
  ["expired","已到期","Expired"],["retired","已退役","Retired"],["retrieved","已申请取回","Retrieval requested"],
];
const conditions = [["under_review","待核实","Under review"],["aging","老化","Aging"],["damaged","损坏","Damaged"],["contaminated","污染","Contamination"]];
const sizes = [["standard","标准件","Standard"],["large","大件","Large"]];
const labels = [...states,...conditions,...sizes,
  ["pending_payment","待付款","Payment due"],["cancelled","已取消","Cancelled"],["superseded","已替代","Superseded"],
  ["terminated_retired","退役终止","Ended on retirement"],["terminated_retrieved","取回终止","Ended on retrieval"],
  ["paid","已收款","Paid"],["open","未结清","Open"],["unpaid","未支付","Unpaid"],["void","已作废","Void"],
  ["processing","结算中","Processing"],["disputed","争议中","Disputed"],["issued","已出账","Issued"],
  ["draft","草稿","Draft"],["submitted","待发布","Submitted"],["published","已发布","Published"],
  ["intact","完好","Intact"],["queued","已排队","Queued"],["sent","已发出","Sent"],
  ["contract_selected","选择合同","Contract selected"],["contract_cancelled","取消合同","Contract cancelled"],
  ["contract_paid_activated","付款生效","Payment activated"],["contract_renewed","续存生效","Renewal activated"],
  ["expired_deactivated","到期停用","Expired"],["frozen_anomaly","异常冻结","Anomaly freeze"],
  ["unfrozen_verified","复核解冻","Verified release"],["replaced_superseded","换样退役","Replaced"],
  ["retired_custody","退役终止","Custody ended"],["retrieval_requested","申请取回","Retrieval requested"],
  ["callout_checked_out","调用出库","Checked out"],["seal_verified","验封","Seal verified"],
  ["resealed_to_vault","复封归位","Resealed"],["anomaly_frozen","异常冻结","Anomaly freeze"],
];
const options = (l:Locale, list:string[][])=>list.map(([id,zh,en])=>({id,label:l(zh,en)}));
const label = (l:Locale,code:string)=>options(l,labels).find(v=>v.id===code)?.label || code || "—";
const badge = (l:Locale,code:string)=><Tag key={code} tone={["paid","active","published"].includes(code)?"green":
  ["frozen","expired","disputed"].includes(code)?"red":["pending_payment","contract_pending_payment"].includes(code)?"yellow":"gray"}>{label(l,code)}</Tag>;
const money = (n:number,currency:string)=>new Intl.NumberFormat(currency==="CNY"?"zh-CN":"en-US",{style:"currency",currency,currencyDisplay:"code"}).format(n/100);
const stack = (title:string,detail:string)=><div key={title} className="cell-stack"><strong>{title}</strong><small>{detail}</small></div>;
const canCompare = (actor:Row)=>actor.roles.some((r:string)=>["super_admin","warehouse_admin","reviewer","inspector"].includes(r));
const taskHint = (l:Locale,b:Row) => {
  if (!b.resolved_warehouse_id) return l("仓库待核实","Verify warehouse");
  if (b.frozen_reason?.startsWith("report_correction:")) return l("等待报告更正结案","Await correction resolution");
  if (b.frozen_reason?.startsWith("billing_dispute:")) return l("核实争议结论","Review payment dispute");
  if (b.state==="frozen") return l("复核实物与冻结原因","Review condition");
  if (b.active_callout_task_id) return l("已调用，待复封","Await resealing");
  if (b.reserved) return l("比对订单占用","Reserved for matching");
  if (b.pending_contract) return b.active_contract ? l("续存待收款","Renewal due") : l("核对待收款","Confirm receipt");
  if (b.callable_for_matching) return l("可用于比对","Ready to match");
  if (b.callable_blocked_reason==="BENCHMARK_EXPIRED" || b.state==="expired") return l("续存或取回","Renew or retrieve");
  if (b.state==="sealed") return l("选择保管期","Select term");
  if (b.state==="retired") return l("保留历史，核实取回","Review retrieval");
  if (b.state==="retrieved") return l("核实后续出库","Verify outbound");
  return l("由仓库处理","Warehouse action");
};

type Desk = {l:Locale; actor:Row};
function Reload({error,refresh,l}:{error:string;refresh:()=>void;l:Locale}) {
  return error ? <><ErrorBlock error={error}/><button className="button" onClick={refresh}>{l("重新读取","Retry")}</button></> :
    <p role="status">{l("正在核对保管状态…","Loading custody details…")}</p>;
}

export function AdminGoldenDesk({actor}:{actor:Row}) {
  const {locale}=useLocale();
  const l:Locale = (zh,en)=>locale==="zh-CN"?zh:en;
  const stamp=useWorkspaceStamp();
  const [q,setQuery]=useState(""), [state,setState]=useState(""), [offset,setOffset]=useState(0);
  const [selected,select]=useState(""), [policy,showPolicy]=useState(false);
  const [sweepNotice,setSweepNotice]=useState("");
  const params=new URLSearchParams({q,offset:String(offset)});
  if(state==="unassigned") params.set("unassigned","1");
  else if (state) params.set("state",state);
  const list=useLoad(base+"/benchmarks?"+params.toString());
  const {data}=list;
  return <>
    <div className="page-head row"><div><h1>{l("确认样与保管合同","Golden samples and custody")}</h1>
      <p>{l("封存只保留实物。合同结清且在有效期内，确认样才可用于比对。","Sealing protects the item. Matching requires paid, unexpired custody.")}</p>
    </div><div className="actions">
      {canCompare(actor) && <Link className="button" href="/wh/compare">{l("仓库质审与封存","Warehouse QA and seals")}</Link>}
      {data?.capabilities.policy && <button className="button" onClick={()=>showPolicy(true)}>{l("保管费与到期提醒","Fees and reminders")}</button>}
      {(data?.capabilities.policy || actor.roles.includes("super_admin")) && <Action run={async()=>{
        const res=await request(base+"/custody/run-sweep","POST",{});
        setSweepNotice(l(
          `确认样到期巡检完成：到期 ${res.expired_count ?? 0} 件，催缴提醒入队 ${res.reminders_queued ?? 0} 条。`,
          `Custody expiry sweep completed: ${res.expired_count ?? 0} expired, ${res.reminders_queued ?? 0} reminder(s) queued.`,
        ));
        list.reload();
      }}>{l("运行到期保管巡检","Run custody expiry sweep")}</Action>}
    </div></div>
    {sweepNotice && <p className="notice ok" role="status">{sweepNotice}</p>}
    <Panel title={l("保管队列","Custody queue")} badge={<button className="button sm" onClick={list.reload}>{l("刷新","Refresh")}</button>}>
      <Form inline label={l("查找","Find")} run={async f=>{setQuery(text(f,"search"));setOffset(0);list.reload();}}>
        <label>{l("样品、封签、客户、订单或仓库","Item, seal, customer, order or site")}<input type="search" name="search" maxLength={120}/></label>
        <label>{l("业务状态","Status")}<select value={state} onChange={e=>{setState(e.target.value);setOffset(0);}}>
          <option value="">{l("全部状态","All states")}</option>
          {options(l,states).map(s=><option key={s.id} value={s.id}>{s.label}</option>)}
          {(data?.can_review_unassigned || state==="unassigned") && <option value="unassigned">{l("仓库待核实","Warehouse not established")}</option>}
        </select></label>
      </Form>
      {list.error || !data ? <Reload error={list.error} refresh={list.reload} l={l}/> : <>
        <Table headers={[l("基准 · 实物","Benchmark · item"),l("客户 · 订单","Customer · order"),l("仓库 · 封签","Warehouse · seal"),
          l("状态","State"),l("保管期至","Expires"),l("下一步","Next step"),l("操作","Action")]}
          rows={data.items.map((b:Row)=>[stack(b.benchmark_code,b.item_code+" · v"+b.version),stack(b.organization_name,b.order_public_no || "—"),
            stack(b.warehouse_code || l("待核实","Unresolved"),[b.vault_location_code,b.seal_code].filter(Boolean).join(" · ") || "—"),
            badge(l,b.state),stamp(b.expires_at),taskHint(l,b),
            <button type="button" className="button sm" key="open" onClick={()=>select(b.id)}>{l("查看保管档案","Review custody")}</button>])}
          empty={l("当前授权范围内无匹配记录。请核对状态或样品编码。","No matches in your scope. Check the state or item code.")}/>
        <div className="actions"><span className="muted">{l("匹配 ","Matches: ")+data.total}</span>
          {offset>0 && <button className="button" onClick={()=>setOffset(Math.max(0,offset-data.limit))}>{l("上一页","Previous")}</button>}
          {offset+data.limit<data.total && <button className="button" onClick={()=>setOffset(offset+data.limit)}>{l("下一页","Next")}</button>}</div>
      </>}
    </Panel>
    {selected && <Custody key={selected} {...{l,actor,select}} id={selected} invalidate={list.reload}/>}
    {policy && <Policies {...{l,actor}} close={()=>showPolicy(false)}/>}
  </>;
}

type Change = (op:string,body:Row,key?:string)=>Promise<void>;
function Custody({l,actor,id,select,invalidate}:Desk & {id:string;select:(id:string)=>void;invalidate:()=>void}) {
  const stamp=useWorkspaceStamp();
  const [operation,edit]=useState(""), [notice,notify]=useState(""), [reauth,auth]=useState(false);
  const [revision,refresh]=useState(0);
  const detail=useLoad(base+"/"+id+"?revision="+revision);
  const d=detail.data, b=d?.benchmark;
  const reload=()=>{refresh(x=>x+1);invalidate();edit("");};
  const save:Change=async (op,body,key)=>{
    try {
      const result=await request(base+"/"+id+"/"+op,"POST",body,key);
      const candidate=result.replacement_candidate;
      notify(candidate ? l("新样已转独立质审：","Replacement awaits independent QA: ")+candidate.benchmark_code :
        l("变更已登记，以下为服务器回读结果。","Saved. Current custody details are shown below."));
      reload();
    } catch(e) {
      if(e instanceof RequestError && (e.status===401 || e.code==="STAFF_REAUTH_REQUIRED")) auth(true);
      throw e;
    }
  };
  const action=(op:string,title:string)=><button className="button sm" type="button" key={op} onClick={()=>{notify("");edit(op);}}>{title}</button>;
  const pairs=b ? [
    [l("样品与品类","Item and category"), b.item_code+" · "+b.category_slug],
    [l("仓库与库位","Site and location"),[b.warehouse_code,b.vault_location_code].filter(Boolean).join(" · ") || l("待核实","Unresolved")],
    [l("保管期至","Expires"), stamp(b.expires_at)],
    [l("封签与状态","Seal and condition"), [b.seal_code,label(l,b.condition_status)].filter(Boolean).join(" · ")],
  ]:[];
  return <ModalDrawer wide open title={b?.benchmark_code || l("保管档案","Custody record")}
    subtitle={b ? b.organization_name+" · "+b.item_code+" · v"+b.version : ""} onClose={()=>select("")}>
    {notice && <p className="notice" role="status">{notice}</p>}
    {!d || detail.error ? <Reload error={detail.error} refresh={reload} l={l}/> : <>
      <div className="row"><div className="actions">{badge(l,b.state)}<strong>{taskHint(l,b)}</strong></div>
        <button className="button sm" onClick={reload}>{l("更新档案","Refresh record")}</button></div>
      <dl className="admin-kv-grid">{pairs.map(([title,value])=><div className="admin-kv-item" key={title}><dt>{title}</dt><dd>{value}</dd></div>)}</dl>
      {b.frozen_reason && <p className="notice warning">{l("冻结原因","Freeze reason")} · {b.frozen_by_name || l("系统","System")} · {b.frozen_reason}</p>}
      {d.correction_hold && <p className="notice warning">{l("须由报告更正流程处理，本页不允许解除或换样。","Resolve the report correction first. Release and replacement are unavailable.")}</p>}
      {d.payment_in_progress && <p className="notice warning">{l("收款处理中或存在争议，请先核实账单。","Resolve the payment or dispute before changing custody.")}</p>}
      {!b.resolved_warehouse_id && <p className="notice warning">{l("未能核实保管仓，请先根据实物与库位核实归属。","Establish custody from the physical item and its location first.")}</p>}
      {b.active_callout_task_id || b.reserved ? <p className="notice warning">{l("实物正在调用或被订单预留，先完成归位复封并解除占用，方可换样、退役或取回。","The item is checked out or reserved. Reseal and release before replacement, retirement or retrieval.")}</p> : null}
      {b.retired_reason && <p className="notice">{stamp(b.retired_at)} · {b.retired_reason}</p>}
      {reauth && <Link href="/staff/login?next=%2Fadmin%2Fgolden-samples">{l("重新验证员工身份","Reauthenticate")}</Link>}
      {operation ? <>
        <button className="button sm" onClick={()=>edit("")}>{l("返回档案","Back to record")}</button>
        <CustodyAction key={operation} l={l} record={d} op={operation} save={save}/>
      </> : <>
        <div className="actions">
          {b.resolved_warehouse_id && d.terms && action("contracts",d.terms.kind==="renewal" ? l("办理续存","Renew custody") :
            b.pending_contract ? l("重选保管期","Change term") : l("选择保管期","Select term"))}
          {d.capabilities.lifecycle && ["sealed","active","expired","contract_pending_payment"].includes(b.state) && !d.correction_hold &&
            action("freeze",l("登记异常并冻结","Freeze on anomaly"))}
          {d.capabilities.unfreeze && b.state==="frozen" && !d.correction_hold && !d.payment_in_progress &&
            (actor.id===b.frozen_by ? <span>{l("等待另一位主管复核解冻","Await independent release")}</span> : action("unfreeze",l("复核解冻","Verify and release")))}
          {b.resolved_warehouse_id && d.can_replace && <>{action("replace",l("更换实物","Replace item"))}{action("retire",l("退役","Retire"))}</>}
          {canCompare(actor) && <Link className="button sm" href="/wh/compare">{l("进入仓库专席","Warehouse desk")}</Link>}
          {b.order_public_no && (actor.roles.includes("support") || actor.roles.includes("super_admin")) &&
            <Link className="button sm" href={"/admin/orders/"+encodeURIComponent(b.order_public_no)}>{l("订单","Order")} · {b.order_public_no}</Link>}
          {d.lineage.map((r:Row)=><button className="button sm" key={r.id} onClick={()=>select(r.id)}>
            {r.id===b.supersedes_benchmark_id ? l("上一版","Prior") : l("替代版","Replacement")} · {r.benchmark_code}
          </button>)}
        </div>
        <p className="muted">{b.state==="retrieved" ?
          l("客户已申请取回，出库资格不等于已发货。请在后续包裹流程核实交接。","Retrieval requested. Outbound eligibility is not shipment; verify the parcel handoff.") :
          l("取回由客户在“确认样”发起；退役不代表已取回。封存和实物比对由仓库处理。","Customers request retrieval in Golden Samples. Retirement does not ship an item. Warehouse staff handle sealing and matching.")}</p>
        <History l={l} record={d}/>
      </>}
    </>}
  </ModalDrawer>;
}

function History({l,record:d}:{l:Locale;record:Row}) {
  const b=d.benchmark;
  const stamp=useWorkspaceStamp();
  return <>
    <Panel title={l("合同、收款与历史义务","Contracts and receivables")} subtitle={l("金额按签约时的版本锁定，不自动续费。","Each contract keeps its original rates. No automatic renewal.")}>
      <Table headers={[l("合同 · 版本","Contract · terms"),l("费用","Fees"),l("收款 · 账单","Obligation · statement"),l("保管状态","Custody"),l("起止时间","Start · end")]}
        rows={b.contracts.map((c:Row)=>[
          stack(c.contract_no,(c.contract_kind==="initial"?l("首存","Initial"):l("续存","Renewal"))+" · "+label(l,c.size_tier)+" · "+c.term_days+l(" 天"," days")+" · "+c.locked_policy_snapshot.semantic_version),
          stack(money(c.total_fee_cents,c.currency),l("建档 + 保管 − 抵扣：","Archive + custody − credit: ")+
            [c.archival_fee_cents,c.custody_fee_cents,c.first_30d_included_credit_cents].map(x=>money(x,c.currency)).join(" / ")),
          <div className="cell-stack" key="obligation"><span>{c.obligation_no || "—"} {label(l,c.obligation_state)}</span>
            <small>{c.statement_no || "—"} {label(l,c.statement_state)}</small><small>{stamp(c.paid_at)}</small></div>,
          <div key="state">{badge(l,c.state)}{c.termination_reason && <p>{c.termination_reason}</p>}</div>,
          stack(stamp(c.starts_at),stamp(c.expires_at)),
        ])} empty={l("尚未签订保管合同。","No custody contracts yet.")}/>
    </Panel>
    <Panel title={l("实物与封签交接","Physical custody and seals")} subtitle={l("提报 / 质审 / 封存：","Proposed / QA / sealed by: ")+
      [b.proposed_by_name,b.qa_approved_by_name,b.sealed_by_name].map(n=>n||"—").join(" / ")}>
      <Table headers={[l("操作","Action"),l("交接时间","When"),l("操作人","By"),l("原封签 → 新封签","Seal change"),l("备注","Notes")]}
        rows={d.callout_events.map((r:Row)=>[label(l,r.event_type),stamp(r.created_at),r.actor_name,(r.seal_code_before||"—")+" → "+(r.seal_code_after||"—"),r.note || "—"])}
        empty={l("尚无调用或复封记录。","No checkouts or reseals.")}/>
      <details><summary>{l("封存依据与原始测量","Archived measurements")}</summary>
        <p style={{overflowWrap:"anywhere"}}>SHA-256 · {b.archived_measurement_spec_hash}</p>
        {Object.entries(b.measurement_snapshot || {}).filter(([k,v])=>!k.endsWith("_id") && ["number","string"].includes(typeof v)).map(([k,v])=><p key={k}>{k} · {String(v)}</p>)}
      </details>
    </Panel>
    <Panel title={l("跨订单预留与释放","Matching reservations")}>
      <Table headers={[l("订单","Order"),l("预留","Reserved"),l("释放","Released")]}
        rows={d.reservations.map((r:Row)=>[r.public_no,stamp(r.reserved_at),r.released_at?stamp(r.released_at):l("占用中","In use")])}
        empty={l("尚无比对订单预留。","No reservations.")}/>
    </Panel>
    <Panel title={l("业务变更","Lifecycle")} subtitle={l("最近 50 条","Latest 50")}>
      <Table headers={[l("时间","Date"),l("事项","Event"),l("结果","Result"),l("操作人","By"),l("原因","Reason")]}
        rows={d.lifecycle_events.map((r:Row)=>[stamp(r.created_at),label(l,r.event_type),label(l,r.to_state),r.actor_name||l("系统","System"),r.reason || "—"])}
        empty={l("尚无状态变更。","No changes yet.")}/>
    </Panel>
    <Panel title={l("到期提醒","Expiry reminders")}>
      <Table headers={[l("合同","Contract"),l("提醒时点","Schedule"),l("状态","State"),l("更新时间","Changed")]}
        rows={d.reminders.map((r:Row)=>[r.contract_no,r.stage_code.startsWith("before_")?l("到期前 ","Before expiry: ")+r.stage_code.slice(7):l("逾期 ","Overdue: ")+r.stage_code.slice(8),
          badge(l,r.status),stamp(r.updated_at)])} empty={l("暂无提醒投递记录。","No reminder events.")}/>
    </Panel>
  </>;
}

function CustodyAction({l,record:d,op,save}:{l:Locale;record:Row;op:string;save:Change}) {
  const b=d.benchmark;
  const terms=d.terms;
  const [tier,setTier]=useState(b.size_tier || "standard"), [days,setDays]=useState(30);
  const [search,find]=useState("");
  const replacements=useLoad(op==="replace"?base+"/"+b.id+"?replacement="+encodeURIComponent(search):null);
  const quote=terms?.options.find((r:Row)=>r.size_tier===tier && r.term_days===days);
  const reason=<label>{l("业务依据","Reason")}<textarea required name="reason" minLength={3} maxLength={400}/></label>;
  const confirm=(label:string)=><label className="check"><input name="confirmed" type="checkbox" required/>{label}</label>;
  if (op==="contracts" && quote) return <Panel title={terms.kind==="renewal"?l("续存报价","Renewal quote"):l("首存报价","Initial quote")} subtitle={terms.policy_version}>
    <Form idempotent label={l("确认保管合同","Confirm custody contract")} submitDisabled={!quote.available}
      run={(f,key)=>save(op,{term_days:days,size_tier:tier,contract_kind:terms.kind,auto_renew:false,note:text(f,"reason"),
        expected_policy_version:terms.policy_version,expected_total_fee_cents:quote.total_fee_cents,expected_pending_contract_id:b.pending_contract?.id ?? null},key)}>
      <div className="grid">
        <label>{l("尺寸档","Size tier")}<select name="size_tier" value={tier} onChange={e=>setTier(e.target.value)}>
          {options(l,sizes).map(s=><option key={s.id} value={s.id}>{s.label}</option>)}
        </select></label>
        <label>{l("保管期（天）","Term (days)")}<select name="term_days" value={days} onChange={e=>setDays(Number(e.target.value))}>
          {terms.options.filter((r:Row)=>r.size_tier===tier).map((r:Row)=><option key={r.term_days} value={r.term_days}>{r.term_days} · {money(r.total_fee_cents,terms.currency)}</option>)}
        </select></label>
      </div>
      <p>{l("建档费","Archival")} {money(quote.archival_fee_cents,terms.currency)} + {l("保管费","Custody")} {money(quote.custody_fee_cents,terms.currency)}
        {" − "}{l("首 30 天抵扣","30-day credit")} {money(quote.first_30d_included_credit_cents,terms.currency)}</p>
      <strong>{l("应收合计","Total due")} · {money(quote.total_fee_cents,terms.currency)}</strong>
      {!quote.available && <p className="notice warning">{l("当前建档与抵扣条件不足以零额激活，请复核费率。","This quote cannot activate without payment. Review the policy.")}</p>}
      <p>{quote.total_fee_cents>0 ? l("本次创建客户应收账单，不会代客付款。结清后生效，不自动续存。","This creates a receivable, not a payment. Custody applies on settlement. No auto-renewal.") :
        l("已付建档费覆盖本期，确认后直接生效。","Prepaid archival covers this term. It starts on confirmation.")}</p>
      {b.pending_contract && <p className="notice warning">{l("将取消未付合同及对应应收：","This replaces the unpaid contract and its receivable: ")}{b.pending_contract.contract_no}</p>}
      {reason}{confirm(l("已向客户核对实物、期限和报价","I verified the item, term and quoted fee with the customer."))}
    </Form>
  </Panel>;
  if(op==="freeze") return <Panel title={l("登记异常并冻结","Freeze on anomaly")}>
    <Form idempotent label={l("确认冻结","Confirm freeze")} run={(f,key)=>save(op,{condition_status:text(f,"condition"),reason:text(f,"reason")},key)}>
      <p>{l("冻结后暂停比对；不自动延长保管期，也不取消已付款项。须由另一位授权人员核实解冻。","Matching stops. The term and payment remain unchanged. Another authorized reviewer must release the item.")}</p>
      <Select name="condition" choices={options(l,conditions)} label={l("实物异常","Condition")}/>{reason}
      {confirm(l("已核对封签及异常","I verified the seal and condition."))}
    </Form>
  </Panel>;
  if(op==="unfreeze") return <Panel title={l("独立复核解冻","Independent release")}>
    <Form idempotent label={l("确认解冻","Confirm release")} run={(f,key)=>save(op,{reason:text(f,"reason")},key)}>
      <p>{l("需在 15 分钟内完成过多因素认证。系统将根据已付合同和到期日恢复状态，并非一律恢复调用。","Requires MFA within 15 minutes. The paid contract and expiry determine eligibility after release.")}</p>
      {reason}{confirm(l("已独立核实异常解除","I independently verified resolution."))}
    </Form>
  </Panel>;
  if(op!=="replace" && op!=="retire") return null;
  const choices=replacements.data?.replacement_choices;
  return <Panel title={op==="replace"?l("更换实物并退役旧版本","Replace item and retire old version"):l("退役确认样","Retire benchmark")}>
    <p className="notice warning">{l("终止原保管合同，取消未付应收，保留历史账单与报告。此操作不会安排退款或发运。","Ends custody and cancels unpaid receivables. Historical bills and reports remain. No refund or shipment is initiated.")}</p>
    {op==="replace" && <>
      <p>{l("仅列同一客户、在库、无占用且符合当前仓库权限的候选。新样仍需独立质审、封存和签约。","Only eligible in-custody items of this customer in your scope are shown. The new candidate needs independent QA, sealing and a new contract.")}</p>
      <Form inline label={l("查找候选","Find item")} run={async f=>{find(text(f,"code"));replacements.reload();}}>
        <label>{l("实物编码","Item code")}<input name="code" type="search" maxLength={80}/></label>
      </Form>
      {replacements.error || !replacements.data ? <Reload l={l} error={replacements.error} refresh={replacements.reload}/> :
        !choices?.items.length ? <p>{l("没有可用候选。请先核对实物归属、核身、标签及占用状态。","No eligible item. Check ownership, identity, label verification and holds.")}</p> :
        choices.more && <p>{l("仅显示最新 50 件，请按编码缩小范围。","Showing the most recent 50. Refine by item code.")}</p>}
    </>}
    {(op==="retire" || (choices?.items.length>0 && !replacements.error)) && <Form idempotent key={search} label={op==="replace"?l("提交更换","Submit replacement"):l("确认退役","Confirm retirement")}
      run={(f,key)=>save(op,{reason:text(f,"reason"),...(op==="replace"?{new_item_id:text(f,"target"),note:text(f,"note")||undefined}:{})},key)}>
      {op==="replace" && <>
        <Select name="target" label={l("新样实物","Replacement item")} choices={choices.items.map((r:Row)=>({id:r.id,label:[r.code,r.category_slug || l("品类待核实","Check category"),
          r.warehouse_code || l("仓库待核实","Verify warehouse"),r.location_code].filter(Boolean).join(" · ")}))}/>
        <label>{l("交接给质审人员的说明","QA handoff")}<textarea name="note" maxLength={500}/></label>
      </>}{reason}
      {confirm(l("已核对实物、客户授权与原合同，确认终止本版本","I verified the item, customer authorization and contract, and confirm ending this version."))}
    </Form>}
  </Panel>;
}

const periods=[30,90,180,365];
function Policies({l,actor,close}:Desk & {close:()=>void}) {
  const policies=useLoad(base+"/policies");
  const [draft,newDraft]=useState(false), [selected,select]=useState("");
  const [message,notify]=useState(""), [reauth,auth]=useState(false);
  const current=policies.data?.active_default;
  const chosen=policies.data?.policies.find((p:Row)=>p.id===selected) || current;
  const own=chosen && (actor.id===chosen.created_by || actor.id===chosen.submitted_by);
  const publishable=chosen && ["draft","submitted"].includes(chosen.status);
  const save:Change=async (op,body,key)=>{
    try {
      const saved=await request(base+"/policies/"+op,"POST",body,key);
      notify(op==="draft" ? l("草稿已保存，请由另一位授权人员复核。","Draft saved for another reviewer.") :
        l("已发布。已有合同继续使用原费率。","Published. Existing contract prices remain locked."));
      newDraft(false);select(saved.id || "");policies.reload();
    } catch(e) {
      if(e instanceof RequestError && (e.status===401 || e.code==="STAFF_REAUTH_REQUIRED")) auth(true);
      throw e;
    }
  };
  return <ModalDrawer wide open title={l("保管费与到期提醒","Fees and reminders")} onClose={close}>
    {message && <p className="notice" role="status">{message}</p>}
    {reauth && <Link href="/staff/login?next=%2Fadmin%2Fgolden-samples">{l("重新验证员工身份","Reauthenticate")}</Link>}
    {!current || policies.error ? <Reload l={l} error={policies.error} refresh={policies.reload}/> : <>
      <div className="row"><strong>{l("默认生效版本","Active default")} · {current.semantic_version}</strong>
        <button type="button" className="button sm" onClick={()=>{newDraft(!draft);notify("");}}>
          {draft?l("取消新建","Cancel draft"):l("以现行费率新建草稿","Copy current rates to draft")}
        </button>
      </div>
      {draft ? <PolicyForm l={l} current={current} save={save}/> : <>
        <label className="form">{l("查看版本","Review version")}
          <select value={chosen.id || ""} onChange={e=>{select(e.target.value);notify("");}}>
            {!current.id && <option value="">{current.semantic_version}</option>}
            {policies.data!.policies.map((p:Row)=><option key={p.id} value={p.id}>{p.semantic_version} · {label(l,p.status)}</option>)}
          </select>
        </label>
        <Panel title={chosen.semantic_version} badge={badge(l,chosen.status)} subtitle={chosen.timezone+" · "+l("不自动续费","No auto-renewal")}>
          <Table headers={[l("尺寸档","Size"),l("建档","Archive"),...periods.map(p=>p+l("天"," days"))]}
            rows={options(l,sizes).map(s=>[s.label,money(chosen["archival_fee_"+s.id+"_cents"],chosen.currency),
              ...periods.map(p=>money(chosen.term_rates[s.id][p],chosen.currency))])}/>
          <p>{chosen.include_first_30d_in_archival_fee?l("建档费含首 30 天保管。","Archive fee includes 30 days."):l("首期保管费单列。","Initial custody is billed separately.")}</p>
          <p>{l("到期前提醒（天）","Days before expiry")} · {chosen.reminder_schedule.before_expiry_days.join(", ")}</p>
          <p>{l("逾期后提醒（天）","Days after expiry")} · {chosen.reminder_schedule.after_expiry_days.join(", ")}</p>
          {chosen.notes && <p>{chosen.notes}</p>}
        </Panel>
        {publishable && (own ? <p>{l("不能发布本人起草或提交的版本。","Another reviewer must publish your version.")}</p> :
          <Form key={chosen.id} idempotent label={l("发布此版本","Publish this version")}
            run={(f,key)=>save(chosen.id+"/publish",{notes:text(f,"notes")},key)}>
            <p className="notice warning">{l("发布立即生效，影响今后签订的合同。需在 15 分钟内完成过多因素认证。","New contracts use the published version immediately. MFA required within 15 minutes.")}</p>
            <label>{l("复核说明","Review notes")}<textarea required name="notes" maxLength={500}/></label>
            <label className="check"><input required type="checkbox"/>{l("已核实版本、币种、抵扣与提醒时点","I verified the version, currency, credits and reminders.")}</label>
          </Form>)}
      </>}
    </>}
  </ModalDrawer>;
}

function PolicyForm({l,current,save}:{l:Locale;current:Row;save:Change}) {
  const fee=(name:string,caption:string,cents:number)=><label key={name}>{caption}<input type="number" name={name} min={0} max={500000} step="0.01" defaultValue={(cents/100).toFixed(2)} required/></label>;
  const amount=(f:FormData,key:string)=>Math.round(Number(text(f,key))*100);
  const days=(f:FormData,key:string,max:number)=>{
    const list=text(f,key).split(/[,，]/).map(Number);
    if(list.length>10 || list.some(n=>!Number.isInteger(n) || n<=0 || n>max) || new Set(list).size!==list.length)
      throw new Error(l("请填写 1 至 10 个不重复的整数，使用逗号分隔。","Enter one to ten distinct days separated by commas."));
    return list;
  };
  return <Form idempotent label={l("保存草稿","Save draft")} run={(f,key)=>save("draft",{
    policy_code:current.policy_code,currency:text(f,"currency"),timezone:current.timezone,
    archival_fee_standard_cents:amount(f,"standard"),archival_fee_large_cents:amount(f,"large"),
    term_rates:Object.fromEntries(sizes.map(([id])=>[id,Object.fromEntries(periods.map(p=>[p,amount(f,id+p)]))])),
    include_first_30d_in_archival_fee:checked(f,"included"),auto_renew_allowed:false,
    reminder_schedule:{before_expiry_days:days(f,"before",90),after_expiry_days:days(f,"after",180)},notes:text(f,"notes")
  },key)}>
    <p>{current.timezone} · {l("以下为每期总价，按所选币种填写，不做汇率换算。","Enter full term amounts in the selected currency. No automatic conversion.")}</p>
    <Select name="currency" label={l("币种","Currency")} choices={["USD","CNY"].map(id=>({id,label:id}))} value={current.currency}/>
    {options(l,sizes).map(s=><div key={s.id}><strong>{s.label}</strong><div className="grid">
      {fee(s.id,l("建档费","Archival"),current["archival_fee_"+s.id+"_cents"])}
      {periods.map(p=>fee(s.id+p,p+l("天保管费"," days"),current.term_rates[s.id][p]))}
    </div></div>)}
    <label className="check"><input type="checkbox" name="included" defaultChecked={current.include_first_30d_in_archival_fee}/>{l("建档费含首 30 天保管，不自动续费","Include 30 days in archival. Never auto-renew.")}</label>
    <label>{l("到期前提醒（1 至 90 天，逗号分隔）","Before expiry (1–90 days, comma-separated)")}<input name="before" defaultValue={current.reminder_schedule.before_expiry_days.join(", ")} required/></label>
    <label>{l("逾期后提醒（1 至 180 天，逗号分隔）","After expiry (1–180 days, comma-separated)")}<input name="after" defaultValue={current.reminder_schedule.after_expiry_days.join(", ")} required/></label>
    <label>{l("调整依据","Reason for change")}<textarea name="notes" maxLength={500} required/></label>
  </Form>;
}
