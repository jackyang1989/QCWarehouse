"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { localizeErrorCode } from "../packages/core/i18n/messages";
import { useLocale } from "./i18n-client";
import { request, RequestError, Tag } from "./ui";

type ProductHistoryRow = {
  id: string;
  catalog_product_type_id: string;
  catalog_code: string;
  category_slug: string;
  catalog_name_en: string;
  catalog_name_zh: string;
  display_alias: string | null;
  notes: string | null;
  supplier_alias: string | null;
  external_sku_ref: string | null;
  default_module_codes: string[];
  spec_snapshot: Record<string, unknown>;
  provenance: string;
  current_sellable: boolean;
  linked_order_public_no: string | null;
  linked_order_state: string | null;
  favorite: boolean;
  archived: boolean;
  candidate_same_category_ids?: string[];
};

export function CustomerProductHistory() {
  const { locale } = useLocale();
  const zh = locale === "zh-CN";

  const [items, setItems] = useState<ProductHistoryRow[]>([]);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [err, setErr] = useState("");
  const [notice, setNotice] = useState("");
  const [editingAlias, setEditingAlias] = useState<Record<string, string>>({});

  async function loadHistory(showArchived = includeArchived) {
    setLoading(true);
    setErr("");
    try {
      const res = await request(`/me/product-history?include_archived=${showArchived ? "1" : "0"}`);
      setItems(Array.isArray(res?.items) ? res.items : []);
    } catch (e) {
      setErr(
        e instanceof RequestError
          ? localizeErrorCode(e.code, locale, e.message)
          : String(e),
      );
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadHistory(includeArchived);
  }, [includeArchived]);

  async function patchItem(id: string, body: Record<string, unknown>) {
    setBusyId(id);
    setErr("");
    setNotice("");
    try {
      await request(`/me/product-history/${id}`, "PATCH", body);
      await loadHistory();
    } catch (e) {
      setErr(
        e instanceof RequestError
          ? localizeErrorCode(e.code, locale, e.message)
          : String(e),
      );
    } finally {
      setBusyId(null);
    }
  }

  async function splitItem(row: ProductHistoryRow) {
    setBusyId(row.id);
    setErr("");
    setNotice("");
    try {
      const alias = `${row.display_alias || (zh ? row.catalog_name_zh : row.catalog_name_en)} (Variant)`;
      await request(`/me/product-history/${row.id}/split`, "POST", {
        display_alias: alias,
        rationale: "Customer explicit split to preserve separate supplier/batch history",
      });
      await loadHistory();
      setNotice(
        zh ? "已显式拆分为独立历史记录（未覆盖原记录）。" : "Split into an independent product history record.",
      );
    } catch (e) {
      setErr(
        e instanceof RequestError
          ? localizeErrorCode(e.code, locale, e.message)
          : String(e),
      );
    } finally {
      setBusyId(null);
    }
  }

  async function reorderFromHistory(row: ProductHistoryRow) {
    setBusyId(row.id);
    setErr("");
    setNotice("");
    try {
      const res = await request("/cart/from-history", "POST", {
        history_product_id: row.id,
        expected_inbound_qty: 1,
        purchased_base_inspection_qty: 1,
        reuse_modules: true,
        reuse_spec_snapshot: true,
      });
      const skipped = Array.isArray(res.skipped_unavailable_modules) ? res.skipped_unavailable_modules : [];
      setNotice(
        skipped.length > 0
          ? zh
            ? `已加入购物车并按现行价格重算（跳过已下线/未批准模块：${skipped.join(", ")}）`
            : `Added to cart and repriced live (skipped unavailable modules: ${skipped.join(", ")}).`
          : zh
            ? "已按当前有效目录与价格加入购物车，可前往 /cart 继续配置。"
            : "Added to cart with live pricing; continue in /cart.",
      );
    } catch (e) {
      setErr(
        e instanceof RequestError
          ? localizeErrorCode(e.code, locale, e.message)
          : String(e),
      );
    } finally {
      setBusyId(null);
    }
  }

  const visibleItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((item) => {
      if (favoritesOnly && !item.favorite) return false;
      if (!q) return true;
      return (
        (item.display_alias ?? "").toLowerCase().includes(q) ||
        item.catalog_name_en.toLowerCase().includes(q) ||
        item.catalog_name_zh.toLowerCase().includes(q) ||
        (item.supplier_alias ?? "").toLowerCase().includes(q) ||
        (item.external_sku_ref ?? "").toLowerCase().includes(q)
      );
    });
  }, [items, favoritesOnly, search]);

  return (
    <section className="stack">
      <div className="panel stack-sm">
        <div className="card-head">
          <div>
            <h1>{zh ? "历史商品 (Product History)" : "Product History"}</h1>
            <p className="muted">
              {zh
                ? "仅由已核实付款及授权业务自动沉淀；同品类同尺码绝不自动合并，复购时始终按当前目录能力与最新价格重算。"
                : "Precipitated only from verified paid orders and confirmed items. Distinct batches/suppliers never auto-merge; reordering always reprices against live catalog & rates."}
            </p>
          </div>
          <Link className="button primary sm" href="/cart">
            {zh ? "打开质检购物车 →" : "Open Cart →"}
          </Link>
        </div>

        <div className="row" style={{ gap: 10, flexWrap: "wrap", alignItems: "center" }}>
          <input
            type="search"
            placeholder={zh ? "搜索别名、品类、供应商或 SKU…" : "Search alias, category, supplier, or SKU…"}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={{ flex: "1 1 220px" }}
          />
          <label className="row small" style={{ gap: 6 }}>
            <input type="checkbox" checked={favoritesOnly} onChange={(e) => setFavoritesOnly(e.target.checked)} />
            <span>{zh ? "仅收藏" : "Favorites only"}</span>
          </label>
          <label className="row small" style={{ gap: 6 }}>
            <input type="checkbox" checked={includeArchived} onChange={(e) => setIncludeArchived(e.target.checked)} />
            <span>{zh ? "显示已归档" : "Include archived"}</span>
          </label>
        </div>
      </div>

      {err && (
        <div className="panel" role="alert" style={{ borderColor: "#d9534f" }}>
          {err}
        </div>
      )}
      {notice && (
        <div className="panel" role="status" style={{ borderColor: "#2e7d32" }}>
          {notice} <Link href="/cart">{zh ? "前往购物车 →" : "Go to Cart →"}</Link>
        </div>
      )}

      {loading ? (
        <div className="panel muted">{zh ? "正在加载历史商品…" : "Loading Product History…"}</div>
      ) : visibleItems.length === 0 ? (
        <div className="panel muted">
          {zh
            ? "暂无符合条件的历史商品。正常新订单可直接在标准目录中选择，无需先行建档。"
            : "No matching product history items. New orders never require creating product records beforehand."}
        </div>
      ) : (
        <div className="grid cols2">
          {visibleItems.map((row) => (
            <div key={row.id} className="panel stack-xs">
              <div className="row" style={{ justifyContent: "space-between", alignItems: "start" }}>
                <div>
                  <strong>{row.display_alias || (zh ? row.catalog_name_zh : row.catalog_name_en)}</strong>
                  <div className="small muted">
                    {zh ? row.catalog_name_zh : row.catalog_name_en} ({row.catalog_code})
                  </div>
                </div>
                <div className="row" style={{ gap: 6 }}>
                  <Tag tone="outline">{row.provenance}</Tag>
                  {row.archived && <Tag tone="gray">{zh ? "已归档" : "Archived"}</Tag>}
                </div>
              </div>

              <div className="small muted">
                {row.supplier_alias && <span>{zh ? "供应商：" : "Supplier: "}{row.supplier_alias} · </span>}
                {row.external_sku_ref && <span>SKU: {row.external_sku_ref} · </span>}
                {row.linked_order_public_no && <span>{zh ? "来源订单：" : "Source: "}{row.linked_order_public_no}</span>}
              </div>

              <div className="small">
                {zh ? "默认复用模块：" : "Saved Modules:"}{" "}
                {row.default_module_codes.length > 0 ? row.default_module_codes.join(", ") : "M01"}
              </div>

              <div className="row" style={{ gap: 6, alignItems: "center" }}>
                <input
                  type="text"
                  placeholder={zh ? "修改备注别名…" : "Rename alias…"}
                  value={editingAlias[row.id] ?? row.display_alias ?? ""}
                  onChange={(e) => setEditingAlias((prev) => ({ ...prev, [row.id]: e.target.value }))}
                  style={{ flex: 1 }}
                />
                <button
                  type="button"
                  className="button sm ghost"
                  disabled={busyId === row.id}
                  onClick={() => void patchItem(row.id, { display_alias: (editingAlias[row.id] ?? "").trim() || null })}
                >
                  {zh ? "保存别名" : "Save"}
                </button>
              </div>

              <div className="actions">
                <button
                  type="button"
                  className="button sm primary"
                  disabled={busyId === row.id || !row.current_sellable || row.archived}
                  onClick={() => void reorderFromHistory(row)}
                >
                  {zh ? "按现价一键复购" : "Reorder with Live Pricing"}
                </button>
                <button
                  type="button"
                  className="button sm ghost"
                  disabled={busyId === row.id}
                  onClick={() => void patchItem(row.id, { favorite: !row.favorite })}
                >
                  {row.favorite ? (zh ? "取消收藏" : "Unfavorite") : zh ? "收藏" : "Favorite"}
                </button>
                <button
                  type="button"
                  className="button sm ghost"
                  disabled={busyId === row.id}
                  onClick={() => void splitItem(row)}
                >
                  {zh ? "显式拆分" : "Split"}
                </button>
                <button
                  type="button"
                  className="button sm ghost"
                  disabled={busyId === row.id}
                  onClick={() => void patchItem(row.id, { archived: !row.archived })}
                >
                  {row.archived ? (zh ? "恢复" : "Restore") : zh ? "归档" : "Archive"}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
