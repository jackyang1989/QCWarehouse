"use client";

import { useState } from "react";
import { useLocale } from "./i18n-client";
import { Action } from "./ui";
import type { AiPurposeCode } from "../packages/core/ai-contract";

const statuses: Record<string, [string, string]> = {
  untranslated: ["Untranslated", "未翻译"],
  queued: ["Queued", "已排队"],
  running: ["Generating", "生成中"],
  human_draft: ["Manual draft", "人工草稿"],
  machine_draft: ["Machine draft", "机器草稿"],
  pending_review: ["Awaiting review", "待审核"],
  approved: ["Approved", "已审核"],
  published: ["Published", "已发布"],
  stale: ["Source changed", "原文已更新"],
  failed: ["Failed", "失败"],
  pending_apply: ["Candidate ready", "候选待核对"],
  stale_candidate: ["Candidate out of date", "候选已过期"],
  applied: ["Applied", "已应用"],
  rejected: ["Rejected", "已拒绝"],
  completed: ["Completed", "已完成"],
  paused: ["Paused", "已暂停"],
  partial_failed: ["Some items failed", "部分失败"],
  cancelled: ["Cancelled", "已取消"],
  candidate_ready: ["Candidate ready", "候选待核对"],
  skipped_protected: ["Protected item skipped", "已跳过保护项"],
};

const purposes: Record<AiPurposeCode, [string, string]> = {
  SUPPORT_INBOUND_TRANSLATE: ["Incoming customer messages", "客户来信翻译"],
  SUPPORT_OUTBOUND_TRANSLATE: ["Outgoing support replies", "客服回复翻译"],
  INSPECTION_REQUIREMENT_TRANSLATE: ["Inspection requirements", "质检要求翻译"],
  INSPECTION_FINDING_TRANSLATE: ["Inspection findings", "质检发现翻译"],
  REPORT_TEXT_LOCALIZE: ["Report text", "报告文案翻译"],
  NOTIFICATION_TRANSLATE: ["Notifications", "通知翻译"],
  KNOWLEDGE_TRANSLATION_DRAFT: ["Knowledge base drafts", "专业知识库译文草稿"],
  CMS_TEMPLATE_TRANSLATION_DRAFT: ["Website and template drafts", "官网与模板译文草稿"],
  TRANSLATION_CONSISTENCY_REVIEW: ["Translation consistency review", "译文一致性检查"],
};

export function translationPurposeLabel(purpose: string, locale: string) {
  const index = locale === "zh-CN" ? 1 : 0;
  const fallback: [string, string] = ["Unknown purpose", "未知用途"];
  return purposes[purpose as AiPurposeCode]?.[index] ?? fallback[index];
}

export function translationStatusLabel(status: string, locale: string) {
  if (!status) return "—";
  const index = locale === "zh-CN" ? 1 : 0;
  const fallback: [string, string] = ["Unknown status", "未知状态"];
  return statuses[status]?.[index] ?? fallback[index];
}

export function TranslationComparison({
  source, current, candidate, stale, humanLocked, canAct, onApply, onReject,
}: {
  source?: string;
  current: string;
  candidate: string;
  stale: boolean;
  humanLocked: boolean;
  canAct: boolean;
  onApply: (confirm: boolean) => Promise<void>;
  onReject: () => Promise<void>;
}) {
  const { locale } = useLocale();
  const [confirmed, setConfirmed] = useState(false);
  const copy = (en: string, zh: string) => locale === "zh-CN" ? zh : en;
  return <div className="stack translation-comparison">
    {source !== undefined && <div className="translation-text">
      <strong>{copy("Source text", "原文")}</strong>
      <p>{source || "—"}</p>
    </div>}
    <div className="grid cols2 translation-columns">
      <div className="translation-text">
        <strong>{copy("Current translation", "当前译文")}</strong>
        <p>{current || "—"}</p>
      </div>
      <div className="translation-text">
        <strong>{copy("AI candidate", "候选译文")}</strong>
        <p>{candidate || "—"}</p>
      </div>
    </div>
    {stale && <p className="notice" role="status">
      {copy("The source has changed. Request a new translation before applying a candidate.", "原文已更新，请生成新的候选译文。")}
    </p>}
    {canAct && candidate && <div className="stack">
      {humanLocked && !stale && <label className="checkrow">
        <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
        {copy("Use this candidate in a new draft and submit it for review.", "确认使用此候选创建新草稿，并重新提交审核。")}
      </label>}
      <div className="form-actions">
        {!stale && <Action sm primary disabled={humanLocked && !confirmed} run={() => onApply(confirmed)}>
          {copy("Create draft from candidate", "用候选创建草稿")}
        </Action>}
        <Action sm run={onReject}>{copy("Reject candidate", "拒绝候选")}</Action>
      </div>
    </div>}
  </div>;
}
