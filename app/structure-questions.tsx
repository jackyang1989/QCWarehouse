"use client";

import type { StructureQuestion } from "../packages/core/pricing-engine";
import { useLocale } from "./locale-context";

export function StructureQuestions({ questions, answers, onChange, disabled }: {
  questions: readonly StructureQuestion[];
  answers: Record<string, unknown>;
  onChange: (answers: Record<string, unknown>) => void;
  disabled?: boolean;
}) {
  const { locale } = useLocale();
  const zh = locale === "zh-CN";
  return <fieldset className="field" disabled={disabled}>
    <legend>{zh ? "核价所需的商品结构" : "Construction details for pricing"}</legend>
    <div className="fields">
      {questions.map(question => <label key={question.key}>
        {zh ? question.label_zh : question.label_en}
        <select value={typeof answers[question.key] === "boolean" ? String(answers[question.key]) : ""}
          onChange={event => {
            const updated = { ...answers };
            if (event.target.value) updated[question.key] = event.target.value === "true";
            else delete updated[question.key];
            onChange(updated);
          }}>
          <option value="">{zh ? "待确认" : "Not yet confirmed"}</option>
          <option value="true">{zh ? "有" : "Yes"}</option>
          <option value="false">{zh ? "没有" : "No"}</option>
        </select>
      </label>)}
    </div>
  </fieldset>;
}
