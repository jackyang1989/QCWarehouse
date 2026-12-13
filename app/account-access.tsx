"use client";

import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import { BRAND_NAME } from "../packages/core/brand";
import type { SignInMethods } from "../packages/core/integrations";
import { localizePublicPath, type EnabledLocale } from "../packages/core/locale-contract";
import { staffDestination, staffHome, withDestination } from "../packages/core/portal-routes";
import { Brand } from "./chrome";
import { staffLoginCopy } from "./staff-login-copy";
import { ErrorBlock, Form, RequestError, request, text, useLoad } from "./ui";

const oauthMessages:Record<string,string>={
  cancelled:"Sign-in was cancelled. Choose a sign-in method to continue.",
  failed:"We could not complete provider sign-in. Try again or use email.",
  link_required:"This email already has an account. Sign in using your existing method to access it.",
};
const oauthMessagesZh:Record<string,string>={
  cancelled:"已取消登录。请选择登录方式继续。",
  failed:"未能通过第三方账户登录。请重试或使用邮箱登录。",
  link_required:"该邮箱已有账户，请使用原有方式登录。",
};

function loginErrorZh(error:unknown) {
  switch(error instanceof RequestError?error.code:null) {
    case "OTP_INVALID":return "验证码有误、已过期或已使用。请检查最新验证码，或重新获取。";
    case "RATE_LIMITED":return "操作过于频繁，请稍后再试。";
    case "EMAIL_UNAVAILABLE":return "暂时无法发送验证码，请稍后重新获取。";
    case "NETWORK_ERROR":return "网络连接中断，请检查网络后重试。";
    case "INVALID_REQUEST":
    case "VALIDATION_FAILED":return "请检查填写的信息后重试。";
    case "LOGIN_FAILED":return "登录邮箱、密码或验证码有误，请核对后重试。";
    case "STAFF_LOGIN_REQUIRED":return "请使用员工登录入口。";
    case "ACCOUNT_UNAVAILABLE":
    case "ACCOUNT_RESTRICTED":return "该账户暂时无法登录，请联系支持。";
    case "AUTH_TRANSACTION_INVALID":return "本次登录已失效，请重新登录。";
    case "IDENTITY_LINK_REQUIRED":return "请先使用原有方式登录，再关联新的登录方式。";
    default:return "未能登录，请稍后重试。如仍有问题，请联系支持。";
  }
}

function staffLoginErrorEn(error:unknown) {
  switch(error instanceof RequestError?error.code:null) {
    case "LOGIN_FAILED":return "Check your work email, password and code, then try again.";
    case "RATE_LIMITED":return "Too many attempts. Please try again later.";
    case "OTP_INVALID":return "That code is incorrect, expired or already used. Request a new code.";
    case "NETWORK_ERROR":return "Connection interrupted. Check your connection and try again.";
    case "INVALID_REQUEST":
    case "VALIDATION_FAILED":return "Check the information you entered and try again.";
    default:return "Unable to sign in. Try again later or contact support.";
  }
}

export function AccessShell({staff,locale=staff?"zh-CN":"en-US",children}:{staff:boolean;locale?:EnabledLocale;children:ReactNode}) {
  const zh=locale==="zh-CN";
  useEffect(()=>{ document.documentElement.lang=locale; },[locale]);
  return <div className="access-page" lang={locale}>
    <header className="access-header"><Brand locale={locale}/><Link href={localizePublicPath("/",locale)}>{zh?"返回官网":"Back to website"}</Link></header>
    <main className="access-main" id="main-content">{children}</main>
    <footer className="access-footer"><Link href={localizePublicPath("/legal/privacy",locale)}>{zh?"隐私政策":"Privacy"}</Link>
      <Link href={localizePublicPath("/contact",locale)}>{zh?"联系支持":"Contact support"}</Link></footer>
  </div>;
}

type Challenge={challenge_id:string;demo_code?:string};
type SignInResult={kind:"staff"|"customer";state:"onboarding"|"signed_in"};

export function Login({staff,methods,next,verify,oauth,locale=staff?"zh-CN":"en-US"}:{
  staff:boolean;methods:SignInMethods;next:string|null;verify:boolean;oauth?:string;locale?:EnabledLocale;
}) {
  const zh=locale==="zh-CN";
  const [challenge,setChallenge]=useState<Challenge>();
  const [email,setEmail]=useState("");
  const [demoBusy,setDemoBusy]=useState(false);
  const [useRecovery,setUseRecovery]=useState(false);
  const [demoError,setDemoError]=useState("");
  const emailAvailable=methods.email||methods.demo;
  const internalCopy=staffLoginCopy(next,locale);
  useEffect(()=>{
    if(staff) document.title=`${internalCopy.title} | ${BRAND_NAME}`;
  },[staff,internalCopy.title]);

  function showLoginError(error:unknown):never {
    if(!staff&&!zh) throw error;
    throw new RequestError(zh?loginErrorZh(error):staffLoginErrorEn(error),error instanceof RequestError?error.code:undefined,
      error instanceof RequestError?error.status:undefined);
  }

  async function after(result:SignInResult) {
    if(result.kind==="staff") {
      const {actor}=await request("/me");
      const preferred=next?.startsWith("/wh")?"warehouse":"admin";
      location.assign(staffDestination(next,actor.roles)??staffHome(actor.roles,preferred)??"/staff/login");
      return;
    }
    location.assign(result.state==="onboarding"?withDestination("/onboarding",staff?null:next):staff?"/account":next??"/account");
  }

  async function sendCode(address:string) {
    setChallenge(await request("/auth/otp/request","POST",{email:address}));
    setEmail(address);
  }

  async function quickDemoSignIn(address:string) {
    setDemoError("");
    setDemoBusy(true);
    try {
      try {
        const switched:SignInResult=await request("/auth/demo/switch","POST",{email:address});
        await after(switched);
        return;
      } catch(error) {
        if(!(error instanceof RequestError) || !["DEMO_UNAVAILABLE","ACCOUNT_NOT_FOUND"].includes(error.code??"")) {
          throw error;
        }
      }
      const c:Challenge=await request("/auth/otp/request","POST",{email:address});
      if(c.demo_code) {
        const res:SignInResult=await request("/auth/otp/verify","POST",{challenge_id:c.challenge_id,code:c.demo_code});
        await after(res);
      } else {
        setChallenge(c);
        setEmail(address);
      }
    } catch(error) {
      setDemoError(zh?loginErrorZh(error):staff?staffLoginErrorEn(error):error instanceof Error?error.message:"Sign-in failed. Try again.");
    } finally {
      setDemoBusy(false);
    }
  }

  return <section className="panel access-card" aria-labelledby="access-title">
    {!staff&&<p className="eyebrow">{zh?`${BRAND_NAME} 客户账户`:`${BRAND_NAME} customer account`}</p>}
    <h1 id="access-title">{staff?internalCopy.title:zh?"登录或创建客户账户":"Sign in or create an account"}</h1>
    <p className="muted">{staff?internalCopy.description:zh?"登录后即可进入客户工作台。新客户确认条款并完成注册后，将获得专属中国仓收件码。":"Sign in to open your workspace. New customers get a personal warehouse receiving code after registration."}</p>
    {!staff&&next&&<p className="notice">{zh?"登录后将返回您刚才访问的页面。":"You’ll return to your requested page after signing in."}</p>}
    {!staff&&oauth&&Object.hasOwn(oauthMessages,oauth)&&<ErrorBlock error={(zh?oauthMessagesZh:oauthMessages)[oauth]}/>}
    {!staff&&!challenge&&<div className="sign-in-methods">
      {(["google","microsoft"] as const).map(provider=>{
        const label=provider==="google"?"Google":"Microsoft";
        return methods[provider]?<a className="button" key={provider} href={withDestination("/api/v1/auth/"+provider+"/start",next)}>{zh?`使用 ${label} 登录`:`Continue with ${label}`}</a>:
          <div className="sign-in-unavailable" key={provider}><span>{label}</span><small>{zh?"暂不可用":"Currently unavailable"}</small></div>;
      })}
    </div>}
    {methods.demo&&<div className="notice">
      <strong>{staff?(zh?"本地测试环境 · 一键切换岗位账号":"Local test environment · Switch staff accounts"):zh?"本地演示环境 · 一键登录测试账户":"Local Demo Environment · One-Click Test Sign-In"}</strong>
      <div className="actions" style={{marginTop:8,marginBottom:4}}>
        {staff?(
          [
            ["admin@qcw.test",zh?"超级管理员 / 财务 / 客服 (admin)":"Administrator / Finance / Support (admin)"],
            ["receiving@qcw.test",zh?"收货与仓管 (receiving)":"Receiving and warehouse management (receiving)"],
            ["inspector@qcw.test",zh?"质检员 / 模板管理 (inspector)":"Inspection and templates (inspector)"],
            ["reviewer@qcw.test",zh?"报告复核员 (reviewer)":"Report review (reviewer)"],
          ].map(([addr,label])=><button key={addr} type="button" className="button sm primary" disabled={demoBusy} onClick={()=>void quickDemoSignIn(addr)}>{label}</button>)
        ):(
          <button type="button" className="button sm primary" disabled={demoBusy} onClick={()=>void quickDemoSignIn("customer@qcw.test")}>
            {zh?(demoBusy?"正在登录…":"使用演示客户账户登录（customer@qcw.test）"):(demoBusy?"Signing in…":"One-click sign in: Demo Customer (customer@qcw.test) →")}
          </button>
        )}
      </div>
      {demoError&&<ErrorBlock error={demoError}/>}
    </div>}
    {staff&&<Form label={useRecovery?internalCopy.withRecovery:internalCopy.withOtp} clearErrorKey={Number(useRecovery)}
      run={async f=>after(await request("/staff/auth/login","POST",{
        email:text(f,"email"),password:String(f.get("password")??""),
        ...(useRecovery?{recovery_code:text(f,"recovery_code")}:{otp:text(f,"otp")}),
      }).catch(showLoginError))}>
      <label>{internalCopy.email}<input name="email" type="email" autoComplete="username" required/></label>
      <label>{internalCopy.password}<input name="password" type="password" autoComplete="current-password" required/></label>
      {useRecovery?<label key="recovery">{internalCopy.recovery}
        <input name="recovery_code" type="password" autoComplete="one-time-code" spellCheck={false}
          pattern="[A-Fa-f0-9]{12}" required aria-describedby="staff-code-help"/>
        <small id="staff-code-help">{internalCopy.recoveryHelp}</small>
      </label>:<label key="totp">{internalCopy.otp}<input name="otp" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" required/></label>}
      <button type="button" onClick={()=>setUseRecovery(current=>!current)}>
        {useRecovery?internalCopy.switchToOtp:internalCopy.switchToRecovery}
      </button>
    </Form>}
    {(!staff||methods.demo)&&<div className={staff?undefined:"email-sign-in"}>
      {!staff&&<h2>{zh?(verify?"验证您的邮箱":"使用邮箱登录"):(verify?"Verify your email":"Sign in with email")}</h2>}
      {!staff&&verify&&!challenge&&<p className="muted small">{zh?"请验证联系邮箱，完成第三方账户登录。":"Verify your contact email to finish signing in with your provider."}</p>}
      {!staff&&!verify&&!challenge&&<p className="muted small">{zh?"请使用主邮箱或已验证的备用邮箱登录。新客户可使用能接收验证码的邮箱注册。":"Use your primary or verified backup email to sign in. New customers can use any email they can access."}</p>}
      {challenge?
      <div className="code-step">
        <p>{staff?(zh?"测试账号":"Test account"):zh?(challenge.demo_code?"测试验证码对应邮箱：":"验证码已发送至"):challenge.demo_code?"Test code for":"Code sent to"} <strong>{email}</strong></p>
        {challenge.demo_code&&<p className="code">{challenge.demo_code}</p>}
        <Form key={challenge.challenge_id} label={zh?"验证并登录":"Verify code"} run={f=>request("/auth/otp/verify","POST",{
          challenge_id:challenge.challenge_id,code:text(f,"code"),
        }).then(after).catch(showLoginError)}>
          <label>{zh?"验证码":"Verification code"}<input name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" required/></label>
        </Form>
        <button type="button" onClick={()=>setChallenge(undefined)}>{zh?"更换邮箱或重新获取验证码":"Change email or request another code"}</button>
      </div>:<Form submitDisabled={!emailAvailable} label={methods.demo?(zh?"获取测试验证码":"Get test code"):zh?"发送验证码":"Send verification code"} run={f=>sendCode(text(f,"email")).catch(showLoginError)}>
        <label>{staff?(zh?"测试员工邮箱 (@qcw.test)":"Test staff email (@qcw.test)"):zh?"邮箱地址":"Email address"}<input name="email" type="email" autoComplete="email" defaultValue={email} required aria-describedby={emailAvailable?undefined:"email-sign-in-status"}/></label>
      </Form>}
      {!staff&&!emailAvailable&&<p className="muted small" id="email-sign-in-status">{zh?"邮箱验证码服务暂不可用。":"Email verification codes are currently unavailable."}</p>}
    </div>}
    {!staff&&<p className="small sign-in-recovery"><Link href="/account/recovery">{zh?"申请找回账户":"Request account recovery"}</Link></p>}
  </section>;
}

type RecoveryStatus={
  reference:string;
  submitted_at:string;
  state:string;
  execute_after:string|null;
};

const recoveryStatusMessages:Record<string,string>={
  pending_review:"Request received. Our support team will review the information you provided.",
  awaiting_approval:"Your request has been reviewed and is waiting for a second review.",
  approved:"Your request was approved. We still need to finish updating your account.",
  executed:"Your account is ready. Sign in with the new email address you verified.",
  rejected:"We couldn't approve your request. Contact support if you can provide more information.",
};

export function AccountRecovery({emailAvailable}:{emailAvailable:boolean}) {
  const [checking,setChecking]=useState(false);
  const [challenge,setChallenge]=useState<Challenge>();
  const [targetEmail,setTargetEmail]=useState("");
  const [submittedEmail,setSubmittedEmail]=useState<string>();
  const [results,setResults]=useState<RecoveryStatus[]>();

  function changeMode(checkProgress:boolean) {
    setChecking(checkProgress);
    setChallenge(undefined);
    setResults(undefined);
    if(checkProgress&&submittedEmail) setTargetEmail(submittedEmail);
  }

  const title=checking?"Check recovery progress":submittedEmail?"Recovery request received":"Recover your account";

  return <section className="panel access-card" aria-labelledby="access-title">
    <h1 id="access-title">{title}</h1>
    {checking&&results?<div aria-live="polite">
      {results.length===0?<p className="notice">We couldn't find a recovery request submitted with this email. Check the address you used or <Link href="/contact">contact support</Link>.</p>:
        <ul className="recovery-results">{results.map(result=><li className="notice" key={result.reference}>
          <p className="small muted">Request {result.reference} · {new Date(result.submitted_at).toLocaleDateString(undefined,{dateStyle:"medium"})}</p>
          <p>{recoveryStatusMessages[result.state]??"We couldn't display the current status. Contact support for help."}</p>
          {result.state==="approved"&&result.execute_after&&Date.parse(result.execute_after)>Date.now()&&
            <p>For your security, the account can be updated after {new Date(result.execute_after).toLocaleString(undefined,{dateStyle:"medium",timeStyle:"short"})} (your local time).</p>}
          {result.state==="executed"&&<Link href="/login">Sign in with your new email</Link>}
          {result.state==="rejected"&&<Link href="/contact">Contact support</Link>}
        </li>)}</ul>}
      <button className="button" type="button" onClick={()=>changeMode(true)}>Check again or use a different email</button>
    </div>:!checking&&submittedEmail?<div role="status">
      <p>Our support team will review your request. Use <strong>{submittedEmail}</strong> to check progress whenever you need to, even from another device.</p>
      <p>If your request is approved and the update is complete, sign in with that email to access your original account.</p>
    </div>:challenge?<div className="code-step">
      <p>{challenge.demo_code?"Test code for":"We sent a verification code to"} <strong>{targetEmail}</strong>.</p>
      {challenge.demo_code&&<p className="code">{challenge.demo_code}</p>}
      <Form key={challenge.challenge_id} label={checking?"Show my requests":"Submit recovery request"} idempotent={!checking} run={async (f,key)=>{
        const verification={challenge_id:challenge.challenge_id,code:text(f,"code")};
        if(checking) {
          const response=await request("/auth/recovery/status","POST",verification);
          setResults(response.requests);
        } else {
          await request("/auth/recovery/request","POST",{
            ...verification,previous_email:text(f,"previous_email"),details:text(f,"details"),
          },key);
          setSubmittedEmail(targetEmail);
        }
        setChallenge(undefined);
      }}>
        <label>6-digit verification code<input name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" required/></label>
        {!checking&&<>
          <label>Email address on your old account<input name="previous_email" type="email" required aria-describedby="old-email-help"/></label>
          <p className="muted small" id="old-email-help">Enter the email you used to sign in. You can do this even if the inbox is closed or blocked.</p>
          <label>Details to help us verify your account<textarea name="details" required minLength={4} maxLength={2000} aria-describedby="recovery-evidence-help"/></label>
          <p className="muted small" id="recovery-evidence-help">Include details you know, such as an order number and payment date or your warehouse receiving code. Leave out passwords and card numbers.</p>
        </>}
      </Form>
      <button className="button top-gap" type="button" onClick={()=>setChallenge(undefined)}>Change email or request a new code</button>
    </div>:<>
      <p className="muted">{checking?
        "Enter the email you used when you requested recovery. We'll send a verification code to that inbox so you can check your progress without signing in.":
        `If you lost access to your Google, Microsoft, or email sign-in, use an email address you can open today. You can use an address you’ve never added to ${BRAND_NAME}. The verification code goes to this new inbox.`}</p>
      {emailAvailable?<Form label="Send verification code" run={async f=>{
        const address=text(f,"target_email");
        setChallenge(await request("/auth/otp/request","POST",{email:address,purpose:checking?"recovery_status":"recovery"}));
        setTargetEmail(address);
      }}>
        <label>{checking?"Email used for recovery":"New email address"}<input name="target_email" type="email" autoComplete="email" defaultValue={targetEmail} required/></label>
      </Form>:<div className="notice">Recovery verification emails are currently unavailable. <Link href="/contact">Contact support</Link> for help.</div>}
    </>}
    <div className="recovery-navigation">
      {checking?<button className="button" type="button" onClick={()=>changeMode(false)}>Back to account recovery</button>:
        !challenge&&<button className="button" type="button" onClick={()=>changeMode(true)}>
          {submittedEmail?"Check my progress":"Already submitted a request?"}
        </button>}
      <Link href="/login">Return to sign in</Link>
    </div>
  </section>;
}

export function Onboarding({next,locale="en-US"}:{next:string|null;locale?:EnabledLocale}) {
  const zh=locale==="zh-CN";
  const {data,error,reload}=useLoad("/public/terms");
  const terms=(data?.terms??[]).filter((t:{kind:string})=>t.kind==="terms"||t.kind==="privacy");
  return <section className="panel access-card" aria-labelledby="access-title">
    <p className="eyebrow">{zh?`${BRAND_NAME} 客户账户`:`${BRAND_NAME} customer account`}</p>
    <h1 id="access-title">{zh?"激活您的专属仓收件地址":"Activate your receiving address"}</h1><p className="muted">{zh?"确认服务条款与隐私政策即可生成永久收件码，并继续恢复您的估价草稿。":"Review the account terms to get your permanent receiving code."}</p>
    {!data&&!error&&<p role="status">{zh?"正在加载条款…":"Loading account terms…"}</p>}
    {error&&<><ErrorBlock error={error}/><button type="button" onClick={reload}>{zh?"重试":"Retry"}</button></>}
    {data&&terms.length!==2&&<p role="alert">{zh?"服务条款暂不可用，请联系支持继续。":"Account terms are unavailable."} {!zh&&<Link href="/contact">Contact support</Link>}</p>}
    {terms.length===2&&<Form label={zh?"确认并激活账户":"Create my account"} run={async f=>{
      if(f.get("accept")!=="on") throw new Error(zh?"请先勾选同意服务条款与隐私政策。":"Accept both policies to continue.");
      await request("/auth/registration/complete","POST",{terms_version_ids:terms.map((t:{id:string})=>t.id)});
      location.assign(next&&next.startsWith("/cart")?next:withDestination("/account",next));
    }}>
      {terms.map((t:{id:string;kind:string;version:string;content_md:string})=><details key={t.id}>
        <summary>{t.kind==="terms"?(zh?"服务条款":"Terms of service"):(zh?"隐私政策":"Privacy notice")} · {t.version}</summary><p className="policy-content">{t.content_md}</p></details>)}
      <label className="check"><input type="checkbox" name="accept" required/> {zh?"我已阅读并同意服务条款和隐私政策。":"I accept the terms of service and privacy notice."}</label>
    </Form>}
    <p className="small"><Link href={withDestination("/login",next)}>{zh?"返回登录":"Return to sign in"}</Link></p>
  </section>;
}
