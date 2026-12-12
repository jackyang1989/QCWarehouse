"use client";

import { useEffect, useRef, useState } from "react";
import { Action, ErrorBlock, Panel, request, Tag, type Row } from "./ui";
import { useLocale } from "./i18n-client";
import { TranslationComparison, translationStatusLabel } from "./translation-comparison";
import type { AiPurposeCode } from "../packages/core/ai-contract";
import type { Actor } from "../packages/core/common";
import { partitionTranslationFields } from "../packages/core/translation-fields";

export type BilingualFieldSpec = {
  field_key: string;
  label: string;
  source_text: string;
  source_revision?: number;
  placeholders?: string[];
};

const DYN_TONE: Record<string, "green" | "blue" | "yellow" | "red" | "gray"> = {
  published: "green",
  approved: "blue",
  pending_review: "yellow",
  human_draft: "blue",
  machine_draft: "yellow",
  queued: "yellow",
  stale: "red",
  failed: "red",
  untranslated: "gray",
};

export function BilingualEntityPanel({
  entityType,
  entityId,
  entityLabel,
  purposeCode = "KNOWLEDGE_TRANSLATION_DRAFT",
  sourceLocale = "zh-CN",
  targetLocale = "en-US",
  fields,
  actor,
  categoryPublication,
}: {
  entityType: string;
  entityId: string;
  entityLabel: string;
  purposeCode?: AiPurposeCode;
  sourceLocale?: "zh-CN" | "en-US";
  targetLocale?: "en-US" | "zh-CN";
  fields: readonly BilingualFieldSpec[];
  actor?: Actor | Row | null;
  categoryPublication?: {
    allowReview: boolean;
    autoFill: boolean;
    refresh: () => void;
    publish: (translationId:string,key?:string) => Promise<void>;
  };
}) {
  const { locale } = useLocale();
  const copy = (en: string, zh: string) => locale === "zh-CN" ? zh : en;
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [autoFillOnBlur, setAutoFillOnBlur] = useState(categoryPublication?.autoFill ?? true);
  const [draftEdits, setDraftEdits] = useState<Record<string, string>>({});
  const debounceTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const lastHashByKey = useRef<Record<string, string>>({});
  const loadSeq = useRef(0);
  const mounted = useRef(true);
  const objectEpoch = useRef(0);

  function clearPendingTimers() {
    for (const timer of Object.values(debounceTimers.current)) {
      clearTimeout(timer);
    }
    debounceTimers.current = {};
  }

  function clearDraftField(fieldKey: string) {
    setDraftEdits((prev) => {
      if (!(fieldKey in prev)) return prev;
      const next = { ...prev };
      delete next[fieldKey];
      return next;
    });
  }

  async function loadTranslations() {
    const seq = ++loadSeq.current;
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({
        entity_type: entityType,
        entity_id: entityId,
        locale: targetLocale,
      });
      const res = (await request(`/staff/admin/i18n/translations?${qs.toString()}`)) as { translations: Row[] };
      if (!mounted.current || loadSeq.current !== seq) return;
      setRows(res.translations ?? []);
      categoryPublication?.refresh();
    } catch (e) {
      if (!mounted.current || loadSeq.current !== seq) return;
      setError(e);
    } finally {
      if (mounted.current && loadSeq.current === seq) {
        setLoading(false);
      }
    }
  }

  useEffect(() => {
    mounted.current = true;
    ++objectEpoch.current;
    clearPendingTimers();
    setRows([]);
    lastHashByKey.current = {};
    setDraftEdits({});
    setBanner(null);
    void loadTranslations();
    return () => {
      mounted.current = false;
      ++objectEpoch.current;
      clearPendingTimers();
    };
  }, [entityType, entityId, targetLocale]);

  const latestByField = new Map<string, Row>();
  for (const r of rows) {
    const fk = String(r.field_key);
    const prev = latestByField.get(fk);
    if (!prev || Number(r.revision) > Number(prev.revision)) {
      latestByField.set(fk, r);
    }
  }

  function triggerDebouncedAutoBlur(f: BilingualFieldSpec) {
    if (!autoFillOnBlur || !f.source_text.trim() || latestByField.get(f.field_key)?.translated_text || draftEdits[f.field_key]?.trim()) return;
    const dedupeSig = `${entityId}:${f.field_key}:${f.source_revision ?? 1}:${f.source_text.trim()}`;
    if (lastHashByKey.current[f.field_key] === dedupeSig) return;
    const existingTimer = debounceTimers.current[f.field_key];
    if (existingTimer) clearTimeout(existingTimer);

    const objectGeneration = objectEpoch.current;
    const capturedEntityId = entityId;
    debounceTimers.current[f.field_key] = setTimeout(async () => {
      delete debounceTimers.current[f.field_key];
      lastHashByKey.current[f.field_key] = dedupeSig;
      try {
        const res = (await request("/staff/admin/translations/request", "POST", {
          mode: "auto_blur",
          purpose_code: purposeCode,
          entity_type: entityType,
          entity_id: capturedEntityId,
          source_locale: sourceLocale,
          target_locale: targetLocale,
          fields: [
            {
              field_key: f.field_key,
              source_revision: f.source_revision ?? 1,
              source_text: f.source_text,
              placeholders: f.placeholders ?? [],
            },
          ],
        })) as { manual_fallback?: boolean; queued?: boolean; glossary_applied?: unknown[] };
        if (!mounted.current || objectGeneration !== objectEpoch.current) return;
        setBanner(requestResult(res));
        await loadTranslations();
      } catch (e) {
        if (mounted.current && objectGeneration === objectEpoch.current) {
          delete lastHashByKey.current[f.field_key];
          setError(e);
        }
      }
    }, 600);
  }

  function requestResult(res: { queued?: boolean; manual_fallback?: boolean; glossary_applied?: unknown[]; deduplicated?: unknown[] }) {
    if (res.manual_fallback) return copy("Automatic translation is unavailable. You can enter a translation manually.", "自动翻译暂不可用，可以手工填写译文。");
    if (res.queued) return copy("Translation queued. Review the result when it is ready.", "翻译已排队。生成后请核对译文。");
    if (res.glossary_applied?.length) return copy("An approved glossary translation was reused.", "已复用经审核的术语译文。");
    if (res.deduplicated?.length) return copy("Translation is already queued.", "已有翻译任务在排队。");
    return copy("No eligible fields were queued.", "没有可加入队列的字段。");
  }

  const category = entityType === "category_label_draft";
  const canReview = actor?.kind === "staff" && Array.isArray(actor.roles)
    && (actor.roles.includes("reviewer") || actor.roles.includes("super_admin"))
    && (!category || categoryPublication?.allowReview);

  return (
    <Panel
      title={copy(`Translations · ${entityLabel}`, `双语译文 · ${entityLabel}`)}
      subtitle={copy(`Source ${sourceLocale} → target ${targetLocale}`, `原文 ${sourceLocale} → 译文 ${targetLocale}`)}
    >
      <div className="row flexwrap" style={{ gap: 10, marginBottom: 10, alignItems: "center" }}>
        <label style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
          <input
            type="checkbox"
            checked={autoFillOnBlur}
            onChange={(e) => setAutoFillOnBlur(e.target.checked)}
          />
          {copy("Automatically fill missing translations", "自动补全缺失译文")}
        </label>
        <Action
          sm
          run={async () => {
            setError(null);
            const nonEmpty = fields.filter((f) => f.source_text.trim() && !draftEdits[f.field_key]?.trim());
            if (!nonEmpty.length) return;
            let accepted = 0;
            const generation = objectEpoch.current;
            const batches = partitionTranslationFields(nonEmpty);
            try {
              for (const batch of batches) {
                if (!mounted.current || generation !== objectEpoch.current) break;
                const res = (await request("/staff/admin/translations/request", "POST", {
                  mode: "whole_form",
                  purpose_code: purposeCode,
                  entity_type: entityType,
                  entity_id: entityId,
                  source_locale: sourceLocale,
                  target_locale: targetLocale,
                  fields: batch.map((f) => ({
                    field_key: f.field_key,
                    source_revision: f.source_revision ?? 1,
                    source_text: f.source_text,
                    placeholders: f.placeholders ?? [],
                  })),
                })) as { queued?: boolean; manual_fallback?: boolean; glossary_applied?: unknown[]; deduplicated?: unknown[] };
                accepted += batch.length;
                if (mounted.current && generation === objectEpoch.current) {
                  setBanner(batches.length > 1
                    ? copy(`${accepted}/${nonEmpty.length} fields checked. ${requestResult(res)}`,`已处理 ${accepted}/${nonEmpty.length} 个字段。 ${requestResult(res)}`)
                    : requestResult(res));
                }
              }
            } finally {
              if (mounted.current && generation === objectEpoch.current) await loadTranslations();
            }
          }}
        >
          {copy("Translate eligible fields", "翻译表单待处理字段")}
        </Action>
        {canReview && !category && (
          <Action
            sm
            primary
            run={async () => {
              setError(null);
              await request("/staff/admin/translations/publish-entity", "POST", {
                entity_type: entityType,
                entity_id: entityId,
                required_fields: fields.map((f) => f.field_key),
                required_locales: [targetLocale],
              });
              setBanner(copy("The approved translations are published.", "已发布审核通过的译文。"));
              await loadTranslations();
            }}
          >
            {copy("Publish approved translations", "发布已审核的表单译文")}
          </Action>
        )}
        <button type="button" className="button sm" onClick={() => void loadTranslations()} disabled={loading}>
          {copy("Refresh status", "刷新状态")}
        </button>
      </div>

      {error ? <ErrorBlock error={error instanceof Error ? error.message : String(error)} /> : null}
      {banner && <div className="line-note" style={{ marginBottom: 10 }}>{banner}</div>}

      <div className="stack" style={{ gap: 12 }}>
        {fields.map((f) => {
          const cur = latestByField.get(f.field_key);
          const curStatus = String(cur?.status ?? "untranslated");
          const curText = String(cur?.translated_text ?? "");
          const candText = cur?.candidate_text ? String(cur.candidate_text) : "";
          const candStatus = cur?.candidate_status ? String(cur.candidate_status) : "";
          const editVal = draftEdits[f.field_key] ?? curText;

          return (
            <div key={f.field_key} style={{ border: "1px solid var(--line, #e2e8f0)", borderRadius: 8, padding: 12 }}>
              <div className="row flexwrap" style={{ justifyContent: "space-between", gap: 8, marginBottom: 6 }}>
                <div>
                  <strong>{f.label}</strong>
                  {cur?.revision ? <span className="muted"> · {copy("Revision", "版本")} {String(cur.revision)}</span> : null}
                </div>
                <div className="row flexwrap" style={{ gap: 6 }}>
                  <Tag tone={DYN_TONE[curStatus] ?? "gray"}>{translationStatusLabel(curStatus, locale)}</Tag>
                  {cur?.human_locked ? <Tag tone="blue">{copy("Human translation locked", "人工译文已锁定")}</Tag> : null}
                  {curStatus === "stale" ? <Tag tone="red">{copy("Source changed", "原文已更新，待重审")}</Tag> : null}
                </div>
              </div>

              <div className="grid cols2 translation-columns form">
                <div className="translation-text" lang={sourceLocale}>
                  <strong>{copy("Source text", "原文")} · {sourceLocale}</strong>
                  <p onBlur={() => triggerDebouncedAutoBlur(f)} tabIndex={0}>{f.source_text || copy("No source text", "尚无原文")}</p>
                </div>
                <label>{copy("Translation", "译文")} · {targetLocale}
                  <textarea
                    lang={targetLocale}
                    maxLength={category ? 100 : undefined}
                    value={editVal}
                    onChange={(e) => setDraftEdits((prev) => ({ ...prev, [f.field_key]: e.target.value }))}
                    onBlur={() => triggerDebouncedAutoBlur(f)}
                  />
                </label>
              </div>

              {candText && (candStatus === "pending_apply" || candStatus === "stale_candidate") && (
                <TranslationComparison
                  key={`${cur?.id}:${candStatus}:${candText}`}
                  current={curText}
                  candidate={candText}
                  stale={candStatus === "stale_candidate"}
                  humanLocked={Boolean(cur?.human_locked)}
                  canAct={Boolean(cur?.id) && !Object.hasOwn(draftEdits, f.field_key)}
                  onApply={async (confirm) => {
                    await request(`/staff/admin/translations/${cur!.id}/apply-candidate`, "POST", {
                      expected_revision: Number(cur!.revision),
                      confirm_overwrite_human_lock: confirm,
                    });
                    setBanner(copy("Candidate saved as a new revision for review.", "候选已另存为新版本，等待审核。"));
                    await loadTranslations();
                  }}
                  onReject={async () => {
                    await request(`/staff/admin/translations/${cur!.id}/reject-candidate`, "POST", {});
                    await loadTranslations();
                  }}
                />
              )}

              <div className="form-actions">
                <Action
                  sm
                  disabled={!f.source_text.trim() || !editVal.trim() || editVal === curText}
                  run={async () => {
                    await request("/staff/admin/i18n/translations", "POST", {
                      entity_type: entityType,
                      entity_id: entityId,
                      field_key: f.field_key,
                      locale: targetLocale,
                      source_locale: sourceLocale,
                      source_revision: f.source_revision ?? 1,
                      source_text: f.source_text,
                      translated_text: editVal,
                      translator_kind: "human",
                      submit_for_review: true,
                    });
                    clearDraftField(f.field_key);
                    setBanner(copy("Manual translation submitted for review.", "人工译文已提交审核。"));
                    await loadTranslations();
                  }}
                >
                  {copy("Submit manual translation", "提交人工译文")}
                </Action>
                <Action
                  sm
                  disabled={!f.source_text.trim()}
                  run={async () => {
                    const res = (await request("/staff/admin/translations/request", "POST", {
                      mode: "single_field",
                      purpose_code: purposeCode,
                      entity_type: entityType,
                      entity_id: entityId,
                      source_locale: sourceLocale,
                      target_locale: targetLocale,
                      fields: [
                        {
                          field_key: f.field_key,
                          source_revision: f.source_revision ?? 1,
                          source_text: f.source_text,
                          placeholders: f.placeholders ?? [],
                        },
                      ],
                    })) as { queued?: boolean; glossary_applied?: unknown[] };
                    setBanner(requestResult(res));
                    await loadTranslations();
                  }}
                >
                  {copy("Translate field", "翻译此字段")}
                </Action>
                {category && categoryPublication && canReview && cur?.id && cur.created_by !== actor?.id && curStatus==="approved" && (
                  <Action key={cur.id} primary idempotent disabled={editVal !== curText || loading || !!error}
                    run={key=>categoryPublication.publish(cur.id,key)}>
                    {copy("Publish both category names", "发布中英文类目名称")}
                  </Action>
                )}
                {canReview && cur?.id && cur.created_by !== actor?.id && (!category || editVal===curText)
                  && ["human_draft", "machine_draft", "pending_review"].includes(curStatus) && (
                  <>
                    <Action
                      sm
                      run={async () => {
                        await request(`/staff/admin/i18n/translations/${cur.id}/decide`, "POST", { decision: "approve" });
                        setBanner(copy("Translation approved.", "译文已审核通过。"));
                        await loadTranslations();
                      }}
                    >
                      {copy("Approve translation", "审核通过")}
                    </Action>
                    {category && <Action sm run={async () => {
                      await request(`/staff/admin/i18n/translations/${cur.id}/decide`, "POST", {decision:"reject"});
                      setBanner(copy("Translation returned. Submit a revised translation for review.", "已退回译文，修订后请重新提交审核。"));
                      await loadTranslations();
                    }}>{copy("Return for revision", "退回修改")}</Action>}
                    <Action
                      sm
                      run={async () => {
                        await request(`/staff/admin/i18n/translations/${cur.id}/decide`, "POST", { decision: "lock_human" });
                        setBanner(copy("Translation locked.", "译文已锁定。"));
                        await loadTranslations();
                      }}
                    >
                      {copy("Lock translation", "锁定人工译文")}
                    </Action>
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </Panel>
  );
}
