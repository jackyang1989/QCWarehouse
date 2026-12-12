"use client";

import { useState } from "react";
import { operationNoteLimit } from "../packages/core/order-note-limits";
import { Form, Panel, request, useWorkspaceStamp, text, type Row } from "./ui";
import { useLocale } from "./locale-context";

const labels:Record<string,[string,string]>={
  order_handoff_note:["订单交接","Order handover"],
  task_handoff_note:["质检任务交接","Inspection handover"],
  customer_instruction_confirmed:["客服确认的客户补充说明","Customer instructions confirmed by support"],
  hold_order:["暂停订单","Order placed on hold"],
  resume_order:["恢复订单","Order resumed"],
  extend_order_arrival:["延长收货期限","Arrival deadline extended"],
  pack_shipment:["装箱备注","Packing notes"],
  handover:["出库交接备注","Dispatch handover"],
};

export function OperationNoteList({notes}:{notes:Row[]}) {
  const zh=useLocale().locale==="zh-CN";
  const stamp=useWorkspaceStamp();
  return notes.length?<ol className="timeline" aria-label={zh?"最近操作备注":"Recent operation notes"}>
      {notes.map(note=><li key={note.id}>
        <div className="row between flexwrap"><strong>{labels[note.action]?.[zh?0:1]??(zh?"操作备注":"Operation note")}</strong>
          <small className="muted">{note.display_name??(zh?"员工":"Staff")} · {stamp(note.at)}</small></div>
        <p style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{note.body}</p>
      </li>)}
    </ol>:<p className="muted">{zh?"暂无操作备注。":"No operation notes yet."}</p>;
}

export function OperationNotes({notes,writePath,reload}:{notes:Row[];writePath?:string;reload:()=>void}) {
  const zh=useLocale().locale==="zh-CN";
  const [saved,setSaved]=useState(0);
  return <Panel title={zh?"操作备注与交接":"Notes and handover"} subtitle={zh?"仅授权员工可见。追加记录会保留记录人和时间。":"Only authorized staff can view these notes. Each entry keeps its author and time."}>
    <OperationNoteList notes={notes}/>
    {notes.filter(note=>note.action!=="customer_instruction_confirmed").length===50&&<p className="muted small">{zh?"显示最近 50 条操作记录及全部已确认的客户补充说明。":"Showing the last 50 entries and all confirmed customer instructions."}</p>}
    {writePath&&<Form key={saved} label={zh?"追加操作备注":"Add note"} idempotent run={async(fields,key)=>{
      await request(writePath,"POST",{body:text(fields,"body")},key);
      setSaved(count=>count+1);
      reload();
    }}>
      <label>{zh?"交接内容（追加时必填）":"Handover notes (required)"}
        <textarea name="body" required minLength={2} maxLength={operationNoteLimit}/>
      </label>
    </Form>}
    {saved>0&&<p role="status" className="notice">{zh?"操作备注已保存。":"Note saved."}</p>}
  </Panel>;
}
