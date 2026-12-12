"use client";

import { useState } from "react";
import { useLocale } from "./locale-context";
import { localizeErrorCode } from "../packages/core/i18n/messages";
import { Form, request, text, type Row } from "./ui";
import styles from "./warehouse-dispatch.module.css";

type Copy=(cn:string,en:string)=>string;
export function yuanToCents(raw:string,tr:Copy=cn=>cn) {
  const match=/^(\d{1,6})(?:\.(\d{1,2}))?$/.exec(raw);
  if(!match) throw new Error(tr("金额必须为正数，最多保留两位小数。","Enter a positive amount with up to two decimal places."));
  const cents=Number(match[1])*100+Number((match[2]??"").padEnd(2,"0"));
  if(cents<1||cents>50_000_000) throw new Error(tr("实付成本应在 0.01 至 500000 元之间。","Enter a cost between CNY 0.01 and 500,000."));
  return cents;
}

function rowsFromCsv(input:string,tr:Copy) {
  const lines=input.replace(/^\uFEFF/,"").trim().split(/\r?\n/);
  if(/^\s*"?(箱号|carton_no)"?,/i.test(lines[0])) lines.shift();
  if(!lines.length||lines.length>200) throw new Error(tr("每次提交 1 至 200 箱。","Submit between 1 and 200 cartons at a time."));
  return lines.map((line,i)=>{
    const fields=line.split(",").map(x=>x.trim().replace(/^"([^"]*)"$/,"$1"));
    const [carton_no,carrier_code,tracking_no,amount]=fields;
    if(fields.length<3||fields.length>4||carton_no.length<4||!carrier_code||tracking_no.length<5||fields.some(v=>v.includes('"'))) {
      throw new Error(tr("数据行 ","Row ")+(i+1)+tr("：检查箱号、承运商、运单号和列数。每箱使用单独运单，不能用相同主单替代子单。",": Check the carton number, carrier, waybill and column count. Each carton needs a distinct waybill."));
    }
    return {carton_no,carrier_code,tracking_no,...(amount?{actual_shipping_cost_cny_cents:yuanToCents(amount,tr),voucher_note:tr("菜鸟批量账单：","Cainiao statement: ")+tracking_no}:{})};
  });
}

export function WaybillImport({reload}:{reload:()=>void}) {
  const {locale}=useLocale();
  const tr:Copy=(cn,en)=>locale==="zh-CN"?cn:en;
  const errors:Record<string,string>={
    DUPLICATE_CARTON_IN_BATCH:tr("文件中箱号重复。","Repeated carton in this import."),
    DUPLICATE_WAYBILL_IN_BATCH:tr("同一运单不能用于多个箱。","Each carton needs a distinct waybill."),
    CARTON_NOT_FOUND:tr("没有匹配的箱号或箱贴。","No matching carton number or label."),
    FORBIDDEN:tr("当前账号无权处理该箱。","Your account cannot process this carton."),
    TRACKING_REVIEW_REQUIRED:tr("运单有冲突，请先核对物流记录。","Tracking conflict. Review the shipment first."),
  };
  const [preview,setPreview]=useState<Row>();
  const [source,setSource]=useState("");
  const [problem,setProblem]=useState("");
  const path="/staff/outbound/waybills/batch-import";
  const valid=preview?.results?.map((r:Row)=>preview.rows[r.index]) ?? [];
  function change(value:string) { setSource(value); setPreview(undefined); setProblem(""); }
  return <details className={styles.card} style={{marginBottom:14}}>
    <summary>{tr("批量登记菜鸟运单","Import Cainiao waybills")}</summary>
    <Form label={tr("逐行预检","Check each row")} disabled={Boolean(preview&&!preview.dry_run)} run={async f=>{
      setPreview(undefined);
      const rows=rowsFromCsv(text(f,"csv"),tr);
      setPreview({...await request(path,"POST",{rows,dry_run:true}),rows});
    }}>
      <label>{tr("导入 UTF-8 CSV（最多 200 箱）","Upload a UTF-8 CSV (up to 200 cartons)")}<input type="file" accept=".csv,text/csv" onChange={async e=>{
        const file=e.target.files?.[0];change("");
        if(!file)return;
        if(file.size>256*1024){setProblem(tr("文件过大。请拆分后重试。","File too large. Split it and try again."));return;}
        try {change(await file.text());} catch {setProblem(tr("未能读取文件，请重新选择。","Cannot read file. Select it again."));}
      }}/></label>
      {problem&&<p role="alert" className={styles.warning}>{problem}</p>}
      <label>{tr("按顺序粘贴：箱号，承运商编码，运单号，实付成本元（可留空）","Paste columns: carton number, carrier code, waybill and optional actual cost in CNY")}<textarea rows={4} required name="csv" value={source}
        placeholder={tr("箱号,承运商编码,运单号,实付成本元","carton_no,carrier_code,tracking_no,cost_cny")} onChange={event=>change(event.target.value)}/></label>
    </Form>
    {preview&&<>
      <h3>{preview.dry_run?tr("预检通过 ","Passed preflight: ")+preview.valid_count+tr(" 行，未写入"," rows. Nothing saved"):tr("已登记 ","Saved ")+preview.imported_count+tr(" 行，未扣库存"," rows. No stock released")}{tr(" · 拒绝 "," · Rejected: ")}{preview.rejected_count}{tr(" 行"," rows")}</h3>
      <ol className={styles.list}>{preview.rows.map((r:Row,index:number)=>{
        const issue=preview.rejected.find((error:Row)=>error.index===index);
        return <li key={index}>{r.carton_no} · {r.carrier_code} · {r.tracking_no}
          {r.actual_shipping_cost_cny_cents?" · ¥"+(r.actual_shipping_cost_cny_cents/100).toFixed(2):""}
          {issue?tr(" · 未采用："," · Rejected: ")+(errors[issue.error_code]??localizeErrorCode(issue.error_code,locale,tr("请复核该行和出库资格。","Check the row and release status."))):preview.dry_run?tr(" · 可登记"," · Ready"):tr(" · 已保存"," · Saved")}</li>;
      })}</ol>
      {preview.dry_run&&valid.length>0&&<Form idempotent label={tr("仅登记通过的 ","Register only the ")+valid.length+tr(" 行"," passing rows")} run={async(_,key)=>{
        const response=await request(path,"POST",{dry_run:false,rows:valid},key);
        setPreview({...response,rows:valid});reload();
      }}>
        <label><input type="checkbox" required/> {tr("已核对每箱运单和实际成本。已入账成本不能在此覆盖。","I checked each waybill and cost. Posted costs cannot be overwritten here.")}</label>
      </Form>}
      {!preview.dry_run&&<button type="button" className="button sm" onClick={()=>change("")}>{tr("重新导入","Start another import")}</button>}
    </>}
  </details>;
}
