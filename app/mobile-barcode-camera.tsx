"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale } from "./i18n-client";
import { Action, ErrorBlock, request, type Row } from "./ui";

export function MobileBarcodeCamera({ onResult }: { onResult: (result: Row) => void }) {
  const { locale } = useLocale();
  const zh = locale === "zh-CN";
  const [open, setOpen] = useState(false);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string>();
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (!open) return;
    let closed = false;
    let stream: MediaStream | undefined;
    const player = video.current;
    async function start() {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        throw new Error(zh ? "请使用支持相机的浏览器通过 HTTPS 打开工作台。" : "Open the workbench over HTTPS in a browser with camera access.");
      }
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false, video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } },
      });
      if (closed || !player) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      player.srcObject = stream;
      await player.play();
      if (!closed) setReady(true);
    }
    void start().catch(err => {
      if (!closed) {
        setError(err instanceof Error ? err.message : String(err));
        setOpen(false);
      }
    });
    return () => {
      closed = true;
      stream?.getTracks().forEach(track => track.stop());
      if (player) player.srcObject = null;
    };
  }, [open, zh]);

  return <div className="form">
    <button className="button" type="button" onClick={() => {
      setReady(false);
      setError(undefined);
      setOpen(!open);
    }}>{open ? (zh ? "关闭相机" : "Close camera") : (zh ? "打开相机扫码" : "Scan with camera")}</button>
    {error && <ErrorBlock error={error} />}
    {open && <>
      <video ref={video} autoPlay playsInline muted aria-label={zh ? "条码取景" : "Barcode view"}
        style={{ width: "100%", maxHeight: "46vh", background: "#111827" }} />
      <Action primary disabled={!ready} run={async () => {
        const player = video.current;
        if (!player?.videoWidth) throw new Error(zh ? "相机画面尚未就绪。" : "The camera is still starting.");
        const width = Math.min(player.videoWidth, 1600);
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = Math.round(width * player.videoHeight / player.videoWidth);
        const context = canvas.getContext("2d");
        if (!context) throw new Error(zh ? "浏览器无法读取条码画面。" : "The browser cannot read this camera frame.");
        context.drawImage(player, 0, 0, canvas.width, canvas.height);
        const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/jpeg", 0.92));
        if (!blob) throw new Error(zh ? "无法读取条码照片。" : "Could not read the barcode image.");
        const form = new FormData();
        form.set("image", blob, "barcode.jpg");
        onResult(await request("/staff/mobile/scan/image", "POST", form));
        setReady(false);
        setOpen(false);
      }}>{zh ? "识别运单或标签" : "Read waybill or label"}</Action>
    </>}
  </div>;
}
