"use client";

import { useState } from "react";
import { text } from "../../ui";
import styles from "./setup.module.css";

export type Local = (zh: string, en: string) => string;
export const entityType = (value:string, l:Local) => value === "individual_operator" ? l("个人经营者","Individual operator")
  : value === "sole_proprietor" ? l("个体经营主体","Sole proprietor") : l("公司","Company");

export function EntityFields({l}:{l:Local}) {
  const [type,setType]=useState("individual_operator");
  return <>
    <div className={styles.pair}>
      <label>{l("主体类型","Operator type")}
        <select name="entity_type" value={type} onChange={e=>setType(e.target.value)}>
          {["individual_operator","sole_proprietor","company"].map(v=><option value={v} key={v}>{entityType(v,l)}</option>)}
        </select>
      </label>
      <label>{l("主体简称代码","Operator code")}<input name="entity_code" placeholder="HK-OPS" autoCapitalize="characters" pattern="[A-Za-z0-9_\-]{2,40}" maxLength={40} required/></label>
    </div>
    <div className={styles.pair}>
      <label>{l("对外经营名称","Trading name")}<input name="public_trade_name" required minLength={2} maxLength={160}/></label>
      <label>{type==="company"?l("公司法定名称","Registered company name"):l("经营者法定姓名","Legal name of operator")}
        <input name="legal_name" required minLength={2} maxLength={200}/></label>
    </div>
    <div className={styles.pair}>
      <label>{l("经营所在地","Jurisdiction")}<input name="jurisdiction" required minLength={2} maxLength={80}/></label>
      {type==="company"?<label>{l("公司注册或商业登记号","Company registration number")}<input name="registration_no" required maxLength={120}/></label>
        :<label>{l("登记号（若有）","Registration number, if held")}<input name="registration_no" maxLength={120}/></label>}
    </div>
    <label>{l("业务联系邮箱","Business contact email")}<input name="contact_email" type="email" required maxLength={254}/></label>
    <label>{l("经营联系地址","Business contact address")}<textarea rows={2} name="service_address" required minLength={4} maxLength={400}/></label>
  </>;
}

export function readEntity(f:FormData) {
  return Object.fromEntries(["entity_code","entity_type","public_trade_name","legal_name","jurisdiction","registration_no","contact_email","service_address"]
    .map(name=>[name,text(f,name).trim()]));
}
