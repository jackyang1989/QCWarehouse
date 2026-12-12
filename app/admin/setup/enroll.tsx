"use client";

import Link from "next/link";
import { useState } from "react";
import { Brand } from "../../chrome";
import { authenticatorKey } from "../../authenticator-key";
import { Form, RequestError, request, text } from "../../ui";
import { EntityFields, readEntity } from "./entity";
import styles from "./setup.module.css";

type Entry = { stage:"begin"|"complete"; expires:string|null } | null;
export function OwnerEnrollment({initialEnglish,entry}:{initialEnglish:boolean;entry:Entry}) {
  const [english,setEnglish]=useState(initialEnglish);
  const [step,setStep]=useState<"begin"|"complete"|"done"|"closed">(entry?.stage??"closed");
  const [expires,setExpires]=useState(entry?.expires);
  const [secret,setSecret]=useState("");
  const [codes,setCodes]=useState<string[]>([]);
  const [saved,setSaved]=useState(false);
  const l = (zh:string,en:string) => english?en:zh;
  const login = <Link className="button primary" href="/staff/login?next=%2Fadmin%2Fsetup">{l("使用员工账号登录","Staff sign-in")}</Link>;
  async function submit(payload:object) {
    try {
      return await request("/staff/admin/bootstrap","POST",payload);
    } catch (err) {
      const code = err instanceof RequestError ? err.code : "";
      if (code==="OWNER_BOOTSTRAP_CLOSED" || code==="CSRF_INVALID") {
        setSecret(""); setStep("closed"); return;
      }
      if (code==="INVALID_TOTP_CODE") throw new Error(l("动态码不正确。请核对验证器的时间和账号，连续五次失败将关闭本次授权。","Check your authenticator account and time. Five failures close this enrollment."));
      if (code==="NETWORK_ERROR") throw new Error(l("连接中断。请刷新本页核对进度，已设立管理员时请直接登录。","Connection interrupted. Reload to check progress. If the account already exists, sign in."));
      throw new Error(step==="begin" ? l("授权或工作邮箱不匹配，请核实运维人员交付的最新凭证。","Check the assigned email and the latest installation credential.")
        : l("请检查姓名、密码和主体资料。公司必须提供有效登记号。","Check your name, password and business details. Companies require a registration number."));
    }
  }

  return <main className={styles.outer} lang={english?"en":"zh-CN"}>
    <header className={styles.top}><Brand locale={english?"en-US":"zh-CN"}/>
      <button type="button" className="button sm" onClick={()=>setEnglish(!english)}>{english?"简体中文":"English"}</button>
    </header>
    <div className={styles.frame}>
      <aside className={styles.side}>
        <h1>{l("开业准备","Opening setup")}</h1>
        <p>{l("设置首位管理员，核实经营主体，再逐项检查服务和收款条件。","Set up your first administrator, confirm the business operator and review service and payment requirements.")}</p>
        {step!=="closed" && <ol className={styles.steps}>
          {[[ "begin", l("核验授权","Verify authority") ],[ "complete", l("保护账号","Secure account") ],[ "done", l("保存恢复码","Save recovery codes") ]].map(([key,label],index)=>
            <li key={key} aria-current={key===step?"step":undefined}><b>{index+1}</b>{label}</li>)}
        </ol>}
      </aside>
      <section className={styles.body}>
        {step==="closed" && <>
          <h2>{l("请使用授权账号","Authorized access only")}</h2>
          <p>{l("已有管理员请登录后继续设置。若是新部署，且尚未取得有效授权或已更换浏览器，请联系负责安装的运维人员。","Sign in to resume setup. For a new installation without a valid authorization, or if you changed browsers, contact your deployment administrator.")}</p>
          {login}
        </>}
        {step==="begin" && <>
          <h2>{l("验证安装授权","Verify installation authorization")}</h2>
          <p>{l("仅限通过受控渠道取得本次授权的指定负责人。凭证仅可使用一次，请先准备好动态验证器。","Only the designated recipient can use this single-use credential. Have an authenticator app ready.")}</p>
          <Form key="start" label={l("验证并继续","Verify and continue")} run={async f=>{
            const result=await submit({action:"begin",email:text(f,"email").trim(),credential:text(f,"credential").trim()});
            if (!result) return;
            setSecret(authenticatorKey(result.totp_secret_hex)); setExpires(result.expires); setStep("complete");
          }}>
            <label>{l("已核实的工作邮箱","Verified work email")}<input type="email" name="email" required maxLength={254} autoComplete="username"/></label>
            <label>{l("一次性安装凭证","Single-use installation credential")}<input type="password" name="credential" autoComplete="off" required maxLength={128}/></label>
          </Form>
        </>}
        {step==="complete" && <>
          <h2>{l("设置首位管理员","Set up the first administrator")}</h2>
          <p>{l("本次授权到期时间：","Authorization expires: ")}{expires&&new Date(expires).toLocaleString(english?"en-US":"zh-CN")}</p>
          {secret?<><p>{l("在验证器中添加基于时间的密钥。下方密钥只显示一次，切勿分享。","Add this time-based key in your authenticator. It appears only once. Never share it.")}</p>
            <p className={styles.key} aria-label={l("验证器密钥","Authenticator key")}>{secret}</p></>
            :<p>{l("继续使用此次授权已绑定的验证器。若尚未保存密钥，请联系运维人员重新签发。","Use the authenticator from this enrollment. If you lost its key, request reissue from your deployment administrator.")}</p>}
          <Form key="finish" label={l("建立受保护的管理员账号","Create secured administrator account")} run={async f=>{
            const password=String(f.get("password")??"");
            if (password!==f.get("confirmation")) throw new Error(l("两次输入的密码不一致。","Passwords do not match."));
            const result=await submit({action:"complete",password,display_name:text(f,"display_name"),entity:readEntity(f),
              totp_code:text(f,"totp_code"),confirm_identity:f.get("confirm_identity")==="on",locale:english?"en-US":"zh-CN"});
            if (!result) return;
            setSecret(""); setCodes(result.recovery_codes); setStep("done");
          }}>
            <label>{l("负责人姓名","Administrator name")}<input name="display_name" autoComplete="name" minLength={2} maxLength={120} required/></label>
            <div className={styles.pair}>
              <label>{l("设置密码","New password")}<input type="password" name="password" minLength={12} maxLength={128} required autoComplete="new-password"/></label>
              <label>{l("确认密码","Confirm password")}<input type="password" name="confirmation" minLength={12} maxLength={128} required autoComplete="new-password"/></label>
            </div>
            <small>{l("至少 12 位，包含大小写英文字母和数字。","Use at least 12 characters with uppercase, lowercase and numbers.")}</small>
            <h3>{l("经营主体草稿","Business identity draft")}</h3>
            <small>{l("仅保存草稿，不启用收款或发布。个人经营者无须虚构公司登记号。","Saved as a draft only. No payments or publication. Individuals do not need a company number.")}</small>
            <EntityFields l={l}/>
            <label>{l("验证器当前的六位动态码","Current six-digit authenticator code")}<input name="totp_code" autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} required/></label>
            <label className={styles.check}><input type="checkbox" name="confirm_identity" required/>{l("我确认本人是此次授权指定的负责人，以上资料属实。","I am the authorized recipient and confirm the information is accurate.")}</label>
          </Form>
        </>}
        {step==="done" && <>
          <h2>{l("请立即保存恢复码","Save your recovery codes now")}</h2>
          <p>{l("首位管理员已建立，安装授权已永久关闭。请将恢复码离线保管，离开后不再展示。","The first administrator is active. Installation authorization is permanently closed. Store these codes offline; they will not be shown again.")}</p>
          <div className={styles.codes}>{codes.map(c=><code key={c}>{c}</code>)}</div>
          <label className={styles.check}><input type="checkbox" checked={saved} onChange={e=>setSaved(e.target.checked)}/>{l("已安全保存恢复码","I saved the recovery codes securely")}</label>
          <button type="button" className="button primary" disabled={!saved} onClick={()=>{setCodes([]);location.replace("/admin/setup");}}>{l("继续开业准备","Continue opening setup")}</button>
        </>}
      </section>
    </div>
  </main>;
}
