"use client";

import { useState } from "react";
import type { CommerceVariant } from "../packages/core/commerce-variants";

const identityFields = [
  ["sku_code", "商品 SKU", "Product SKU", 120],
  ["color", "颜色", "Color", 120],
  ["size", "尺码", "Size", 120],
  ["supplier_alias", "供应商别名", "Supplier alias", 160],
  ["purchase_order_ref", "采购单号", "Purchase order reference", 120],
] as const;

export function CustomerVariantEditor({ value, quantity, busy, zh, onDirty, onSave }: {
  value: CommerceVariant[];
  quantity: number;
  busy: boolean;
  zh: boolean;
  onDirty: (dirty: boolean) => void;
  onSave: (rows: CommerceVariant[]) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<CommerceVariant[] | null>(null);
  const rows = draft ?? value;
  const assigned = rows.reduce((sum, row) => sum + row.inspection_qty, 0);
  const ready = !rows.length || (assigned <= 100_000 && rows.every(row =>
    Number.isInteger(row.inspection_qty) && row.inspection_qty > 0 &&
    Boolean(row.sku_code?.trim() || (row.color?.trim() && row.size?.trim()))));

  function edit(next: CommerceVariant[]) {
    setDraft(next);
    onDirty(true);
  }

  function discard() {
    setDraft(null);
    onDirty(false);
  }

  return <details className="stack-sm">
    <summary>{zh ? "按 SKU、颜色或尺码区分检测件" : "Specify variants for inspection"} {value.length > 0 && `(${value.length})`}</summary>
    <p className="small muted">
      {zh ? "按需填写。每个变体填 SKU 或同时填颜色与尺码，保存后按这些件数核价。"
        : "Optional. Enter a SKU or both color and size. Saved quantities set the group's inspection scope."}
    </p>
    {rows.map((row, index) =>
      <fieldset className="card flat stack-sm" key={row.variant_id} disabled={busy}>
        <legend>{zh ? `变体 ${index + 1}` : `Variant ${index + 1}`}</legend>
        <div className="fields three">
          {identityFields.map(([key, cn, en, limit]) => <label key={key}>
            {zh ? cn : en}
            <input maxLength={limit} value={row[key] ?? ""} onChange={event => {
              const value = event.target.value;
              edit(rows.map(entry => entry.variant_id === row.variant_id ? { ...entry, [key]: value } : entry));
            }} />
          </label>)}
          <label>{zh ? "拟检件数" : "Inspection quantity"}
            <input type="number" min={1} max={100000} step={1} value={row.inspection_qty || ""} onChange={event => {
              const inspection_qty = Number(event.target.value);
              edit(rows.map(entry => entry.variant_id === row.variant_id ? { ...entry, inspection_qty } : entry));
            }} />
          </label>
        </div>
        <div><button className="button sm" type="button" onClick={() => edit(rows.filter(entry => entry.variant_id !== row.variant_id))}>
          {zh ? "移除此变体" : "Remove variant"}
        </button></div>
      </fieldset>,
    )}
    <div className="row">
      <button className="button sm" type="button" disabled={busy || rows.length >= 200}
        onClick={() => edit([...rows, { variant_id: crypto.randomUUID(), inspection_qty: 1 }])}>
        {zh ? "添加变体" : "Add variant"}
      </button>
      {rows.length > 0 && <span className="small" role="status">{zh ? `已分配 ${assigned} 件 · 当前委托 ${quantity} 件` : `${assigned} allocated · ${quantity} currently in group`}</span>}
      {draft && <>
        <button className="button sm primary" type="button" disabled={busy || !ready}
          onClick={async () => { if (await onSave(rows)) discard(); }}>
          {rows.length > 0 && assigned !== quantity
            ? (zh ? `保存变体并将拟检件数改为 ${assigned}` : `Save variants and set inspection quantity to ${assigned}`)
            : (zh ? "保存变体" : "Save variants")}
        </button>
        <button className="button sm" type="button" disabled={busy} onClick={discard}>
          {zh ? "取消更改" : "Discard changes"}
        </button>
      </>}
    </div>
  </details>;
}
