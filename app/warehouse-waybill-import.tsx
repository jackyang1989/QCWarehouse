"use client";

import { useState } from "react";
import { Form, request, text, type Row } from "./ui";
import styles from "./warehouse-dispatch.module.css";

export function yuanToCents(raw:string) {
  const match=/^(\d{1,6})(?:\.(\d{1,2}))?$/.exec(raw);
  if(!match) throw new Error("金额必须为正数，最多保留两位小数。");
  const cents=Number(match[1])*100+Number((match[2]??"").padEnd(2,"0"));
  if(cents<1||cents>50_000_000) throw new Error("实付成本应在 0.01 至 500000 元之间。");
  return cents;
}

function rowsFromCsv(input:string) {
  const lines=input.replace(/^\uFEFF/,"").trim().split(/\r?\n/);
  if(/^\s*"?(箱号|carton_no)"?,/i.test(lines[0])) lines.shift();
  if(!lines.length||lines.length>200) throw new Error("每次提交 1 至 200 箱。");
  return lines.map((line,i)=>{
    const fields=line.split(",").map(x=>x.trim().replace(/^"([^"]*)"$/,"$1"));
    const [carton_no,carrier_code,tracking_no,amount]=fields;
    if(fields.length<3||fields.length>4||carton_no.length<4||!carrier_code||tracking_no.length<5||fields.some(v=>v.includes('"'))) {
      throw new Error("数据行 "+(i+1)+"：检查箱号、承运商、运单号和列数。每箱使用单独运单，不能用相同主单替代子单。");
    }
    return {carton_no,carrier_code,tracking_no,...(amount?{actual_shipping_cost_cny_cents:yuanToCents(amount),voucher_note:"菜鸟批量账单："+tracking_no}:{})};
  });
}

export function WaybillImport({reload}:{reload:()=>void}) {
  const [preview,setPreview]=useState<Row>();
  const [source,setSource]=useState("");
  const [problem,setProblem]=useState("");
  const path="/staff/outbound/waybills/batch-import";
  const valid=preview?.results?.map((r:Row)=>preview.rows[r.index]) ?? [];
  function change(value:string) { setSource(value); setPreview(undefined); setProblem(""); }
  return <details className={styles.card} style={{marginBottom:14}}>
    <summary>批量登记菜鸟运单</summary>
    <Form label="逐行预检" disabled={Boolean(preview&&!preview.dry_run)} run={async f=>{
      setPreview(undefined);
      const rows=rowsFromCsv(text(f,"csv"));
      setPreview({...await request(path,"POST",{rows,dry_run:true}),rows});
    }}>
      <label>导入 UTF-8 CSV（最多 200 箱）<input type="file" accept=".csv,text/csv" onChange={async e=>{
        const file=e.target.files?.[0];change("");
        if(!file)return;
        if(file.size>256*1024){setProblem("文件过大。请拆分后重试。");return;}
        try {change(await file.text());} catch {setProblem("未能读取文件，请重新选择。");}
      }}/></label>
      {problem&&<p role="alert" className={styles.warning}>{problem}</p>}
      <label>按顺序粘贴：箱号，承运商编码，运单号，实付成本元（可留空）<textarea rows={4} required name="csv" value={source}
        placeholder="箱号,承运商编码,运单号,实付成本元" onChange={event=>change(event.target.value)}/></label>
    </Form>
    {preview&&<>
      <h3>{preview.dry_run?"预检通过 "+preview.valid_count+" 行，未写入":"已登记 "+preview.imported_count+" 行，未扣库存"} · 拒绝 {preview.rejected_count} 行</h3>
      <ol className={styles.list}>{preview.rows.map((r:Row,index:number)=>{
        const issue=preview.rejected.find((error:Row)=>error.index===index);
        return <li key={index}>{r.carton_no} · {r.carrier_code} · {r.tracking_no}
          {r.actual_shipping_cost_cny_cents?" · ¥"+(r.actual_shipping_cost_cny_cents/100).toFixed(2):""}
          {issue?" · 未采用："+issue.message:preview.dry_run?" · 可登记":" · 已保存"}</li>;
      })}</ol>
      {preview.dry_run&&valid.length>0&&<Form idempotent label={"仅登记通过的 "+valid.length+" 行"} run={async(_,key)=>{
        const response=await request(path,"POST",{dry_run:false,rows:valid},key);
        setPreview({...response,rows:valid});reload();
      }}>
        <label><input type="checkbox" required/> 已核对每箱运单和实际成本。已入账成本不能在此覆盖。</label>
      </Form>}
      {!preview.dry_run&&<button type="button" className="button sm" onClick={()=>change("")}>重新导入</button>}
    </>}
  </details>;
}
