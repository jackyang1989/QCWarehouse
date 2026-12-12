"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Brand } from "../../chrome";
import { Action, Form, RequestError, request } from "../../ui";

type Enrollment = { employee_no: string; masked_email: string; secret: string };

// Authenticator apps expect an unpadded RFC 4648 Base32 key, not the hex
// wire representation used by the server's TOTP implementation.
function authenticatorKey(hex: string) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0, buffer = 0, result = "";
  for (let i = 0; i < hex.length; i += 2) {
    buffer = (buffer << 8) | Number.parseInt(hex.slice(i, i + 2), 16);
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      result += alphabet[(buffer >>> bits) & 31];
    }
  }
  if (bits) result += alphabet[(buffer << (5 - bits)) & 31];
  return result;
}

export function ActivateStaff({ english }: { english: boolean }) {
  const [en, setEnglish] = useState(english);
  const [stage, setStage] = useState<"loading" | "missing" | "ready" | "expired" | "done">("loading");
  const token = useRef("");
  const [setup, setSetup] = useState<Enrollment | null>(null);
  const [codes, setCodes] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);
  const l = (zh: string, us: string) => en ? us : zh;
  const locale = en ? "en-US" : "zh-CN";
  useEffect(() => {
    const hash = new URLSearchParams(location.hash.slice(1));
    if (location.hash) {
      token.current = hash.get("invite") || "";
      history.replaceState(history.state, "", location.pathname + location.search);
    }
    setStage(/^[a-zA-Z0-9_-]{43}$/.test(token.current) ? "ready" : "missing");
    const clear = () => { token.current = ""; setSetup(null); setCodes([]); setStage("missing"); };
    window.addEventListener("pagehide", clear);
    return () => window.removeEventListener("pagehide", clear);
  }, []);

  async function submit(step: "start-mfa" | "accept", fields: Record<string, string> = {}) {
    try {
      return await request("/staff/invitations/" + step, "POST", { ...fields, token: token.current });
    } catch (e) {
      const code = e instanceof RequestError ? e.code : "";
      if (["INVITATION_INVALID", "INVITATION_NOT_FOUND", "INVITATION_EXPIRED", "INVITATION_REVOKED",
        "INVITATION_UNAVAILABLE", "NOT_FOUND", "EMAIL_CONFLICT"].includes(code ?? "")) {
        token.current = ""; setSetup(null); setStage("expired"); return null;
      }
      if (code === "INVALID_TOTP_CODE") throw new Error(l("请使用验证器中下一组 6 位动态码。", "Use the next six-digit code from your authenticator."));
      throw new Error(l("请求未完成。如已提交激活，请先尝试登录；否则请重试。", "Request interrupted. If you already submitted, try signing in first. Otherwise retry."));
    }
  }

  return <div className="access-page" lang={locale}>
    <header className="access-header">
      <Brand locale={locale}/>
      <button type="button" className="button sm" onClick={() => setEnglish(!en)}>{en ? "中文" : "English"}</button>
    </header>
    <main className="access-main" id="main-content">
      <section className="access-card panel">
        <p className="small muted">{l("员工安全中心", "Staff security")} · {stage === "done" ? "3" : setup ? "2" : "1"} / 3</p>
        <h1>{stage === "done" ? l("账号已激活", "Your account is active") : l("激活员工账号", "Activate your staff account")}</h1>
        {stage === "loading" && <p role="status">{l("正在读取邀请…", "Reading your invitation…")}</p>}
        {(stage === "missing" || stage === "expired") && <>
          <p role="alert" className="notice">{stage === "missing"
            ? l("请从工作邮箱打开最新的完整邀请链接。刷新本页后需重新打开邮件。", "Open the latest invitation in your work inbox, including after refreshing this page.")
            : l("邀请已失效、已使用或与现有账号冲突。已激活请直接登录，否则请管理员核对工作邮箱并重新邀请。", "The link is no longer valid, has been used, or conflicts with an existing account. If already activated, sign in. Otherwise ask your administrator to check your work email and resend.")}</p>
        </>}
        {stage === "ready" && !setup && <>
          <p>{l("请准备好动态验证器。只有您本人可以设置密码和验证器，不要转发邀请或与他人分享密钥。",
            "Have an authenticator app ready. Only you should set your password and enroll your device. Never forward this invitation or share the setup key.")}</p>
          <p className="muted">{l("重新开始设置将替换尚未完成的验证器密钥。", "Starting again replaces any unfinished authenticator setup.")}</p>
          <Action primary run={async () => {
            const r = await submit("start-mfa");
            if (r) setSetup({ employee_no: r.employee_no, masked_email: r.masked_email, secret: authenticatorKey(r.totp_secret_hex) });
          }}>{l("开始设置验证器", "Set up authenticator")}</Action>
        </>}
        {stage === "ready" && setup && <>
          <p><strong>{setup.employee_no}</strong> · {setup.masked_email}</p>
          <ol>
            <li>{l("在验证器中选择手动输入密钥，账号填工作邮箱，类型选「基于时间」。", "Choose manual entry in your authenticator. Use your work email and select time-based codes.")}</li>
            <li>{l("仅在自己的设备上输入以下密钥。", "Enter this key on your own device only.")}</li>
          </ol>
          <p className="notice"><code data-testid="authenticator-key" style={{overflowWrap:"anywhere",userSelect:"all"}}>{setup.secret}</code></p>
          <Form label={l("验证并激活", "Verify and activate")} run={async f => {
            const password = String(f.get("password"));
            if (password !== f.get("confirm")) throw new Error(l("两次输入的密码不一致。", "The two passwords must match."));
            const result = await submit("accept", { password, totp_code: String(f.get("code")) });
            if (!result) return;
            token.current = ""; setSetup(null); setCodes(result.recovery_codes_once); setStage("done");
          }}>
            <label>{l("设置密码", "Create password")}
              <input type="password" name="password" required minLength={12} maxLength={128} autoComplete="new-password"
                pattern="(?=.*[a-z])(?=.*[A-Z])(?=.*[0-9]).{12,128}" />
              <small>{l("12–128 位，包含大小写英文字母和数字。", "12–128 characters with uppercase, lowercase and a number.")}</small>
            </label>
            <label>{l("再次输入密码", "Confirm password")}<input type="password" name="confirm" required minLength={12} maxLength={128} autoComplete="new-password"/></label>
            <label>{l("6 位动态码", "Six-digit code")}<input name="code" required inputMode="numeric" pattern="[0-9]{6}" maxLength={6} autoComplete="one-time-code"/></label>
          </Form>
        </>}
        {stage === "done" && <>
          <p role="status">{l("恢复码仅显示一次。请在离开本页前保存在安全位置。登录时请等验证器生成下一组动态码。",
            "These recovery codes are shown once. Save them securely before leaving. Wait for a fresh code in your authenticator before signing in.")}</p>
          <ul style={{columns:2}}>{codes.map(c => <li key={c}><code>{c}</code></li>)}</ul>
          <label className="check"><input type="checkbox" checked={saved} onChange={e => setSaved(e.target.checked)}/>{l("已安全保存恢复码", "I saved my recovery codes securely")}</label>
        </>}
        {(stage !== "done" || saved) && <p><Link prefetch={false} href="/staff/login" replace onClick={() => {setCodes([]);setSetup(null);token.current = "";}}>
          {l("前往员工登录", "Go to staff sign-in")} →
        </Link></p>}
      </section>
    </main>
  </div>;
}
