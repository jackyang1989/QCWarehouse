"use client";

import { useEffect, useState } from "react";
import { useLocale } from "./locale-context";
import { MobileBrowserCamera } from "./capture-browser-preview";
import { ErrorBlock, Form, Panel, request, text, useLoad, type Row } from "./ui";

export function MobileCapturePairing({ actorId }: { actorId: string }) {
  const zh=useLocale().locale==="zh-CN";
  const say=(cn:string,en:string)=>zh?cn:en;
  const inventory = useLoad("/staff/capture/browser-devices");
  const devices: Row[] = inventory.data?.devices ?? [];
  const storageKey = `qcw_capture_device:${actorId}`;
  const [remembered, setRemembered] = useState("");
  const [token, setToken] = useState("");
  const [challengeId, setChallengeId] = useState("");
  const device = devices.some(d => d.id === remembered) ? remembered : "";

  useEffect(() => {
    setRemembered(window.sessionStorage.getItem(storageKey) ?? "");
    const fragment = new URLSearchParams(window.location.hash.slice(1));
    const value = fragment.get("capture");
    if (value && /^[\w-]{43}$/.test(value)) {
      setToken(value);
      window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
    }
  }, [storageKey]);

  const challenge = useLoad(challengeId ? `/staff/capture/pairing-challenges/${challengeId}` : null);
  const sessionQuery = new URLSearchParams({ device_id: device });
  if (challengeId) sessionQuery.set("challenge_id", challengeId);
  const current = useLoad(device ? `/staff/capture/browser-session?${sessionQuery}` : null);
  const [previousSession, setPreviousSession] = useState<string | null>(null);
  const { reload: reloadChallenge } = challenge;
  const { reload: reloadSession } = current;
  const status = challenge.data?.status;
  const discoveredSession = current.data?.session_id;
  const sessionId = current.error || token || (challengeId && (status !== "confirmed" || discoveredSession === previousSession))
    ? null : discoveredSession;
  useEffect(() => {
    if (!device) return;
    const timer = window.setInterval(() => {
      if (challengeId && (!status || status === "claimed")) reloadChallenge();
      reloadSession();
    }, 2500);
    return () => window.clearInterval(timer);
  }, [device, challengeId, status, reloadChallenge, reloadSession]);

  return <Panel title={say("无线摄影配对", "Wireless camera pairing")}>
    {!inventory.data && !inventory.error && <p role="status">{say("正在核对已批准的设备…","Checking approved devices…")}</p>}
    {inventory.error && <ErrorBlock error={inventory.error} />}
    {current.error && <ErrorBlock error={current.error} />}
    {challenge.error && <ErrorBlock error={challenge.error} />}
    {inventory.data && devices.length === 0 && <p>{say("请让管理员先为本仓工位登记并批准这台手机。", "Ask an administrator to register and approve this phone for your workstation first.")}</p>}
    {challengeId && status === "claimed" && !sessionId && <p role="status">{say("已收到配对申请，请在电脑确认这台设备。", "Pairing requested. Confirm this device on the computer.")}</p>}
    {status === "expired" && !sessionId && <p role="alert">{say("配对码已过期，请在电脑重新生成。", "Pairing code expired. Generate a new one on the computer.")}</p>}
    {sessionId && <MobileBrowserCamera key={sessionId} sessionId={sessionId} deviceId={device} actorId={actorId} />}
    {devices.length > 0 && <>
      <p>{say("首次配对请在两端使用同一现场操作员账号。选中管理员已批准的本机设备。", "For first-time pairing, use the same operator account on both devices. Select the approved phone you are using.")}</p>
      <Form label={say("选中此手机", "Select this phone")} run={async f => {
        const id = text(f, "device_id");
        window.sessionStorage.setItem(storageKey, id);
        setRemembered(id);
      }}>
        <label>{say("已批准设备","Approved devices")}<select name="device_id" defaultValue={device} required>
          <option value="">{say("请选择当前手机", "Choose this phone")}</option>
          {devices.map(d => <option key={d.id} value={d.id}>{d.device_code} · {d.warehouse_code}</option>)}
        </select></label>
      </Form>
      {device && !sessionId && <Form label={say("提交一次性配对", "Submit pairing request")} run={async f => {
        const response = await request("/staff/capture/pairing-challenges/claim", "POST", {
          device_id: device,
          ...(token ? { challenge_token: token } : { manual_code: text(f, "manual_code").trim() }),
        });
        setPreviousSession(discoveredSession ?? null);
        setChallengeId(response.id);
        setToken("");
      }}>
        {token ? <p>{say("已读取电脑上的二维码。", "QR code read from the computer.")}</p> :
          <label>{say("电脑显示的备用码", "Backup code shown on the computer")}<input name="manual_code" inputMode="text" maxLength={8} required /></label>}
      </Form>}
    </>}
  </Panel>;
}
