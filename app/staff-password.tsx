"use client";

import { useState } from "react";
import { createPortal } from "react-dom";
import type { EnabledLocale } from "../packages/core/locale-contract";
import { Form, ModalDrawer, RequestError, request, text } from "./ui";

export function StaffPassword({locale}:{locale:EnabledLocale}) {
  const [open,setOpen]=useState(false);
  const [saving,setSaving]=useState(false);
  const [expired,setExpired]=useState(false);
  const l=(zh:string,en:string)=>locale==="zh-CN"?zh:en;
  const title=l("修改密码","Change password");
  async function submit(f:FormData) {
    const current=String(f.get("current_password")??"");
    const next=String(f.get("new_password")??"");
    if(next!==f.get("confirm_password")) throw new Error(l("两次输入的新密码不一致。","The new passwords do not match."));
    if(next===current) throw new Error(l("新密码不能与当前密码相同。","Choose a password different from your current one."));
    if(next.length<12||next.length>128||!/[a-z]/.test(next)||!/[A-Z]/.test(next)||!/[0-9]/.test(next))
      throw new Error(l("请按要求设置新密码。","Check the new password requirements."));
    setSaving(true);
    try {
      const result=await request("/staff/me/password","POST",{
        current_password:current,new_password:next,totp_code:text(f,"totp_code"),
      });
      if(!result.changed||!result.sign_in_required) throw new Error();
    } catch(error) {
      setSaving(false);
      const code=error instanceof RequestError?error.code:"";
      if(code==="SIGN_IN_REQUIRED"||code==="CSRF_INVALID") {
        setExpired(true);
        return;
      }
      if(code==="STAFF_PASSWORD_VERIFICATION_FAILED")
        throw new Error(l("请核对当前密码，等验证器显示下一组动态码后重试。","Check your current password and wait for the next authenticator code before retrying."));
      if(code==="STAFF_CREDENTIALS_REQUIRED")
        throw new Error(l("请先完成员工账号激活并绑定验证器。","Activate your staff account and enroll an authenticator first."));
      if(code==="RATE_LIMITED") throw new Error(l("尝试次数过多，请稍后再试。","Too many attempts. Try again later."));
      if(code==="NETWORK_ERROR") throw new Error(l("连接中断，改密结果未确认。请先重新登录核实。","Connection lost. Sign in again to check whether your password changed."));
      throw new Error(l("未能确认改密结果，请重新登录核实。","Password change not confirmed. Sign in again to check."));
    }
    // Replace the authenticated page; never persist this form or its fields.
    window.location.replace("/staff/login");
  }
  return <>
    <button type="button" className="workspace-account" aria-label={title} aria-haspopup="dialog"
      onClick={()=>{setExpired(false);setOpen(true);}}>
      <strong className="workspace-security-full">{title}</strong>
      <strong className="workspace-security-short">{l("改密","Password")}</strong>
    </button>
    {open&&createPortal(<ModalDrawer open centered title={title} onClose={()=>{if(!saving)setOpen(false);}}>
      {expired?<div role="alert">
        <p>{l("会话已失效，请重新登录。","Your session expired. Sign in again.")}</p>
        <a className="button primary" href="/staff/login">{l("重新登录","Sign in again")}</a>
      </div>:<Form label={l("修改密码并重新登录","Change password and sign in again")} run={submit} disabled={saving}>
        <p>{l("改密成功后，所有设备将退出登录。请用新密码和下一组验证器动态码重新登录。",
          "Changing your password signs you out on every device. Sign in again with your new password and the next authenticator code.")}</p>
        <label>{l("当前密码","Current password")}
          <input type="password" name="current_password" autoComplete="current-password" maxLength={256} required/>
        </label>
        <label>{l("新密码","New password")}
          <input type="password" name="new_password" autoComplete="new-password" minLength={12} maxLength={128}
            aria-describedby="new-staff-password-requirements" required/>
          <small id="new-staff-password-requirements">{l("12 至 128 位，至少包含一个英文大写字母、小写字母和数字。",
            "Use 12–128 characters, with uppercase and lowercase English letters and a number.")}</small>
        </label>
        <label>{l("确认新密码","Confirm new password")}
          <input type="password" name="confirm_password" autoComplete="new-password" minLength={12} maxLength={128} required/>
        </label>
        <label>{l("验证器动态码","Authenticator code")}
          <input name="totp_code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" required/>
          <small>{l("请输入未使用的 6 位动态码，不能使用恢复码。","Use a fresh 6-digit authenticator code, not a recovery code.")}</small>
        </label>
      </Form>}
    </ModalDrawer>,document.body)}
  </>;
}
