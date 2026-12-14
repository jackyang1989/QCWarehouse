"use client";

import Link from "next/link";
import { useLocale } from "./locale-context";
import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";

export type Row=Record<string,any>;
export class RequestError extends Error {
  constructor(message:string,public code?:string,public status?:number) { super(message); }
}
function browserCookie(key:string) {
  if(typeof document==="undefined") return "";
  return document.cookie.split(";").map(s=>s.trim()).find(s=>s.startsWith(key+"="))?.slice(key.length+1)??"";
}
export async function request(path:string,method="GET",body?:unknown,idempotencyKey?:string,signal?:AbortSignal) {
  const form=body instanceof FormData;
  const csrf=browserCookie("qcw_csrf");
  const r=await fetch("/api/v1"+path,{method,signal,cache:"no-store",headers:method==="GET"?{}:{
    ...(!form?{"content-type":"application/json"}:{}),"Idempotency-Key":idempotencyKey??crypto.randomUUID(),
    ...(csrf?{"X-CSRF-Token":csrf}:{}),
  },...(body!==undefined?{body:form?body:JSON.stringify(body)}:{})}).catch(error=>{
    if(error instanceof TypeError)throw new RequestError("Connection interrupted. Check your connection and try again.","NETWORK_ERROR");
    throw error;
  });
  const data=await r.json().catch(()=>null);
  if(!r.ok) throw new RequestError(data?.error?.message??"The request failed. Try again.",data?.error?.code,r.status);
  if(data===null) throw new RequestError("The server response could not be read. Try again.");
  return data;
}
async function compressImageClient(file:File):Promise<{bytes:ArrayBuffer;mime:string}> {
  if(file.type==="application/pdf" || file.name.toLowerCase().endsWith(".pdf")) {
    return {bytes:await file.arrayBuffer(),mime:"application/pdf"};
  }
  if(typeof window!=="undefined" && typeof createImageBitmap==="function" && file.type!=="image/heic") {
    try {
      const bitmap=await createImageBitmap(file);
      const maxSide=Math.max(bitmap.width,bitmap.height);
      const scale=maxSide>2400?2400/maxSide:1;
      const width=Math.max(1,Math.round(bitmap.width*scale));
      const height=Math.max(1,Math.round(bitmap.height*scale));
      const canvas=document.createElement("canvas");
      canvas.width=width;canvas.height=height;
      const ctx=canvas.getContext("2d");
      if(ctx) {
        ctx.drawImage(bitmap,0,0,width,height);
        bitmap.close();
        const blob=await new Promise<Blob|null>(res=>canvas.toBlob(res,"image/jpeg",0.85));
        if(blob) return {bytes:await blob.arrayBuffer(),mime:"image/jpeg"};
      }
      bitmap.close();
    } catch {
      // Fallback to raw file bytes if client-side canvas decode fails
    }
  }
  return {bytes:await file.arrayBuffer(),mime:(["image/jpeg","image/png","image/webp","image/heic"].includes(file.type)?file.type:"image/jpeg")};
}
async function sha256Hex(buffer:ArrayBuffer):Promise<string> {
  const digest=await crypto.subtle.digest("SHA-256",buffer);
  return Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,"0")).join("");
}
async function withUploadRetry<T>(fn:()=>Promise<T>,attempts=3):Promise<T> {
  let lastError:unknown;
  for(let i=0;i<attempts;i++) {
    try {
      return await fn();
    } catch(err) {
      lastError=err;
      if(err instanceof RequestError && err.code && !["SERVER_ERROR","NETWORK_ERROR"].includes(err.code)) throw err;
      if(i+1<attempts) await new Promise(r=>setTimeout(r,300*(2**i)));
    }
  }
  throw lastError;
}
export async function upload(file:FormDataEntryValue|null,kind:string,scope?:Record<string,string>,originalFor?:"reinspection",
  issueTicket?:(image:Row)=>Promise<Row>):Promise<string> {
  if(!(file instanceof File) || !file.size) {
    const zh=browserUsesChinese();
    throw new Error(zh?"请选择照片。":"Please choose a photo.");
  }
  // Preserve the selected image before calculating the signed upload hash.
  // This client option grants no commission; the service verifies every point.
  const reinspectionOriginal=originalFor==="reinspection"&&kind==="shot"&&scope?.task_id&&scope.component&&scope.point_code;
  const {bytes,mime}=kind==="commercial_photo"||reinspectionOriginal
    ? {bytes:await file.arrayBuffer(),mime:file.type}
    : await compressImageClient(file);
  const sha256=await sha256Hex(bytes);
  const image={kind,mime,size_bytes:bytes.byteLength,sha256,...(scope??{})};
  const ticket=await withUploadRetry(()=>issueTicket?issueTicket(image):request("/media/upload-url","POST",image));
  const csrf=browserCookie("qcw_csrf");
  await withUploadRetry(async()=>{
    const putPath=new URL(ticket.upload_url,location.origin);
    const res=await fetch(putPath.pathname+putPath.search,{
      method:"PUT",
      headers:{"content-type":mime,...(csrf?{"X-CSRF-Token":csrf}:{})},
      body:bytes,
    });
    if(!res.ok) {
      const err=await res.json().catch(()=>({}));
      throw new RequestError(err.error?.message??"Upload PUT failed.",err.error?.code);
    }
  });
  const completedIdempotency=crypto.randomUUID();
  await withUploadRetry(()=>request(`/media/${ticket.media_id}/complete`,"POST",{},completedIdempotency));
  return ticket.media_id;
}
function browserUsesChinese() {
  return typeof document !== "undefined" && document.documentElement.lang === "zh-CN";
}
function useIsChinese() {
  return useLocale().locale === "zh-CN";
}
export const usd=(c:number)=>new Intl.NumberFormat("en-US",{style:"currency",currency:"USD"}).format(c/100);
export function QuoteCountdown({expiresAt}:{expiresAt?:string}) {
  const zh=useIsChinese();
  const [now,setNow]=useState<number|null>(null);
  useEffect(()=>{
    setNow(Date.now());
    const timer=setInterval(()=>setNow(Date.now()),1000);
    return ()=>clearInterval(timer);
  },[expiresAt]);
  if(!expiresAt||!Number.isFinite(Date.parse(expiresAt)))return null;
  if(now===null)return <span className="small muted">{zh?"正在计算剩余时间…":"Loading remaining time…"}</span>;
  const seconds=Math.max(0,Math.ceil((Date.parse(expiresAt)-now)/1000));
  if(!seconds)return <span className="notice" role="status">{zh?"报价已过期，请先申请新报价再付款。":"Quote expired. Request a new quote before paying."}</span>;
  const days=Math.floor(seconds/86400),hours=Math.floor(seconds/3600)%24,minutes=Math.floor(seconds/60)%60;
  const time=[hours,minutes,seconds%60].map(value=>String(value).padStart(2,"0")).join(":");
  return <span className="small" data-quote-countdown aria-live="off">{zh?"剩余时间：":"Time left: "}{days?days+(zh?" 天 ":"d "):""}{time}</span>;
}
export const stamp=(t?:string,zhOverride?:boolean,timeZone?:string)=>{
  if(!t)return "—";
  const d=new Date(t);
  if(Number.isNaN(d.getTime()))return "—";
  const looksLikeLocale=timeZone&&(/^(zh|en)(-[A-Za-z0-9]+)?$/i.test(timeZone.trim()));
  const zh=zhOverride??(looksLikeLocale?/^zh/i.test(timeZone!.trim()):browserUsesChinese());
  const opts:Intl.DateTimeFormatOptions={
    year:"numeric",month:zh?"2-digit":"short",day:"2-digit",hour:"2-digit",minute:"2-digit",hour12:false,
    ...(timeZone&&!looksLikeLocale?{timeZone}:{}),
  };
  try{
    return new Intl.DateTimeFormat(zh?"zh-CN":"en-US",opts).format(d);
  }catch{
    const {timeZone:_ignored,...fallbackOpts}=opts;
    return new Intl.DateTimeFormat(zh?"zh-CN":"en-US",fallbackOpts).format(d);
  }
};
export const WorkspaceTimeZone=createContext<string|undefined>(undefined);
export function useWorkspaceStamp() {
  const timeZone=useContext(WorkspaceTimeZone);
  const zh=useIsChinese();
  return (date?:string)=>stamp(date,zh,timeZone);
}
export const text=(f:FormData,k:string)=>String(f.get(k)??"").trim();
export const checked=(f:FormData,k:string)=>f.get(k)==="on";

const MONTHS_EN=["January","February","March","April","May","June","July","August","September","October","November","December"];
const MONTHS_SHORT_EN=["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
const WEEKDAYS_EN=["Su","Mo","Tu","We","Th","Fr","Sa"];
const WEEKDAYS_ZH=["日","一","二","三","四","五","六"];
const padNum=(n:number)=>String(n).padStart(2,"0");
const toYmd=(y:number,mZero:number,d:number)=>`${y}-${padNum(mZero+1)}-${padNum(d)}`;

export function DateInput({
  name,mode="date",defaultValue="",required=false,ariaLabelledBy,onValueChange,
}:{
  name:string;mode?:"date"|"datetime";defaultValue?:string;required?:boolean;ariaLabelledBy?:string;onValueChange?:(v:string)=>void;
}) {
  const zh=useIsChinese();
  const [val,setValState]=useState(String(defaultValue??""));
  const setVal=(next:string)=>{setValState(next);onValueChange?.(next);};
  const [open,setOpen]=useState(false);
  const [dropUp,setDropUp]=useState(false);
  const parsedYmd=/^\d{4}-\d{2}-\d{2}/.test(val)?val.slice(0,10):"";
  const [hour,setHour]=useState(()=>val.length>=16?val.slice(11,13):"18");
  const [minute,setMinute]=useState(()=>val.length>=16?val.slice(14,16):"00");
  const [view,setView]=useState<{y:number;m:number}>(()=>{
    if(parsedYmd)return {y:Number(parsedYmd.slice(0,4)),m:Number(parsedYmd.slice(5,7))-1};
    const now=new Date();
    return {y:now.getFullYear(),m:now.getMonth()};
  });
  const wrapRef=useRef<HTMLDivElement>(null);

  useEffect(()=>{
    if(!open)return;
    function onDocDown(e:MouseEvent) {
      if(wrapRef.current&&!wrapRef.current.contains(e.target as Node))setOpen(false);
    }
    function onKey(e:KeyboardEvent) {
      if(e.key==="Escape")setOpen(false);
    }
    document.addEventListener("mousedown",onDocDown);
    document.addEventListener("keydown",onKey);
    return ()=>{
      document.removeEventListener("mousedown",onDocDown);
      document.removeEventListener("keydown",onKey);
    };
  },[open]);

  const formatDisplay=()=>{
    if(!parsedYmd) {
      if(zh)return mode==="datetime"?"选择日期与时间":"选择日期";
      return mode==="datetime"?"Select date & time (YYYY-MM-DD HH:mm)":"Select date (YYYY-MM-DD)";
    }
    const y=Number(parsedYmd.slice(0,4)),m=Number(parsedYmd.slice(5,7)),d=Number(parsedYmd.slice(8,10));
    const t=`${hour}:${minute}`;
    if(zh)return mode==="datetime"?`${parsedYmd} ${t}`:parsedYmd;
    return `${MONTHS_SHORT_EN[m-1]??parsedYmd} ${d}, ${y}`+(mode==="datetime"?`, ${t}`:"");
  };

  const buildDays=()=>{
    const firstDow=new Date(view.y,view.m,1).getDay();
    const daysInMonth=new Date(view.y,view.m+1,0).getDate();
    const prevDays=new Date(view.y,view.m,0).getDate();
    const cells:{ymd:string;day:number;inMonth:boolean}[]=[];
    for(let i=firstDow-1;i>=0;i--) {
      const dt=new Date(view.y,view.m-1,prevDays-i);
      cells.push({ymd:toYmd(dt.getFullYear(),dt.getMonth(),dt.getDate()),day:dt.getDate(),inMonth:false});
    }
    for(let d=1;d<=daysInMonth;d++) {
      cells.push({ymd:toYmd(view.y,view.m,d),day:d,inMonth:true});
    }
    while(cells.length%7!==0) {
      const nextIdx=cells.length-(firstDow+daysInMonth)+1;
      const dt=new Date(view.y,view.m+1,nextIdx);
      cells.push({ymd:toYmd(dt.getFullYear(),dt.getMonth(),dt.getDate()),day:dt.getDate(),inMonth:false});
    }
    return cells;
  };

  const now=new Date();
  const todayYmd=toYmd(now.getFullYear(),now.getMonth(),now.getDate());

  const selectDate=(ymd:string,closeAfter=mode==="date")=>{
    setVal(mode==="datetime"?`${ymd}T${hour}:${minute}`:ymd);
    setView({y:Number(ymd.slice(0,4)),m:Number(ymd.slice(5,7))-1});
    if(closeAfter)setOpen(false);
  };

  return <div className="date-picker" ref={wrapRef}>
    <input type="hidden" name={name} value={val}/>
    {required&&<input
      tabIndex={-1}
      aria-hidden="true"
      className="date-picker-required"
      value={val}
      onChange={()=>{}}
      required
    />}
    <button
      type="button"
      className={"date-trigger"+(open?" open":"")}
      aria-labelledby={ariaLabelledBy}
      aria-expanded={open}
      onClick={()=>{
        if(!open) {
          if(parsedYmd)setView({y:Number(parsedYmd.slice(0,4)),m:Number(parsedYmd.slice(5,7))-1});
          const rect=wrapRef.current?.getBoundingClientRect();
          if(rect&&typeof window!=="undefined") {
            const needed=mode==="datetime"?385:320;
            const spaceBelow=window.innerHeight-rect.bottom;
            setDropUp(spaceBelow<needed&&rect.top>spaceBelow);
          }
        }
        setOpen(o=>!o);
      }}
    >
      <span className={parsedYmd?"":"placeholder"}>{formatDisplay()}</span>
      <span className="date-trigger-icons">
        {parsedYmd&&!required&&<span
          role="button"
          tabIndex={0}
          aria-label={zh?"清除日期":"Clear date"}
          className="date-clear"
          onClick={e=>{e.stopPropagation();setVal("");}}
          onKeyDown={e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();e.stopPropagation();setVal("");}}}
        >×</span>}
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>
        </svg>
      </span>
    </button>
    {open&&<div className={"date-popover"+(dropUp?" drop-up":"")} role="dialog" aria-label={zh?"选择日期":"Choose date"}>
      <div className="cal-head">
        <button type="button" className="cal-nav" aria-label={zh?"上个月":"Previous month"} onClick={()=>setView(v=>v.m===0?{y:v.y-1,m:11}:{y:v.y,m:v.m-1})}>‹</button>
        <strong>{zh?`${view.y}年 ${view.m+1}月`:`${MONTHS_EN[view.m]} ${view.y}`}</strong>
        <button type="button" className="cal-nav" aria-label={zh?"下个月":"Next month"} onClick={()=>setView(v=>v.m===11?{y:v.y+1,m:0}:{y:v.y,m:v.m+1})}>›</button>
      </div>
      <div className="cal-weekdays">{(zh?WEEKDAYS_ZH:WEEKDAYS_EN).map(w=><span key={w}>{w}</span>)}</div>
      <div className="cal-days">
        {buildDays().map(cell=><button
          key={cell.ymd}
          type="button"
          className={["cal-day",!cell.inMonth?"muted-day":"",cell.ymd===todayYmd?"today":"",cell.ymd===parsedYmd?"selected":""].filter(Boolean).join(" ")}
          onClick={()=>selectDate(cell.ymd)}
        >{cell.day}</button>)}
      </div>
      {mode==="datetime"&&<div className="cal-time">
        <span>{zh?"时间":"Time"}</span>
        <div className="cal-time-selects">
          <select aria-label={zh?"小时":"Hour"} value={hour} onChange={e=>{
            const h=e.target.value;setHour(h);
            const base=parsedYmd||todayYmd;
            setVal(`${base}T${h}:${minute}`);
          }}>{Array.from({length:24},(_,i)=>padNum(i)).map(h=><option key={h} value={h}>{h}</option>)}</select>
          <span>:</span>
          <select aria-label={zh?"分钟":"Minute"} value={minute} onChange={e=>{
            const m=e.target.value;setMinute(m);
            const base=parsedYmd||todayYmd;
            setVal(`${base}T${hour}:${m}`);
          }}>{Array.from({length:60},(_,i)=>padNum(i)).map(m=><option key={m} value={m}>{m}</option>)}</select>
        </div>
      </div>}
      <div className="cal-foot">
        <div className="row" style={{gap:6}}>
          <button type="button" className="button sm" onClick={()=>selectDate(todayYmd,mode==="date")}>{zh?"今天":"Today"}</button>
          {!required&&<button type="button" className="button sm ghost" onClick={()=>{setVal("");setOpen(false);}}>{zh?"清除":"Clear"}</button>}
        </div>
        {mode==="datetime"&&<button type="button" className="button sm primary" onClick={()=>{
          if(!parsedYmd)setVal(`${todayYmd}T${hour}:${minute}`);
          setOpen(false);
        }}>{zh?"确定":"Done"}</button>}
      </div>
    </div>}
  </div>;
}

export function FileInput({name="photo",accept="image/jpeg,image/png,image/webp,image/heic",required=false,capture,multiple=false}:{
  name?:string;accept?:string;required?:boolean;capture?:"user"|"environment";multiple?:boolean;
}) {
  const zh=useIsChinese();
  const [fileNames,setFileNames]=useState<string[]>([]);
  const selectedName=fileNames.length>1
    ? (zh?`已选 ${fileNames.length} 张照片 (${fileNames.join(", ")})`:`${fileNames.length} files: ${fileNames.join(", ")}`)
    : (fileNames[0]??"");
  return <span className="file-picker">
    <span className="file-picker-btn">{zh?(multiple?"选择多张照片":"选择文件"):(multiple?"Choose photos":"Choose file")}</span>
    <span className="file-picker-name">{selectedName||(zh?"未选择文件":"No file chosen")}</span>
    <input
      type="file"
      name={name}
      accept={accept}
      capture={capture}
      multiple={multiple}
      required={required}
      onChange={e=>{
        setFileNames(Array.from(e.target.files??[],file=>file.name));
      }}
    />
  </span>;
}
export function useLoad(path:string|null,{clearOnDenied=false,refreshKey}:{clearOnDenied?:boolean;refreshKey?:number}={}) {
  const [result,setResult]=useState<{
    path:string;version:number;refreshKey?:number;loadedVersion?:number;data?:Row;error:string;errorCause?:unknown;interrupted?:boolean;denied?:boolean;
  }>();
  const [version,tick]=useState(0);
  useEffect(()=>{
    if(!path)return;
    let active=true;
    request(path).then(data=>{if(active)setResult({path,version,refreshKey,loadedVersion:version,data,error:""});}).catch(e=>{
      if(active)setResult(previous=>{
        const prior=previous?.path===path?previous:undefined;
        // A transport interruption can retain a verified draft, never a
        // denial or an HTTP response carrying a similarly named error code.
        const interrupted=e instanceof RequestError&&e.status===undefined&&e.code==="NETWORK_ERROR"
          &&!!prior?.data&&(!prior.error||prior.interrupted===true);
        // Failed refreshes cannot republish a previously denied object.
        const denied=(clearOnDenied&&prior?.denied===true)||
          (e instanceof RequestError&&[401,403,404].includes(e.status??0));
        return {path,version,refreshKey,loadedVersion:prior?.loadedVersion,data:denied&&clearOnDenied ? undefined : prior?.data,error:e.message,errorCause:e,interrupted,denied};
      });
    });
    return ()=>{active=false;};
  },[path,version,clearOnDenied,refreshKey]);
  const reload=useCallback(()=>tick(x=>x+1),[]);
  const current=result?.path===path?result:undefined;
  return {data:current?.data,error:current?.error??"",errorCause:current?.errorCause,reload,loadedVersion:current?.loadedVersion,refreshing:!!path&&(!current||current.version!==version||current.refreshKey!==refreshKey),
    interrupted:current?.interrupted===true,denied:current?.denied===true};
}
type ErrorCopy=(cause:unknown, context:{idempotent:boolean})=>string;
type VisibleFailure={cause:unknown;fallback:string};

const AccessDenialContext=createContext<((error:RequestError)=>void)|undefined>(undefined);
export function AccessDenialBoundary({onDenied,children}:{onDenied?:((error:RequestError)=>void);children:ReactNode}) {
  return <AccessDenialContext.Provider value={onDenied}>{children}</AccessDenialContext.Provider>;
}
export function useReportAccessDenial() {
  const notify=useContext(AccessDenialContext);
  return useCallback((cause:unknown)=>{
    if(cause instanceof RequestError && (cause.status===401||cause.status===403)) notify?.(cause);
  },[notify]);
}

export function Action({children,run,primary=false,disabled=false,sm=false,idempotent=false,onSettled,formatError}:{children:ReactNode;run:(key?:string)=>Promise<unknown>;primary?:boolean;disabled?:boolean;sm?:boolean;idempotent?:boolean;onSettled?:()=>void;formatError?:ErrorCopy}) {
  const [busy,set]=useState(false),[failure,err]=useState<VisibleFailure|null>(null);
  const reportDenied=useReportAccessDenial();
  const error=failure ? formatError?.(failure.cause,{idempotent})??failure.fallback : "";
  const inFlight=useRef(false),attempt=useRef<string|undefined>(undefined);
  const cls=["button",primary?"primary":"",sm?"sm":""].filter(Boolean).join(" ");
  return <span className="action-wrap" suppressHydrationWarning><button className={cls} type="button" suppressHydrationWarning disabled={busy||disabled} onClick={async()=>{
    if(inFlight.current||disabled)return;
    inFlight.current=true;set(true);err(null);
    if(idempotent)attempt.current??=crypto.randomUUID();
    try {await run(attempt.current);}catch(e){reportDenied(e);err({cause:e,fallback:e instanceof Error?e.message:"Failed"});}finally{inFlight.current=false;set(false);onSettled?.();}
  }}>{busy?"…":children}</button>{error&&<span className="notice error" role="alert">{error}</span>}</span>;
}
export function Form({
  children, run, label, inline=false, idempotent=false, disabled=false, submitDisabled=false, clearErrorKey=0,
  secondaryActions, formatError,
}: {
  children:ReactNode; run:(f:FormData,key?:string)=>Promise<unknown>; label:string; inline?:boolean;
  idempotent?:boolean; disabled?:boolean; submitDisabled?:boolean; clearErrorKey?:number;
  secondaryActions?:ReactNode; formatError?:ErrorCopy;
}) {
  const [busy,set]=useState(false),[failure,err]=useState<VisibleFailure|null>(null);
  const reportDenied=useReportAccessDenial();
  const error=failure ? formatError?.(failure.cause,{idempotent})??failure.fallback : "";
  useEffect(()=>err(null),[clearErrorKey]);
  const inFlight=useRef(false),attempt=useRef<{fingerprint:string;key:string}|null>(null);
  async function submit(e:FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if(inFlight.current||disabled||submitDisabled)return;
    const fields=new FormData(e.currentTarget);
    inFlight.current=true;
    set(true);err(null);
    try {
      if(idempotent) {
        const values=[];
        for(const [name,value] of fields) values.push([name,typeof value==="string"?value:
          {type:value.type,sha256:await sha256Hex(await value.arrayBuffer())}]);
        const fingerprint=JSON.stringify(values);
        if(attempt.current?.fingerprint!==fingerprint)attempt.current={fingerprint,key:crypto.randomUUID()};
      }
      await run(fields,idempotent?attempt.current?.key:undefined);
      attempt.current=null;
    } catch(e){reportDenied(e);err({cause:e,fallback:idempotent&&e instanceof RequestError&&e.code==="NETWORK_ERROR"
      ?"Connection lost. Your request may already be saved. Retry to check the same request.":e instanceof Error?e.message:"Failed"});}
    finally{inFlight.current=false;set(false);}
  }
  const submitButton=<button type="submit" className="button primary"
    disabled={busy||disabled||submitDisabled}>{busy?"…":label}</button>;
  return <form className={"form"+(inline?" inline-form":"")} onSubmit={submit}><fieldset disabled={busy||disabled} style={{display:"contents"}}>
    {children}
    {secondaryActions?<div className="form-actions">{secondaryActions}{submitButton}</div>:submitButton}
  </fieldset>
    {error&&<div className="notice error" role="alert">{error}</div>}</form>;
}
export function Field({label,name,type="text",value,required=true,min,max,step}:{label:string;name:string;type?:string;value?:string|number;required?:boolean;min?:number;max?:number;step?:number|string}) {
  const labelId=useId();
  if(type==="date"||type==="datetime-local") {
    return <div className="field-label">
      <span id={labelId}>{label}</span>
      <DateInput name={name} mode={type==="datetime-local"?"datetime":"date"} defaultValue={value!==undefined?String(value):""} required={required} ariaLabelledBy={labelId}/>
    </div>;
  }
  if(type==="file") {
    return <label>{label}<FileInput name={name} required={required}/></label>;
  }
  return <label>{label}<input name={name} type={type} defaultValue={value} required={required} min={min} max={max} step={step}/></label>;
}
export function Select({name,label,choices,required=true,value}:{name:string;label:string;choices:{id:string;label:string}[];required?:boolean;value?:string}) {
  const zh=useIsChinese();
  return <label>{label}<select name={name} required={required} defaultValue={value??""}>
    <option value="">{required?(zh?"— 请选择 —":"— Select —"):(zh?"— 全部 / 不限 —":"— Optional —")}</option>
    {choices.map(x=><option key={x.id} value={x.id}>{x.label}</option>)}
  </select></label>;
}
export function Photo({name="photo",label}:{name?:string;label?:string}) {
  const zh=useIsChinese();
  return <label>{label??(zh?"现场照片":"Photo evidence")}<FileInput name={name} accept="image/jpeg,image/png,image/webp,image/heic" capture="environment" required/></label>;
}
export function Panel({title,subtitle,badge,children,id}:{title:ReactNode;subtitle?:ReactNode;badge?:ReactNode;children:ReactNode;id?:string}) {
  return <section id={id} className="panel">
    {(title||subtitle||badge)&&<div className="card-head"><div><h2>{title}</h2>{subtitle&&<p>{subtitle}</p>}</div>{badge}</div>}
    {children}
  </section>;
}
export function Empty({children}:{children:ReactNode}) {return <p className="muted">{children}</p>;}
export function Tag({children,tone}:{children:ReactNode;tone?:"green"|"yellow"|"blue"|"red"|"gray"|"outline"}) {
  const raw=typeof children==="string"?children.toLowerCase():"";
  const auto=tone??(/active|available|confirmed|ready|published|completed|approved|paid|delivered|已启用|已完成|已发布|已通过|正常/.test(raw)?"green":
    /draft|awaiting|pending|processing|open|review|quoting|待|草稿|处理中/.test(raw)?"yellow":
    /inspecting|queued|stored|received|in progress|comparison|质检中|在库|已收货/.test(raw)?"blue":
    /quarantine|cancelled|cancel|hold|restricted|expired|error|failed|dispute|隔离|已取消|冻结|异常|驳回/.test(raw)?"red":undefined);
  return <span className={`tag${auto?" "+auto:""}`}>{children}</span>;
}
export function ErrorBlock({error}:{error:string}) {
  const zh=useIsChinese();
  const display = zh && (error === "This action requires staff permission." || error === "This action requires a different role.")
    ? "当前员工账号未分配执行该操作的岗位角色权限（按职责分离与最小权限控制拦截）。"
    : error;
  return <div className="notice error" role="alert">{display}</div>;
}
export function Tabs({links,path}:{links:[string,string][];path:string}) {return <nav className="tabs">{links.map(([to,label])=><Link aria-current={to===path?"page":undefined} href={to} key={to}>{label}</Link>)}</nav>;}
export function Table({headers,rows,empty}:{headers:string[];rows:ReactNode[][];empty?:string}) {
  if(!rows.length)return empty?<Empty>{empty}</Empty>:null;
  return <div className="table-wrap responsive-table" tabIndex={0}><table role="table"><thead><tr role="row">{headers.map((h,i)=><th scope="col" key={i}>{h}</th>)}</tr></thead>
    <tbody>{rows.map((r,i)=><tr key={i} role="row">{r.map((cell,n)=><td role="cell" key={n}>
      {headers[n]&&<span className="table-cell-label" aria-hidden="true">{headers[n]}</span>}{cell}
    </td>)}</tr>)}</tbody></table></div>;
}
export function NextAction({title,children}:{title:string;children:ReactNode}) {
  return <div className="notice"><h3>{title}</h3>{children}</div>;
}

export function CodeButton({code,onClick,title}:{code:ReactNode;onClick:()=>void;title?:string}) {
  return <button type="button" className="code-btn" title={title} onClick={onClick}>{code}</button>;
}

export function ModalDrawer({
  open,onClose,title,subtitle,centered=false,wide=false,compact=false,footer,children,
}:{
  open:boolean;onClose:()=>void;title:ReactNode;subtitle?:ReactNode;centered?:boolean;wide?:boolean;compact?:boolean;footer?:ReactNode;children:ReactNode;
}) {
  const zh=useIsChinese();
  const headingId=useId(),descriptionId=useId();
  const closeButton=useRef<HTMLButtonElement>(null);
  useEffect(()=>{
    if(!open)return;
    const previous=document.activeElement;
    closeButton.current?.focus({preventScroll:true});
    return ()=>{
      const target=previous instanceof HTMLElement&&previous!==document.body&&previous.isConnected
        ?previous:document.getElementById("main-content");
      target?.focus({preventScroll:true});
    };
  },[open]);
  useEffect(()=>{
    if(!open)return;
    const onKey=(e:KeyboardEvent)=>{if(e.key==="Escape")onClose();};
    document.addEventListener("keydown",onKey);
    return ()=>document.removeEventListener("keydown",onKey);
  },[open,onClose]);
  if(!open)return null;
  return <div className={"drawer-backdrop"+(centered?" centered":"")+(compact?" compact":"")} role="dialog" aria-modal="true"
    aria-labelledby={headingId} aria-describedby={subtitle?descriptionId:undefined}
    onMouseDown={e=>{if(e.target===e.currentTarget)onClose();}}>
    <div className={"drawer-panel"+(wide?" wide":"")} onKeyDown={event=>{
      if(event.key!=="Tab") return;
      const focusable=Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
        'a[href], button, input, select, textarea, summary, [tabindex="0"]',
      )).filter(element=>!element.matches(":disabled,[tabindex='-1']")&&element.getClientRects().length>0);
      const first=focusable[0],last=focusable.at(-1);
      if((event.shiftKey&&document.activeElement===first)||(!event.shiftKey&&document.activeElement===last)) {
        event.preventDefault();
        (event.shiftKey?last:first)?.focus();
      }
    }}>
      <div className="drawer-head">
        <div><h2 id={headingId}>{title}</h2>{subtitle&&<p id={descriptionId}>{subtitle}</p>}</div>
        <button type="button" className={compact?"button drawer-dismiss":"button sm"}
          aria-label={zh?"关闭":"Close"} ref={closeButton} onClick={onClose}>{compact?"×":zh?"关闭":"Close"}</button>
      </div>
      <div className="drawer-body">{children}</div>
      {footer&&<div className="drawer-foot">{footer}</div>}
    </div>
  </div>;
}

export type DefectAnnotation={x:number;y:number;w?:number;h?:number;label?:string};

export function MediaLightbox({
  ids,labels,annotations,initialIndex=0,onClose,
}:{
  ids:string[];labels?:string[];annotations?:DefectAnnotation[];initialIndex?:number;onClose:()=>void;
}) {
  const zh=useIsChinese();
  const [idx,setIdx]=useState(()=>Math.min(Math.max(0,initialIndex),Math.max(0,ids.length-1)));
  const [zoomed,setZoomed]=useState(false);
  const [showOverlay,setShowOverlay]=useState(true);
  const titleId=useId();
  const closeButton=useRef<HTMLButtonElement>(null);
  const [attempt,setAttempt]=useState(0);
  const [imageResult,setImageResult]=useState<{id:string;attempt:number;state:"loaded"|"failed"}>();
  useEffect(()=>{
    if(!ids.length)return;
    const previous=document.activeElement;
    closeButton.current?.focus({preventScroll:true});
    return ()=>{
      const target=previous instanceof HTMLElement&&previous!==document.body&&previous.isConnected
        ?previous:document.getElementById("main-content");
      target?.focus({preventScroll:true});
    };
  },[ids.length]);
  if(!ids.length)return null;
  const currentId=ids[idx]??ids[0];
  const currentLabel=labels?.[idx]??(zh?`证据照 ${idx+1}/${ids.length}`:`Photo ${idx+1} of ${ids.length}`);
  const activeAnns=annotations??[];
  const imageState=imageResult?.id===currentId&&imageResult.attempt===attempt?imageResult.state:"loading";
  return <div className="lightbox-backdrop" role="dialog" aria-modal="true" aria-labelledby={titleId}
    onKeyDown={event=>{
      if(event.key==="Escape") {event.preventDefault();event.stopPropagation();onClose();return;}
      if(event.key==="ArrowLeft"||event.key==="ArrowRight") {
        event.preventDefault();event.stopPropagation();closeButton.current?.focus({preventScroll:true});setZoomed(false);
        setIdx(i=>event.key==="ArrowLeft"?(i>0?i-1:ids.length-1):(i+1<ids.length?i+1:0));
      }
      if(event.key!=="Tab")return;
      const focusable=Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), a[href]'))
        .filter(element=>element.getClientRects().length>0);
      const first=focusable[0],last=focusable.at(-1);
      if((event.shiftKey&&document.activeElement===first)||(!event.shiftKey&&document.activeElement===last)) {
        event.preventDefault();(event.shiftKey?last:first)?.focus();
      }
    }} onMouseDown={e=>{if(e.target===e.currentTarget)onClose();}}>
    <div className="lightbox-bar">
      <div><strong id={titleId}>{currentLabel}</strong> <span className="muted" style={{color:"#cbd5e1"}}>({idx+1} / {ids.length})</span></div>
      <div className="actions">
        {activeAnns.length>0&&<button type="button" className="button sm" onClick={()=>setShowOverlay(v=>!v)}>
          {showOverlay?(zh?`隐藏瑕疵标注 (${activeAnns.length})`:`Hide markers (${activeAnns.length})`):(zh?`显示瑕疵标注 (${activeAnns.length})`:`Show markers (${activeAnns.length})`)}
        </button>}
        <button type="button" className="button sm" disabled={imageState!=="loaded"} onClick={()=>setZoomed(z=>!z)}>{zoomed?(zh?"适应窗口 (1x)":"Fit (1x)"):(zh?"放大查看 (2x)":"Zoom (2x)")}</button>
        <a className="button sm" href={`/api/v1/media/${currentId}`} target="_blank" rel="noreferrer">{zh?"新窗口原图":"Open original"}</a>
        <button type="button" className="button sm primary" ref={closeButton} onClick={onClose}>{zh?"关闭":"Close"}</button>
      </div>
    </div>
    <div className="lightbox-stage" onMouseDown={e=>{if(e.target===e.currentTarget)onClose();}}>
      <div>
        {imageState==="loading"&&<p role="status" style={{color:"inherit"}}>{zh?"正在读取证据图片…":"Loading evidence photo…"}</p>}
        {imageState==="failed"&&<div>
          <p role="alert" style={{color:"inherit"}}>{zh?"图片暂时无法读取，请重试。":"This photo could not be loaded. Please retry."}</p>
          <button type="button" className="button" onClick={()=>{
            closeButton.current?.focus({preventScroll:true});setZoomed(false);setAttempt(value=>value+1);
          }}>{zh?"重试图片":"Retry photo"}</button>
        </div>}
        <div style={{position:"relative",display:"inline-block"}} aria-busy={imageState==="loading"}>
        <img
          key={currentId+":"+attempt}
          className={"lightbox-img"+(zoomed?" zoomed":"")}
          src={`/api/v1/media/${currentId}${attempt?"?reload="+attempt:""}`}
          alt={currentLabel}
          style={{display:imageState==="failed"?"none":undefined,visibility:imageState==="loaded"?"visible":"hidden"}}
          onLoad={()=>setImageResult({id:currentId,attempt,state:"loaded"})}
          onError={()=>setImageResult({id:currentId,attempt,state:"failed"})}
          onClick={()=>setZoomed(z=>!z)}
        />
        {imageState==="loaded"&&showOverlay&&activeAnns.map((ann,aIdx)=><div
          key={aIdx}
          style={{
            position:"absolute",
            left:`${Math.max(2,Math.min(96,ann.x))}%`,
            top:`${Math.max(2,Math.min(96,ann.y))}%`,
            width:`${ann.w??14}%`,
            height:`${ann.h??14}%`,
            transform:"translate(-50%, -50%)",
            border:"2.5px solid #ef4444",
            borderRadius:6,
            backgroundColor:"rgba(239,68,68,0.14)",
            pointerEvents:"none",
            boxShadow:"0 0 0 2px rgba(255,255,255,0.85)",
          }}
        >
          <span style={{
            position:"absolute",
            top:-22,
            left:0,
            background:"#ef4444",
            color:"#fff",
            fontSize:11,
            fontWeight:700,
            padding:"1px 6px",
            borderRadius:4,
            whiteSpace:"nowrap",
          }}>
            #{aIdx+1} {ann.label||"Defect"}
          </span>
        </div>)}
        </div>
      </div>
    </div>
    <div className="lightbox-bar">
      <div className="actions">
        {ids.length>1&&<>
          <button type="button" className="button sm" onClick={()=>{setZoomed(false);setIdx(i=>(i>0?i-1:ids.length-1));}}>{zh?"← 上一张":"← Previous"}</button>
          <button type="button" className="button sm" onClick={()=>{setZoomed(false);setIdx(i=>(i+1<ids.length?i+1:0));}}>{zh?"下一张 →":"Next →"}</button>
        </>}
      </div>
      <span style={{fontSize:12,color:"#cbd5e1"}}>{zh?"提示：原图已无损保留；点击图片可切换缩放，支持键盘 ← → 与 Esc":"Tip: Original photo is preserved untouched; click image to zoom"}</span>
    </div>
  </div>;
}

export function MediaButton({
  ids,labels,annotations,label,sm=true,
}:{
  ids:string[];labels?:string[];annotations?:DefectAnnotation[];label?:ReactNode;sm?:boolean;
}) {
  const zh=useIsChinese();
  const [openIdx,setOpenIdx]=useState<number|null>(null);
  if(!ids?.length)return null;
  const annSuffix=annotations?.length?(zh?` · ${annotations.length}处标注`:` · ${annotations.length} marker(s)`):"";
  const defaultLabel=(ids.length===1?(zh?"查看照片":"View photo"):(zh?`查看照片 (${ids.length})`:`Photos (${ids.length})`))+annSuffix;
  return <>
    <button type="button" className={"button"+(sm?" sm":"")} onClick={()=>setOpenIdx(0)}>{label??defaultLabel}</button>
    {openIdx!==null&&<MediaLightbox ids={ids} labels={labels} annotations={annotations} initialIndex={openIdx} onClose={()=>setOpenIdx(null)}/>}
  </>;
}

export function DefectAnnotator({
  mediaId,annotations,onChange,
}:{
  mediaId:string;annotations:DefectAnnotation[];onChange:(next:DefectAnnotation[])=>void;
}) {
  const zh=useIsChinese();
  const [labelInput,setLabelInput]=useState("Seam / surface issue");
  const [boxSize,setBoxSize]=useState(16);
  return <div style={{marginTop:8,padding:10,border:"1px solid #cbd5e1",borderRadius:8,background:"#f8fafc"}}>
    <div className="row" style={{justifyContent:"space-between",marginBottom:6,flexWrap:"wrap",gap:8}}>
      <small><strong>{zh?"无损瑕疵位置圈注（点击下方原图添加红框，原图文件保持 100% 原始字节不修改）":"Mark a defect. Select the location on the image to add a red box without changing the original file."}</strong></small>
      <div className="actions">
        <input
          type="text"
          value={labelInput}
          onChange={e=>setLabelInput(e.target.value)}
          placeholder={zh?"英文瑕疵部位描述 (如 Collar stain)":"Describe the defect in English (e.g. Collar stain)"}
          style={{width:210,padding:"3px 8px",fontSize:12}}
        />
        <select value={boxSize} onChange={e=>setBoxSize(Number(e.target.value))} style={{padding:"3px 6px",fontSize:12}}>
          <option value={12}>{zh?"小框":"Small box"} (12%)</option>
          <option value={16}>{zh?"中框":"Medium box"} (16%)</option>
          <option value={24}>{zh?"大框":"Large box"} (24%)</option>
        </select>
        {annotations.length>0&&<button type="button" className="button sm" onClick={()=>onChange([])}>{zh?"清空标注":"Clear marks"} ({annotations.length})</button>}
      </div>
    </div>
    <div
      style={{position:"relative",display:"inline-block",maxWidth:360,cursor:"crosshair",border:"1px solid #94a3b8",borderRadius:6,overflow:"hidden"}}
      onClick={e=>{
        const rect=e.currentTarget.getBoundingClientRect();
        if(!rect.width||!rect.height) return;
        const x=Math.round(((e.clientX-rect.left)/rect.width)*1000)/10;
        const y=Math.round(((e.clientY-rect.top)/rect.height)*1000)/10;
        onChange([...annotations,{x,y,w:boxSize,h:boxSize,label:labelInput.trim()||"Observed issue"}]);
      }}
    >
      <img src={`/api/v1/media/${mediaId}`} alt={zh?"瑕疵位置标注图":"Defect annotation canvas"} style={{display:"block",maxWidth:"100%",height:"auto"}}/>
      {annotations.map((ann,idx)=><div
        key={idx}
        style={{
          position:"absolute",
          left:`${ann.x}%`,
          top:`${ann.y}%`,
          width:`${ann.w??16}%`,
          height:`${ann.h??16}%`,
          transform:"translate(-50%, -50%)",
          border:"2px solid #ef4444",
          borderRadius:4,
          backgroundColor:"rgba(239,68,68,0.18)",
          pointerEvents:"none",
        }}
      >
        <span style={{position:"absolute",top:-18,left:0,background:"#ef4444",color:"#fff",fontSize:10,padding:"0 4px",borderRadius:3,whiteSpace:"nowrap"}}>
          #{idx+1} {ann.label||(zh?"瑕疵":"Issue")}
        </span>
      </div>)}
    </div>
  </div>;
}

export type StaffObjectTarget={kind:"tracking"|"package"|"item"|"batch";ref:string};

export function StaffObjectDrawer({
  target,onClose,onNavigateTarget,actor,
}:{
  target:StaffObjectTarget|null;onClose:()=>void;onNavigateTarget?:(next:StaffObjectTarget)=>void;actor?:Row;
}) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const [current,setCurrent]=useState<StaffObjectTarget|null>(target);
  const [itemPage,setItemPage]=useState(1);
  useEffect(()=>{setCurrent(target);setItemPage(1);},[target?.kind,target?.ref]);
  const switchTo=(next:StaffObjectTarget)=>{
    setCurrent(next);
    setItemPage(1);
    onNavigateTarget?.(next);
  };
  const me=useLoad(current&&!actor?"/me":null);
  const roles:string[]=actor?.roles??me.data?.actor?.roles??[];
  const canIntake=roles.some(r=>["receiver","warehouse_admin","super_admin"].includes(r));
  const canAdminOrders=roles.some(r=>["support","super_admin"].includes(r));
  const canLogistics=roles.some(r=>["support","super_admin"].includes(r));
  const canDispatch=roles.some(r=>["warehouse_admin","super_admin"].includes(r));
  const path=current?`/staff/object-summary?kind=${encodeURIComponent(current.kind)}&ref=${encodeURIComponent(current.ref)}`:null;
  const view=useLoad(path);
  if(!current)return null;
  const exact=current.kind==="tracking"&&current.ref.startsWith("tracker:");
  const d=exact&&(view.refreshing||view.error||current.ref!==target?.ref)?undefined:view.data;
  const titleMap={
    tracking:copy(`物流单号速览 · ${exact?d?.tracker?.tracking_norm??"本单运单":current.ref}`, `Tracking Summary · ${exact?d?.tracker?.tracking_norm??"Waybill":current.ref}`),
    package:copy(`包裹详情速览 · ${current.ref}`, `Parcel Summary · ${current.ref}`),
    item:copy(`库内实物速览 · ${current.ref}`, `Warehouse Item Summary · ${current.ref}`),
    batch:copy(`出库批次速览 · #${current.ref.slice(0,8)}`, `Dispatch Batch · #${current.ref.slice(0,8)}`),
  };
  return <ModalDrawer
    open={Boolean(current)}
    onClose={onClose}
    wide={current.kind==="package"||current.kind==="batch"}
    title={titleMap[current.kind]}
    subtitle={copy("点击关联单号可在当前抽屉内直接穿透查看上下游对象", "Click any linked reference to inspect upstream/downstream objects in this drawer")}
    footer={<div className="actions">
      {current.kind==="tracking"&&canLogistics&&<Link className="button sm" href="/admin/logistics" onClick={onClose}>{copy("前往物流监控台 →", "Open Logistics Desk →")}</Link>}
      {current.kind==="package"&&canIntake&&d?.parcel?.code&&<Link className="button sm" href={`/wh/packages/${d.parcel.code}`} onClick={onClose}>{copy("打开完整包裹工作台 →", "Open Parcel Desk →")}</Link>}
      {current.kind==="item"&&canIntake&&d?.item?.code&&<Link className="button sm" href={`/wh/samples/${d.item.code}`} onClick={onClose}>{copy("打开完整样品工作台 →", "Open Item Desk →")}</Link>}
      {current.kind==="batch"&&canDispatch&&d?.batch?.id&&<Link className="button sm" href={`/wh/dispatch/${d.batch.id}`} onClick={onClose}>{copy("打开完整出库作业页 →", "Open Dispatch Desk →")}</Link>}
    </div>}
  >
    {view.error&&<ErrorBlock error={view.error}/>}
    {!d&&!view.error&&<Empty>{copy("正在加载关联详情…", "Loading linked details…")}</Empty>}
    {d?.kind==="tracking"&&(()=>{
      const t=d.tracker;
      const evs=Array.isArray(t.events_zh)?t.events_zh:[];
      return <>
        <div className="panel" style={{margin:0}}>
          <div className="row">
            <div><strong className="code">{t.tracking_norm}</strong> <span className="muted">({t.carrier_code??copy("承运商待识别", "Carrier pending")})</span></div>
            <div className="actions"><Tag>{t.direction==="inbound"?copy("入仓运单", "Inbound"):copy("出库运单", "Outbound")}</Tag><Tag>{t.transport_state}</Tag><Tag tone="outline">{t.sync_state}</Tag></div>
          </div>
          <div className="grid cols2" style={{marginTop:10}}>
            <div><small className="muted">{copy("客户专属码", "Receiving Code")}</small><div><strong>{t.receiving_code??copy("未绑定客户", "Unassigned")}</strong></div></div>
            <div><small className="muted">{copy("最近同步 / 最新节点", "Last Sync / Event")}</small><div>{stamp(t.last_success_at??t.latest_event_at,true)}</div></div>
            <div><small className="muted">{copy("关联包裹", "Linked Parcel")}</small><div>{t.package_code?<CodeButton code={t.package_code} onClick={()=>switchTo({kind:"package",ref:t.package_code})}/>:copy("尚未登记实收", "Not yet checked in")}</div></div>
            <div><small className="muted">{copy("关联订单 / 出库批次", "Linked Orders / Batch")}</small><div className="actions">
              {(t.order_numbers??[]).map((no:string)=>canAdminOrders?<Link key={no} className="code-btn" href={`/admin/orders/${no}`} onClick={onClose}>{no}</Link>:<span key={no} className="code">{no}</span>)}
              {t.batch_id&&<CodeButton code={copy(`批次 #${String(t.batch_id).slice(0,8)}`, `Batch #${String(t.batch_id).slice(0,8)}`)} onClick={()=>switchTo({kind:"batch",ref:t.batch_id})}/>}
              {!(t.order_numbers?.length)&&!t.batch_id&&<span className="muted">—</span>}
            </div></div>
          </div>
          {t.media_ids?.length>0&&<div className="actions" style={{marginTop:10}}>
            <MediaButton ids={t.media_ids} label={copy(`查看实收/交接照片 (${t.media_ids.length})`, `View check-in/handover photos (${t.media_ids.length})`)}/>
          </div>}
        </div>
        <div className="panel" style={{margin:0}}>
          <div className="row"><h3>{copy("中文原始物流轨迹", "Raw Carrier Tracking Events")}</h3><span className="muted">{copy("英文已发布节点：", "Published EN events: ")}{t.published_en_count??0}/{t.event_count??evs.length}</span></div>
          {evs.length?<ul className="timeline" style={{marginTop:10}}>
            {evs.map((e:Row,idx:number)=><li key={idx}>
              <div><strong>{e.status||e.stage||copy("轨迹更新", "Event update")}</strong> <span className="muted">{e.location??""}</span></div>
              <div>{e.description||e.context||e.text||"—"}</div>
              <small className="muted">{e.time||e.at||stamp(e.timestamp,true)}</small>
            </li>)}
          </ul>:<Empty>{copy("暂无承运商轨迹快照（待首次同步或承运商揽收）。", "No carrier tracking events yet.")}</Empty>}
        </div>
      </>;
    })()}
    {d?.kind==="package"&&(()=>{
      const p=d.parcel;
      return <>
        <div className="panel" style={{margin:0}}>
          <div className="row">
            <div><strong className="code">{p.code}</strong> <span className="muted">{copy("客户码：", "Customer code: ")}{p.receiving_code??copy("未识别", "Unmatched")}</span></div>
            <Tag>{p.state}</Tag>
          </div>
          <div className="grid cols2" style={{marginTop:10}}>
            <div><small className="muted">{copy("来源物流单号", "Source Tracking")}</small><div>{p.tracking_norm?<CodeButton code={p.tracking_norm} onClick={()=>switchTo({kind:"tracking",ref:p.tracking_norm})}/>:"—"}</div></div>
            <div><small className="muted">{copy("实收时间 / 重量", "Received / Weight")}</small><div>{stamp(p.received_at,true)} · {p.weight_g?`${p.weight_g} g`:copy("未称重", "Unweighed")}</div></div>
            <div><small className="muted">{copy("当前库位 / 拆包件数", "Location / Items")}</small><div>{p.location_code??"—"} · {copy(`${p.received_quantity??0} 件`, `${p.received_quantity??0} unit(s)`)}</div></div>
            <div><small className="muted">{copy("关联订单", "Linked Orders")}</small><div className="actions">
              {(p.order_numbers??[]).length?(p.order_numbers as string[]).map(no=>canAdminOrders?<Link key={no} className="code-btn" href={`/admin/orders/${no}`} onClick={onClose}>{no}</Link>:<span key={no} className="code">{no}</span>):"—"}
            </div></div>
          </div>
          {p.media_ids?.length>0&&<div className="actions" style={{marginTop:10}}>
            <MediaButton ids={p.media_ids} label={copy(`查看外箱/拆包照片 (${p.media_ids.length})`, `View parcel/unboxing photos (${p.media_ids.length})`)}/>
          </div>}
        </div>
        <div className="panel" style={{margin:0}}>
          {(()=>{
            const allPkgItems:Row[]=d.items??[];
            const totalPages=Math.max(1,Math.ceil(allPkgItems.length/10));
            const curPage=Math.min(itemPage,totalPages);
            const slice=allPkgItems.slice((curPage-1)*10,curPage*10);
            return <>
              <div className="row" style={{marginBottom:8}}>
                <h3 style={{margin:0}}>{copy(`包裹内拆出实物 (${allPkgItems.length})`, `Unboxed Items (${allPkgItems.length})`)}</h3>
                {totalPages>1&&<div className="actions">
                  <button type="button" className="button sm" disabled={curPage<=1} onClick={()=>setItemPage(curPage-1)}>{copy("上一页", "Prev")}</button>
                  <span className="small muted">{copy(`第 ${curPage} / ${totalPages} 页`, `Page ${curPage} / ${totalPages}`)}</span>
                  <button type="button" className="button sm" disabled={curPage>=totalPages} onClick={()=>setItemPage(curPage+1)}>{copy("下一页", "Next")}</button>
                </div>}
              </div>
              <Table
                headers={[copy("实物编码", "Item Code"), copy("订单", "Order"), copy("保管与核身状态", "Custody & ID"), copy("库位", "Bin")]}
                rows={slice.map((it:Row)=>{
                  const custody = it.custody_state === "disposed" ? copy("已特殊处置", "Disposed") : it.custody_state === "outbound" ? copy("已出库交接", "Shipped") : it.custody_state === "stored" ? copy("在库保管", "Stored") : copy("已实收暂存", "Checked in");
                  const identity = it.custody_state === "disposed" && it.identity_state === "pending"
                    ? copy("逾期免核身", "Overdue (ID skipped)")
                    : it.custody_state === "outbound" && it.identity_state === "pending"
                      ? copy("未绑单退回", "Returned unlinked")
                      : it.identity_state === "identified"
                        ? copy("已核身", "Identified")
                        : it.identity_state === "quarantined"
                          ? copy("隔离管控", "Quarantined")
                          : copy("待 SKU 核身", "Pending SKU ID");
                  return [
                    <CodeButton key={it.id} code={it.code} onClick={()=>switchTo({kind:"item",ref:it.code})}/>,
                    it.order_no?(canAdminOrders?<Link className="code-btn" href={`/admin/orders/${it.order_no}`} onClick={onClose}>{it.order_no}</Link>:<span className="code">{it.order_no}</span>):copy("未绑单", "Unlinked"),
                    <div key="st" className="actions"><Tag>{custody}</Tag><Tag tone="outline">{identity}</Tag></div>,
                    it.location??"—",
                  ];
                })}
                empty={copy("该包裹尚未拆包生成逐件条码。", "No individual item barcodes generated yet.")}
              />
            </>;
          })()}
        </div>
      </>;
    })()}
    {d?.kind==="item"&&(()=>{
      const it=d.item;
      const custodyLabel = it.custody_state === "disposed" ? copy("已特殊处置归档", "Disposed & archived") : it.custody_state === "outbound" ? copy("已出库交接", "Shipped / handed over") : it.custody_state === "stored" ? copy("在库保管中", "In storage") : copy("已实收暂存", "Checked in");
      const identityLabel = it.custody_state === "disposed" && it.identity_state === "pending"
        ? copy("逾期/无主直接处置（免 SKU 核身）", "Overdue/unclaimed disposal (SKU ID skipped)")
        : it.custody_state === "outbound" && it.identity_state === "pending"
          ? copy("未绑单原样退回/出库（免 SKU 核身）", "Returned unlinked (SKU ID skipped)")
          : it.identity_state === "identified"
            ? copy("已完成 SKU 核身", "SKU identified")
            : it.identity_state === "quarantined"
              ? copy("违禁/异常隔离", "Quarantined")
              : copy("待 SKU 核身", "Pending SKU ID");
      return <>
        <div className="panel" style={{margin:0}}>
          <div className="row">
            <div><strong className="code">{it.code}</strong> <span className="muted">({it.receiving_code??copy("未绑定客户", "Unassigned")})</span></div>
            <div className="actions"><Tag>{custodyLabel}</Tag><Tag tone="outline">{identityLabel}</Tag></div>
          </div>
          <div className="grid cols2" style={{marginTop:10}}>
            <div><small className="muted">{copy("来源包裹 / 入仓运单", "Source Parcel / Tracking")}</small><div className="actions">
              {it.package_code&&<CodeButton code={it.package_code} onClick={()=>switchTo({kind:"package",ref:it.package_code})}/>}
              {it.inbound_tracking_norm&&<CodeButton code={it.inbound_tracking_norm} onClick={()=>switchTo({kind:"tracking",ref:it.inbound_tracking_norm})}/>}
            </div></div>
            <div><small className="muted">{copy("当前库位 / 免费保管至", "Bin / Free Storage Until")}</small><div>{it.location??copy("已出库/无库位", "Outbound / none")} · {stamp(it.storage_until,true)}</div></div>
            <div><small className="muted">{copy("绑定质检单", "Assigned Order")}</small><div>{it.order_no?(canAdminOrders?<Link className="code-btn" href={`/admin/orders/${it.order_no}`} onClick={onClose}>{it.order_no} (#{it.expected_position??"-"})</Link>:<span className="code">{it.order_no} (#{it.expected_position??"-"})</span>):copy("未委托实物", "Uncommissioned")}</div></div>
            <div><small className="muted">{copy("当前处置 / 出库批次", "Disposition / Dispatch Batch")}</small><div className="actions">
              {it.active_disposition?<Tag>{it.active_disposition.action} · {it.active_disposition.state}</Tag>:<span className="muted">{copy("无进行中处置", "None active")}</span>}
              {it.active_batch_id&&<CodeButton code={copy(`批次 #${String(it.active_batch_id).slice(0,8)}`, `Batch #${String(it.active_batch_id).slice(0,8)}`)} onClick={()=>switchTo({kind:"batch",ref:it.active_batch_id})}/>}
            </div></div>
          </div>
          {it.media_ids?.length>0&&<div className="actions" style={{marginTop:10}}>
            <MediaButton ids={it.media_ids} label={copy(`查看实物标签/证据照 (${it.media_ids.length})`, `View item label/evidence photos (${it.media_ids.length})`)}/>
          </div>}
        </div>
        <div className="panel" style={{margin:0}}>
          <h3>{copy("库位流转记录", "Bin Movement Log")}</h3>
          <Table
            headers={[copy("时间", "Time"), copy("动作", "Action"), copy("原库位", "From Bin"), copy("目标库位", "To Bin")]}
            rows={(d.events??[]).map((ev:Row)=>[stamp(ev.created_at,true),ev.action,ev.from_location??"—",ev.to_location??"—"])}
            empty={copy("暂无库位移动记录。", "No bin movements recorded.")}
          />
        </div>
      </>;
    })()}
    {d?.kind==="batch"&&(()=>{
      const b=d.batch;
      const dest=b.destination_snapshot??{};
      return <>
        <div className="panel" style={{margin:0}}>
          <div className="row">
            <div><strong className="code">{copy(`批次 #${String(b.id).slice(0,8)}`, `Batch #${String(b.id).slice(0,8)}`)}</strong> <span className="muted">({b.receiving_code??"—"})</span></div>
            <div className="actions"><Tag>{b.action}</Tag><Tag>{b.state}</Tag></div>
          </div>
          <div className="grid cols2" style={{marginTop:10}}>
            <div><small className="muted">{copy("收件人 / 电话", "Recipient / Phone")}</small><div>{dest.recipient??"—"} · {dest.phone??"—"}</div></div>
            <div><small className="muted">{copy("最新运费报价", "Latest Shipping Quote")}</small><div>{b.financial_restricted?copy("仅财务/超管可见", "Finance / Super Admin only"):b.amount_cents!=null?`${usd(b.amount_cents)} (${copy("至", "until")} ${stamp(b.expires_at,true)})`:copy("待称重报价", "Awaiting weigh & quote")}</div></div>
            <div style={{gridColumn:"1 / -1"}}><small className="muted">{copy("收件地址", "Shipping Address")}</small><div>{dest.address??"—"} {dest.member_code?`(${copy("进仓码", "Member code")}: ${dest.member_code})`:""}</div></div>
          </div>
          <div className="actions" style={{marginTop:10}}>
            <small className="muted">{copy("批次内实物：", "Items in batch: ")}</small>
            {(b.items??[]).map((it:Row)=><CodeButton key={it.id} code={it.code} onClick={()=>switchTo({kind:"item",ref:it.code})}/>)}
          </div>
        </div>
        <div className="panel" style={{margin:0}}>
          <h3>{copy(`拆包运单与出库交接 (${(d.shipments??[]).length})`, `Shipments & Outbound Handover (${(d.shipments??[]).length})`)}</h3>
          <Table
            headers={[copy("运单号", "Tracking"), copy("承运商", "Carrier"), copy("重量", "Weight"), copy("状态", "State"), copy("交接时间", "Handover Time")]}
            rows={(d.shipments??[]).map((s:Row)=>[
              s.tracking_norm?<CodeButton key={s.id} code={s.tracking_norm} onClick={()=>switchTo({kind:"tracking",ref:s.tracking_norm})}/>:copy("待填单交接", "Pending waybill"),
              s.carrier_code??"—",
              s.weight_g?`${s.weight_g} g`:"—",
              <Tag key="st">{s.state}</Tag>,
              stamp(s.shipped_at,true),
            ])}
            empty={copy("尚未打包生成出库运单。", "No outbound shipments created yet.")}
          />
        </div>
      </>;
    })()}
  </ModalDrawer>;
}
