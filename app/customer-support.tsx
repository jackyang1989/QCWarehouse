"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useState } from "react";
import { useLocale } from "./locale-context";
import { ErrorBlock, FileInput, Form, Panel, RequestError, Table, Tag, request, text, useLoad, useWorkspaceStamp, type Row } from "./ui";

const statusNames:Record<string,[string,string]>={
  open:["Open","待处理"],waiting_customer:["Awaiting your reply","待您回复"],
  waiting_internal:["With support","处理中"],resolved:["Resolved","已解决"],closed:["Closed","已关闭"],
};
const orderIssues:Record<string,[string,string]>={
  receipt_mismatch:["Received items do not match","实收不符"],measurement_dispute:["Inspection results","质检异议"],
  return_info_incomplete:["Return or forwarding information","退货或转寄资料"],
  damage_or_loss:["Item damage or loss","物品丢损"],payment_refund:["Payment or refund","付款或退款"],
};
const recordKeys=["order","parcel","report","statement","item","shipment"] as const;
const sourceKeys=[...recordKeys,"subject","category"] as const;
const helpLabels:Record<typeof recordKeys[number],[string,string]>={
  order:["Get help with this order","咨询此订单"],parcel:["Get help with this parcel","咨询此包裹"],
  report:["Ask about this report","咨询此报告"],statement:["Ask about this bill","咨询此账单"],
  item:["Ask about this item","咨询此实物"],shipment:["Get help with this shipment","咨询此发运"],
};
export function ContactSupport({kind,reference,order}:{kind:typeof recordKeys[number];reference:string;order?:string}) {
  const {locale}=useLocale();
  const query=new URLSearchParams({[kind]:reference});
  if(order)query.set("order",order);
  return <Link className="button sm" href={"/support?"+query}>{helpLabels[kind][locale==="zh-CN"?1:0]}</Link>;
}
const option=(rows:Row[],value:string,field:string)=>rows.find(row=>row.id===value||row[field]===value);
const readable=(name:string)=>name.replaceAll("_"," ");

export function CustomerSupport({orders:recentOrders,parcels:recentParcels}:{orders:Row[];parcels:Row[]}) {
  const {locale}=useLocale();
  const zh=locale==="zh-CN",index=zh?1:0;
  const say=(en:string,cn:string)=>zh?cn:en;
  const stamp=useWorkspaceStamp();
  const search=useSearchParams();
  const state=search.get("state")??"";
  const query=search.get("q")?.trim()??"";
  const topic=search.get("topic")??"";
  const source=(key:typeof sourceKeys[number])=>search.get(key)?.trim()??"";
  const filters=new URLSearchParams();
  if(topic)filters.set("category",topic);
  for(const key of recordKeys)if(source(key))filters.set("source_"+key,source(key));
  if(query)filters.set("q",query);
  if(state)filters.set("state",state);
  if(search.get("page"))filters.set("page",search.get("page")!);
  const {data,error,reload}=useLoad("/me/support/overview?include_sources=1&"+filters);
  const [created,setCreated]=useState<Row>();
  const href=(to:string,page=1)=>{
    const p=new URLSearchParams(search);
    if(to)p.set("state",to);else p.delete("state");
    if(page>1)p.set("page",String(page));else p.delete("page");
    return "/support"+(p.size?"?"+p:"");
  };
  if(error)return <><ErrorBlock error={say("Support cases could not be loaded. Check your filters or try again.","客服工单暂时无法加载，请检查筛选条件或重试。")}/>
    <div className="actions"><button type="button" onClick={reload}>{say("Retry","重试")}</button>
      <Link href="/support">{say("Clear filters","清除筛选")}</Link></div></>;
  if(!data)return <p role="status">{say("Loading your support cases…","正在加载客服工单…")}</p>;

  const taxonomy:Row[]=data.categories;
  const reports:Row[]=data.sources?.reports??[],statements:Row[]=data.sources?.statements??[];
  const {item,shipment,order:draftOrder,parcel}=data.sources??{};
  const report=option(reports,source("report"),"report_code");
  const orders=recentOrders.slice(),parcels=recentParcels.slice();
  if(parcel&&!parcels.some(row=>row.id===parcel.id))parcels.unshift(parcel);
  for(const record of [draftOrder,...(parcel?.orders??[]),...([report,item].filter(row=>row?.order_id)
    .map(row=>({id:row.order_id,public_no:row.order_no})))])
    if(record&&!orders.some(row=>row.id===record.id))orders.unshift(record);
  const statement=option(statements,source("statement"),"statement_no");
  const requestedCategory=source("category");
  const suggestion=shipment?"logistics_shipping":report?"report_revision":statement?"billing_refund":null;
  const issue=taxonomy.find(row=>row.code===(requestedCategory||suggestion));
  const issueValue=issue?.code??(Object.hasOwn(orderIssues,requestedCategory)?requestedCategory:"");
  const orderId=draftOrder?.id??item?.order_id??report?.order_id??(parcel?.order_ids?.length===1?parcel.order_ids[0]:undefined);
  const unknown=sourceKeys.some(key=>search.getAll(key).length>1||search.has(key)&&!source(key))
    ||source("order")&&!draftOrder||source("parcel")&&!parcel||source("report")&&!report||source("statement")&&!statement
    ||requestedCategory&&!issueValue||source("item")&&!item||source("shipment")&&!shipment
    ||orderId&&!orders.some(row=>row.id===orderId)||item?.order_id&&item.order_id!==orderId
    ||report&&report.order_id!==orderId||orderId&&parcel&&!parcel.order_ids?.includes(orderId)||source("subject").length>150;
  const tracking=shipment?.tracking_norm??stamp(shipment?.shipped_at);
  const subject=source("subject")||(
    item?say("Question about item ","实物咨询：")+item.code:
    shipment?say("Question about shipment ","发运咨询：")+tracking:
    report?say("Question about report ","报告咨询：")+report.report_code:
    statement?say("Question about bill ","账单咨询：")+statement.statement_no:
    draftOrder?say("Question about order ","订单咨询：")+draftOrder.public_no:"");
  const categoryName=(row:Row)=>zh?row.name_zh:row.name_en;
  const issueName=(row:Row)=>{
    const cat=(data.history_categories??taxonomy).find((t:Row)=>t.code===row.taxonomy_code);
    return cat?categoryName(cat):orderIssues[row.category]?.[index]??say("General inquiry","一般咨询");
  };
  const noSource=say("Not linked","不关联");
  return <>
    <div className="page-head"><h1>{say("Support","客服中心")}</h1>
      <p className="muted">{say("Choose a case to reply, or open one with the relevant order, parcel, report or bill.","可在原工单回复，也可关联订单、包裹、报告或账单新建工单。")}</p>
    </div>
    <nav className="actions" aria-label={say("Case status","工单状态")}>
      <Link className="button sm" href={href("")} aria-current={!state?"page":undefined}>{say("All","全部")}</Link>
      {Object.entries(statusNames).map(([key,names])=><Link key={key} aria-current={state===key?"page":undefined}
        className={"button sm"+(state===key?" primary":"")} href={href(key)}>{names[index]} · {data.counts[key+"_count"]}</Link>)}
    </nav>
    <Panel title={say("Open a support case","新建客服工单")}>
      {unknown?<div className="notice error" role="alert">
        {say("We couldn’t verify the linked records for this account. Return to the original record or clear the link to select again.","无法确认链接中的资料或关联关系。请从原业务页面重新进入，或清除关联后重新选择。")}
        {" "}<Link href="/support">{say("Clear linked records","清除关联")}</Link>
      </div>:<Form key={[created?.id,...sourceKeys.map(source)].join(":")} label={say("Submit case","提交工单")} idempotent run={async(f,key)=>{
        const order=text(f,"order_id"),parcelId=text(f,"parcel_id"),reportId=text(f,"report_id"),type=text(f,"issue");
        const attachedParcel=parcels.find(row=>row.id===parcelId);
        const attachedReport=reports.find(row=>row.id===reportId);
        if((order&&attachedReport&&attachedReport.order_id!==order)||(order&&attachedParcel&&!attachedParcel.order_ids?.includes(order))||
            (item?.order_id&&order!==item.order_id))throw new Error(say("Select records for the same order.","请核对关联资料是否属于同一订单。"));
        if(Object.hasOwn(orderIssues,type)&&!order&&!reportId&&attachedParcel?.order_ids?.length!==1)
          throw new Error(say("Select the order for this issue.","请为该问题选择关联订单。"));
        const photos=f.getAll("photo").filter((file):file is File=>file instanceof File&&file.size>0);
        if(photos.length>4)throw new Error(say("Attach up to four photos per message.","每条消息最多可附四张照片。"));
        f.delete("issue");
        if(type)f.set(Object.hasOwn(orderIssues,type)?"category":"taxonomy_code",type);
        try {
          const payload=photos.length?f:Object.fromEntries([...f].filter(([,value])=>typeof value==="string"&&value));
          const result=await request("/me/support/cases","POST",payload,key);
          setCreated(result);
          reload();
        }catch(e) {
          if(e instanceof RequestError&&e.code==="SUPPORT_CONTEXT_MISMATCH")
            throw new Error(say("Select records for the same order.","请选择属于同一订单的资料。"));
          if(!zh)throw e;
          throw new Error(e instanceof RequestError&&e.code==="NETWORK_ERROR"?"连接中断，请保留已填内容并重试同一请求。":"提交失败，请核对关联资料和附件后重试。");
        }
      }}>
        {(item||shipment)&&<div className="notice">
          {item&&<><input type="hidden" name="item_id" value={item.item_id}/>{say("Item: ","实物：")}{item.code} </>}
          {shipment&&<><input type="hidden" name="shipment_id" value={shipment.id}/>{say("Shipment: ","发运：")}{tracking} </>}
          <Link href="/support">{say("Clear linked records","清除关联")}</Link>
        </div>}
        <label>{say("Issue type","问题类型")}<select name="issue" defaultValue={issueValue}>
          <option value="">{say("General inquiry","一般咨询")}</option>
          {taxonomy.map(row=><option key={row.code} value={row.code}>{categoryName(row)}</option>)}
          {Object.entries(orderIssues).filter(([key])=>key===issueValue||!taxonomy.some(row=>row.legacy_category===key))
            .map(([key,names])=><option key={key} value={key}>{names[index]}</option>)}
        </select></label>
        <div className="grid cols2">
          <label>{say("Related order","关联订单")}<select name="order_id" defaultValue={orderId??""}>
            <option value="">{noSource}</option>{orders.map(row=><option key={row.id} value={row.id}>{row.public_no}</option>)}
          </select></label>
          <label>{say("Inbound parcel","到仓包裹")}<select name="parcel_id" defaultValue={parcel?.id??""}>
            <option value="">{noSource}</option>{parcels.map(row=><option key={row.id} value={row.id}>{row.tracking_norm??row.package_code??stamp(row.created_at)}</option>)}
          </select></label>
          {reports.length>0&&<label>{say("Published report","已发布报告")}<select name="report_id" defaultValue={report?.id??""}>
            <option value="">{noSource}</option>{reports.map(row=><option key={row.id} value={row.id}>{row.report_code} · {row.order_no}</option>)}
          </select></label>}
          {statements.length>0&&<label>{say("Billing statement","账单")}<select name="statement_id" defaultValue={statement?.id??""}>
            <option value="">{noSource}</option>{statements.map(row=><option key={row.id} value={row.id}>{row.statement_no}</option>)}
          </select></label>}
        </div>
        <label>{say("Subject","主题")}<input name="subject" required minLength={2} maxLength={150} defaultValue={subject}/></label>
        <label>{say("Message","说明")}<textarea name="message" required minLength={2} maxLength={2000}/></label>
        <label>{say("Evidence photos (up to 4, optional)","照片证据（选填，最多四张）")}<FileInput name="photo" multiple/></label>
      </Form>}
      {created&&<p className="notice" role="status">{say("Case submitted. View ","工单已提交，查看 ")}
        <Link href={"/support/cases/"+created.id}>{created.public_no}</Link></p>}
    </Panel>
    <Panel title={say("My support cases","我的客服工单")}>
      <form action="/support" method="get" className="form inline-form" key={filters.toString()}>
        {sourceKeys.map(key=>source(key)&&<input key={key} type="hidden" name={key} value={source(key)}/>)}
        <label>{say("Case, order number or subject","工单号、订单号或主题")}<input name="q" defaultValue={query} maxLength={80}/></label>
        <label>{say("Case category","工单类别")}<select name="topic" defaultValue={topic}>
          <option value="">{say("All categories","全部类别")}</option>
          {(data.history_categories??taxonomy).map((row:Row)=><option key={row.code} value={row.code}>{categoryName(row)}</option>)}
        </select></label>
        <label>{say("Case status","工单状态")}<select name="state" defaultValue={state}>
          <option value="">{say("All statuses","全部状态")}</option>
          {Object.entries(statusNames).map(([key,names])=><option key={key} value={key}>{names[index]}</option>)}
        </select></label>
        <button type="submit" className="button">{say("Find cases","查找工单")}</button>
      </form>
      <Table headers={zh?["工单","主题与处理团队","问题类型","订单","状态与回复期限","最后更新"]:["Case","Subject & team","Issue type","Order","Status & response due","Last update"]}
        rows={data.rows.map((row:Row)=>[
          <Link key="case" className="code" id={"case-"+row.id} href={"/support/cases/"+row.id}>{row.public_no}</Link>,
          <div key="subject" className="cell-stack"><span>{row.subject}</span>
            <small className="muted">{say(row.handling_team,row.handling_team_zh)}</small>
            {row.latest_message&&<small>{row.latest_message.slice(0,120)}</small>}
          </div>,issueName(row),
          row.order_no?<Link key="order" className="code-btn" href={"/orders/"+row.order_no}>{row.order_no}</Link>:"—",
          <div key="state" className="cell-stack"><Tag tone={row.state==="waiting_customer"?"yellow":row.state==="closed"||row.state==="resolved"?"gray":"blue"}>
            {statusNames[row.state]?.[index]??readable(row.state)}</Tag>
            {row.next_action_at&&<small>{say("Due ","期限 ")}{stamp(row.next_action_at)}</small>}</div>,
          stamp(row.updated_at??row.created_at),
        ])} empty={query||state||topic?say("No cases match these filters.","没有符合筛选条件的工单。"):say("No support cases yet.","暂无客服工单。")}/>
      {(data.page>1||data.has_more)&&<nav className="actions" aria-label={say("Support case pages","工单分页")}>
        {data.page>1&&<Link className="button sm" href={href(state,data.page-1)}>{say("Previous","上一页")}</Link>}
        <span>{say("Page ","页码 ")}{data.page}</span>
        {data.has_more&&<Link className="button sm" href={href(state,data.page+1)}>{say("Next","下一页")}</Link>}
      </nav>}
    </Panel>
  </>;
}
