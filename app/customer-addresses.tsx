"use client";

import { useMemo, useState } from "react";
import { Empty, ErrorBlock, Panel, request, RequestError, Table, Tag, useLoad, type Row } from "./ui";

const ADDRESS_TYPE_LABELS: Record<string, string> = {
  freight_forwarder: "Freight Forwarder",
  supplier_return: "Supplier Return Address",
  other_domestic: "Other Domestic Address",
  international_billing: "International Billing / Overseas",
};

type RegionOption = {
  id: string;
  name_zh: string;
  name_en: string;
  official_code: string;
  level: string;
  is_terminal_official?: boolean;
};

export function CustomerAddressBookPage({ customerId }: { customerId: string }) {
  const [typeFilter, setTypeFilter] = useState<string>("");
  const [includeArchived, setIncludeArchived] = useState<boolean>(false);
  const queryUrl = `/me/addresses?${new URLSearchParams({
    ...(typeFilter ? { address_type: typeFilter } : {}),
    ...(includeArchived ? { include_archived: "true" } : {}),
  }).toString()}`;
  const listLoad = useLoad(queryUrl);
  const [selectedId, setSelectedId] = useState<string>("");
  const detailLoad = useLoad(selectedId ? `/me/addresses/${selectedId}` : null);

  // Region dropdown cascades (never mixes separate static copy)
  const provincesLoad = useLoad("/regions/children?level=province&limit=100");
  const [provinceId, setProvinceId] = useState<string>("");
  const prefecturesLoad = useLoad(provinceId ? `/regions/children?parent_id=${provinceId}&limit=100` : null);
  const [prefectureId, setPrefectureId] = useState<string>("");
  const countiesLoad = useLoad(prefectureId ? `/regions/children?parent_id=${prefectureId}&limit=100` : null);
  const [countyId, setCountyId] = useState<string>("");

  // Form & smart paste state (explicitly NO standalone member_code / insert_position fields per §59.1)
  const [editingId, setEditingId] = useState<string>("");
  const [editingRevision, setEditingRevision] = useState<number>(1);
  const [addressType, setAddressType] = useState<string>("freight_forwarder");
  const [nickname, setNickname] = useState<string>("");
  const [isDefaultForwarder, setIsDefaultForwarder] = useState<boolean>(false);
  const [rawPaste, setRawPaste] = useState<string>("");
  const [recipientName, setRecipientName] = useState<string>("");
  const [contactPhoneRaw, setContactPhoneRaw] = useState<string>("");
  const [detailAddress, setDetailAddress] = useState<string>("");
  const [postalCode, setPostalCode] = useState<string>("");
  const [deliveryNote, setDeliveryNote] = useState<string>("");
  const [marketScope, setMarketScope] = useState<"cn_mainland" | "hk_mo_tw" | "international">("cn_mainland");
  const [parseResult, setParseResult] = useState<Row | null>(null);
  const [confirmed, setConfirmed] = useState<boolean>(false);
  const [busy, setBusy] = useState<boolean>(false);
  const [notice, setNotice] = useState<string>("");
  const [formError, setFormError] = useState<Error | null>(null);

  // Archive modal state for safe default forwarder replacement
  const [archivingEntry, setArchivingEntry] = useState<Row | null>(null);
  const [replacementDefaultId, setReplacementDefaultId] = useState<string>("");
  const [clearDefaultOnArchive, setClearDefaultOnArchive] = useState<boolean>(false);

  const items: Row[] = Array.isArray(listLoad.data?.items) ? listLoad.data.items : [];
  const activeForwarders = useMemo(
    () => items.filter((r) => r.status === "active" && r.address_type === "freight_forwarder"),
    [items],
  );
  const provinceList: RegionOption[] = Array.isArray(provincesLoad.data?.items) ? provincesLoad.data.items : [];
  const directProvinceChildren: RegionOption[] = Array.isArray(prefecturesLoad.data?.items) ? prefecturesLoad.data.items : [];
  const prefectureList: RegionOption[] = directProvinceChildren.filter((x) => x.level === "prefecture");
  const directCountyList: RegionOption[] = directProvinceChildren.filter((x) => x.level === "county");
  const subCountyList: RegionOption[] = Array.isArray(countiesLoad.data?.items) ? countiesLoad.data.items : [];
  const countyList: RegionOption[] = prefectureId ? subCountyList : directCountyList;

  const selectedProvince = provinceList.find((p) => p.id === provinceId);
  const selectedPrefecture = prefectureList.find((p) => p.id === prefectureId);
  const selectedCounty = countyList.find((c) => c.id === countyId);

  const previewShippingText = useMemo(() => {
    const regionStr = [selectedProvince?.name_zh, selectedPrefecture?.name_zh, selectedCounty?.name_zh].filter(Boolean).join("");
    const lines = [
      `收件人：${recipientName || "—"}`,
      `电话：${contactPhoneRaw || "—"}`,
      `地址：${regionStr}${detailAddress || "—"}${postalCode ? `（邮编：${postalCode}）` : ""}`,
    ];
    if (deliveryNote) lines.push(`备注：${deliveryNote}`);
    return lines.join("\n");
  }, [selectedProvince, selectedPrefecture, selectedCounty, recipientName, contactPhoneRaw, detailAddress, postalCode, deliveryNote]);

  function resetForm() {
    setEditingId("");
    setEditingRevision(1);
    setAddressType("freight_forwarder");
    setNickname("");
    setIsDefaultForwarder(false);
    setRawPaste("");
    setRecipientName("");
    setContactPhoneRaw("");
    setProvinceId("");
    setPrefectureId("");
    setCountyId("");
    setDetailAddress("");
    setPostalCode("");
    setDeliveryNote("");
    setMarketScope("cn_mainland");
    setParseResult(null);
    setConfirmed(false);
    setFormError(null);
  }

  function startEdit(detail: Row) {
    setEditingId(String(detail.id));
    setEditingRevision(Number(detail.revision ?? 1));
    setAddressType(String(detail.address_type ?? "freight_forwarder"));
    setNickname(String(detail.nickname ?? ""));
    setIsDefaultForwarder(Boolean(detail.is_default_forwarder));
    setRawPaste(String(detail.raw_input_text ?? ""));
    setRecipientName(String(detail.recipient_name ?? ""));
    setContactPhoneRaw(String(detail.contact_phone_raw ?? ""));
    setProvinceId(detail.province_region_id ? String(detail.province_region_id) : "");
    setPrefectureId(detail.prefecture_region_id ? String(detail.prefecture_region_id) : "");
    setCountyId(detail.county_region_id ? String(detail.county_region_id) : "");
    setDetailAddress(String(detail.detail_address ?? ""));
    setPostalCode(String(detail.postal_code ?? ""));
    setDeliveryNote(String(detail.delivery_note ?? ""));
    setMarketScope((detail.market_scope as "cn_mainland" | "hk_mo_tw" | "international") ?? "cn_mainland");
    setParseResult(null);
    setConfirmed(true);
    setFormError(null);
  }

  async function handleParsePaste() {
    if (!rawPaste.trim()) return;
    setBusy(true);
    setFormError(null);
    try {
      const res = await request("/me/addresses/parse", "POST", { raw_text: rawPaste });
      setParseResult(res);
      setConfirmed(false);
      if (res.recipient_name) setRecipientName(String(res.recipient_name));
      if (res.contact_phone_raw) setContactPhoneRaw(String(res.contact_phone_raw));
      if (res.detail_address) setDetailAddress(String(res.detail_address));
      if (res.postal_code) setPostalCode(String(res.postal_code));
      if (res.market_scope) setMarketScope(res.market_scope);
      if (res.region_path?.province?.id) setProvinceId(String(res.region_path.province.id));
      else setProvinceId("");
      if (res.region_path?.prefecture?.id) setPrefectureId(String(res.region_path.prefecture.id));
      else setPrefectureId("");
      if (res.region_path?.county?.id) setCountyId(String(res.region_path.county.id));
      else setCountyId("");
      setNotice("Address text parsed for your review. Verify highlighted fields and confirm before saving.");
    } catch (err) {
      setFormError(err as Error);
    } finally {
      setBusy(false);
    }
  }

  async function selectAmbiguousCandidate(regionId: string) {
    setBusy(true);
    setFormError(null);
    try {
      const detail = await request(`/regions/${regionId}`);
      const chain: Row[] = Array.isArray(detail.ancestors) ? detail.ancestors : [];
      const prov = chain.find((n) => n.level === "province");
      const pref = chain.find((n) => n.level === "prefecture");
      const cnty = chain.find((n) => n.level === "county") ?? (detail.node?.level === "county" ? detail.node : null);
      setProvinceId(prov ? String(prov.id) : "");
      setPrefectureId(pref ? String(pref.id) : "");
      setCountyId(cnty ? String(cnty.id) : "");
      setNotice(`Region hierarchy updated to ${detail.node?.name_zh ?? "selected region"}. Review and confirm before saving.`);
    } catch (err) {
      setFormError(err as Error);
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveAddress(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setFormError(null);
    try {
      if (!confirmed) {
        throw new RequestError(
          "Please check the confirmation box after reviewing the recipient, phone number, region, and inline forwarder identifier.",
          "CONFIRMATION_REQUIRED",
        );
      }
      const isMainland = marketScope === "cn_mainland";
      const payload = {
        address_type: addressType,
        nickname,
        is_default_forwarder: addressType === "freight_forwarder" ? isDefaultForwarder : false,
        confirmed,
        raw_input_text: rawPaste.trim() || undefined,
        recipient_name: recipientName,
        contact_phone_raw: contactPhoneRaw,
        province_region_id: isMainland ? (provinceId || (editingId ? null : undefined)) : (editingId ? null : undefined),
        prefecture_region_id: isMainland ? (prefectureId || (editingId ? null : undefined)) : (editingId ? null : undefined),
        county_region_id: isMainland ? (countyId || (editingId ? null : undefined)) : (editingId ? null : undefined),
        detail_address: detailAddress,
        postal_code: postalCode || (editingId ? null : undefined),
        delivery_note: deliveryNote || (editingId ? null : undefined),
        market_scope: marketScope,
      };
      if (editingId) {
        const updated = await request(`/me/addresses/${editingId}`, "PATCH", {
          revision: editingRevision,
          ...payload,
        });
        setSelectedId(String(updated.id));
        setNotice(`Address updated (${updated.nickname}). Existing confirmed/paid shipments remain locked to their original immutable snapshot.`);
      } else {
        const created = await request("/me/addresses", "POST", payload);
        setSelectedId(String(created.id));
        setNotice(`Saved new address (${created.nickname}) with immutable snapshot ${String(created.latest_snapshot_id).slice(0, 8)}.`);
      }
      resetForm();
      listLoad.reload();
      if (selectedId) detailLoad.reload();
    } catch (err) {
      setFormError(err as Error);
    } finally {
      setBusy(false);
    }
  }

  async function handleSetDefault(entryId: string, rev: number) {
    setBusy(true);
    setFormError(null);
    try {
      await request(`/me/addresses/${entryId}/default`, "POST", { revision: rev });
      setNotice("Default freight forwarder updated.");
      listLoad.reload();
      if (selectedId === entryId) detailLoad.reload();
    } catch (err) {
      setFormError(err as Error);
    } finally {
      setBusy(false);
    }
  }

  async function handleArchiveConfirm() {
    if (!archivingEntry) return;
    setBusy(true);
    setFormError(null);
    try {
      await request(`/me/addresses/${archivingEntry.id}/archive`, "POST", {
        revision: archivingEntry.revision,
        replacement_default_id: archivingEntry.is_default_forwarder && replacementDefaultId ? replacementDefaultId : undefined,
        clear_default: archivingEntry.is_default_forwarder && clearDefaultOnArchive ? true : undefined,
      });
      setNotice(`Archived address "${archivingEntry.nickname}". Historical dispatch snapshots remain intact.`);
      setArchivingEntry(null);
      setReplacementDefaultId("");
      setClearDefaultOnArchive(false);
      listLoad.reload();
    } catch (err) {
      setFormError(err as Error);
    } finally {
      setBusy(false);
    }
  }

  const lowConfidence = new Set<string>(Array.isArray(parseResult?.low_confidence_fields) ? parseResult.low_confidence_fields : []);

  return (
    <section key={customerId} style={{ display: "grid", gap: 14 }}>
      <Panel
        title="PAGE-C26 · Address Book & Shipping Snapshots"
        subtitle="Manage multiple Freight Forwarder, Supplier Return, Domestic Delivery, and International Billing addresses. Editing or archiving preserves historical dispatch and quote snapshots verbatim."
      >
        <div className="notice small">
          <strong>Forwarder Identifier Preservation:</strong> Paste your complete Chinese forwarder instructions directly. Any member code stays verbatim inside the <strong>Recipient Name</strong> or <strong>Detail Address</strong> (no separate mandatory Member ID column).
        </div>
        {notice && <div className="notice" style={{ marginTop: 8 }}>{notice}</div>}
        {formError && <ErrorBlock error={formError.message} />}
        {listLoad.error && <ErrorBlock error={listLoad.error} />}
      </Panel>

      <div style={{ display: "grid", gridTemplateColumns: "minmax(340px, 1.15fr) minmax(320px, 1fr)", gap: 14, alignItems: "start" }}>
        <Panel
          title={editingId ? "Edit Address Book Entry (Creates New Snapshot Revision)" : "Add New Address / Paste Chinese Shipping Info"}
        >
          <div style={{ display: "grid", gap: 10 }}>
            <div>
              <label className="small muted">Smart Paste Chinese Address (Optional multi-line or single-line text)</label>
              <textarea
                rows={3}
                value={rawPaste}
                onChange={(e) => {
                  setRawPaste(e.target.value);
                  setConfirmed(false);
                }}
                placeholder="Example: 张伟(CW8899) 13812345678 广东省深圳市宝安区福永街道88号(入库码CW8899)"
                style={{ width: "100%", marginTop: 4 }}
              />
              <div className="actions" style={{ marginTop: 6 }}>
                <button type="button" className="button sm primary" disabled={busy || !rawPaste.trim()} onClick={() => void handleParsePaste()}>
                  Parse Chinese Address
                </button>
                {editingId && (
                  <button type="button" className="button sm" onClick={resetForm}>
                    Cancel Edit
                  </button>
                )}
              </div>
            </div>

            {parseResult && (
              <div className="notice small" style={{ display: "grid", gap: 6 }}>
                <div>
                  <strong>Parse Review:</strong>{" "}
                  {parseResult.ready_for_dispatch ? (
                    <Tag tone="green">Domestic Dispatch Ready</Tag>
                  ) : (
                    <Tag tone="yellow">Needs Manual Verification</Tag>
                  )}
                  {Array.isArray(parseResult.warnings) && parseResult.warnings.length > 0 && (
                    <span className="muted" style={{ marginLeft: 8 }}>
                      Warnings: {parseResult.warnings.join(", ")}
                    </span>
                  )}
                </div>
                {Array.isArray(parseResult.candidates) && parseResult.candidates.length > 0 && (
                  <div>
                    <div className="small">Ambiguous or conflicting region candidates — pick the correct one:</div>
                    <div className="actions" style={{ flexWrap: "wrap", marginTop: 4 }}>
                      {parseResult.candidates.map((cand: Row) => (
                        <button
                          key={String(cand.region_id)}
                          type="button"
                          className="button sm"
                          onClick={() => void selectAmbiguousCandidate(String(cand.region_id))}
                        >
                          {cand.path_zh} ({cand.official_code})
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                {Array.isArray(parseResult.possible_duplicates) && parseResult.possible_duplicates.length > 0 && (
                  <div className="small" style={{ color: "#b45309" }}>
                    Possible duplicate active address detected: {parseResult.possible_duplicates.map((d: Row) => `${d.nickname} (${d.phone_masked})`).join("; ")}
                  </div>
                )}
              </div>
            )}

            <form onSubmit={(e) => void handleSaveAddress(e)} style={{ display: "grid", gap: 8 }}>
              <label>
                Address Type
                <select
                  value={addressType}
                  onChange={(e) => {
                    const nextType = e.target.value;
                    setAddressType(nextType);
                    if (nextType !== "freight_forwarder" && isDefaultForwarder) {
                      setIsDefaultForwarder(false);
                    }
                    if (nextType === "international_billing") {
                      setMarketScope("international");
                    } else if (marketScope === "international") {
                      setMarketScope("cn_mainland");
                    }
                  }}
                  style={{ width: "100%" }}
                >
                  {Object.entries(ADDRESS_TYPE_LABELS).map(([k, label]) => (
                    <option key={k} value={k}>{label}</option>
                  ))}
                </select>
              </label>

              <label>
                Nickname / Label
                <input required value={nickname} onChange={(e) => setNickname(e.target.value)} placeholder="e.g. Shenzhen Baoan Forwarder A" style={{ width: "100%" }} />
              </label>

              <label style={{ borderColor: lowConfidence.has("recipient_name") ? "#d97706" : undefined }}>
                Recipient Name (keep inline forwarder code if given)
                <input required value={recipientName} onChange={(e) => setRecipientName(e.target.value)} placeholder="e.g. 张伟(CW8899)" style={{ width: "100%" }} />
              </label>

              <label style={{ borderColor: lowConfidence.has("contact_phone_raw") ? "#d97706" : undefined }}>
                Contact Phone (unmasked mobile or landline; never masked ****)
                <input required value={contactPhoneRaw} onChange={(e) => setContactPhoneRaw(e.target.value)} placeholder="e.g. 13812345678 or 0755-82345678-102" style={{ width: "100%" }} />
              </label>

              <label>
                Market Scope
                <select value={marketScope} onChange={(e) => setMarketScope(e.target.value as "cn_mainland" | "hk_mo_tw" | "international")} style={{ width: "100%" }}>
                  <option value="cn_mainland">China Mainland (Standard Domestic Region)</option>
                  <option value="hk_mo_tw">HK / Macau / Taiwan (Chinese Original Preserved; Manual Domestic Exclusion)</option>
                  <option value="international">International Billing / Overseas</option>
                </select>
              </label>

              {marketScope === "cn_mainland" && (
                <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 6 }}>
                  <label>
                    Province
                    <select
                      value={provinceId}
                      onChange={(e) => {
                        setProvinceId(e.target.value);
                        setPrefectureId("");
                        setCountyId("");
                      }}
                      style={{ width: "100%" }}
                    >
                      <option value="">-- Select Province --</option>
                      {provinceList.map((p) => (
                        <option key={p.id} value={p.id}>{p.name_zh} ({p.name_en})</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Prefecture / City
                    <select
                      value={prefectureId}
                      disabled={!provinceId || prefectureList.length === 0}
                      onChange={(e) => {
                        setPrefectureId(e.target.value);
                        setCountyId("");
                      }}
                      style={{ width: "100%" }}
                    >
                      <option value="">{prefectureList.length === 0 && provinceId ? "(Direct Municipality / County-level)" : "-- Select City --"}</option>
                      {prefectureList.map((p) => (
                        <option key={p.id} value={p.id}>{p.name_zh}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    County / District
                    <select value={countyId} disabled={!provinceId || countyList.length === 0} onChange={(e) => setCountyId(e.target.value)} style={{ width: "100%" }}>
                      <option value="">-- Select County --</option>
                      {countyList.map((c) => (
                        <option key={c.id} value={c.id}>{c.name_zh}</option>
                      ))}
                    </select>
                  </label>
                </div>
              )}

              <label style={{ borderColor: lowConfidence.has("detail_address") ? "#d97706" : undefined }}>
                Street / Building / Detail Address (Chinese original preserved)
                <input required value={detailAddress} onChange={(e) => setDetailAddress(e.target.value)} placeholder="福海大道88号A栋 (入库码CW8899)" style={{ width: "100%" }} />
              </label>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                <label>
                  Postal Code (Optional)
                  <input value={postalCode} onChange={(e) => setPostalCode(e.target.value)} placeholder="518103" style={{ width: "100%" }} />
                </label>
                <label>
                  Forwarder / Receiving Note (Optional)
                  <input value={deliveryNote} onChange={(e) => setDeliveryNote(e.target.value)} placeholder="入库请扫条码" style={{ width: "100%" }} />
                </label>
              </div>

              {addressType === "freight_forwarder" && (
                <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <input type="checkbox" checked={isDefaultForwarder} onChange={(e) => setIsDefaultForwarder(e.target.checked)} />
                  Set as Default Freight Forwarder (preselected when dispatching; seller return addresses cannot be default)
                </label>
              )}

              <div className="panel" style={{ background: "rgba(0,0,0,0.03)", padding: 8 }}>
                <div className="small muted">Shipping Text Preview (exact verbatim Chinese text saved to immutable snapshot):</div>
                <pre className="small code" style={{ whiteSpace: "pre-wrap", margin: "4px 0 0" }}>{previewShippingText}</pre>
              </div>

              <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
                I confirm recipient, phone number, region hierarchy, and inline forwarder identification text are accurate.
              </label>

              <button type="submit" className="button primary" disabled={busy}>
                {editingId ? "Save Revision & Mint New Snapshot" : "Confirm & Save to Address Book"}
              </button>
            </form>
          </div>
        </Panel>

        <Panel
          title={`Saved Addresses (${items.length})`}
          badge={
            <div className="actions">
              <select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)}>
                <option value="">All Types</option>
                {Object.entries(ADDRESS_TYPE_LABELS).map(([k, label]) => (
                  <option key={k} value={k}>{label}</option>
                ))}
              </select>
              <label className="small" style={{ display: "flex", gap: 4, alignItems: "center" }}>
                <input type="checkbox" checked={includeArchived} onChange={(e) => setIncludeArchived(e.target.checked)} />
                Show Archived
              </label>
            </div>
          }
        >
          {items.length === 0 ? (
            <Empty>No addresses saved yet. Your first QC order does not require an address book entry.</Empty>
          ) : (
            <Table
              headers={["Nickname & Type", "Recipient & Masked Contact", "Masked Summary", "Default / Usage", "Actions"]}
              rows={items.map((r: Row) => [
                <div key="n">
                  <strong>{r.nickname}</strong>
                  <div className="small muted">{ADDRESS_TYPE_LABELS[r.address_type] ?? r.address_type}</div>
                </div>,
                <div key="rec">
                  <span>{r.recipient_name}</span>
                  <div className="small code muted">{r.phone_masked}</div>
                </div>,
                <span key="sum" className="small">{r.address_summary}</span>,
                <div key="st">
                  {r.is_default_forwarder && <Tag tone="green">Default Forwarder</Tag>}
                  {r.status === "archived" && <Tag tone="gray">Archived</Tag>}
                  {!r.domestic_deliverable && <Tag tone="yellow">Non-Mainland / Manual</Tag>}
                  <div className="small muted">Used {r.usage_count ?? 0}x · v{r.revision}</div>
                </div>,
                <div key="act" className="actions" style={{ flexWrap: "wrap" }}>
                  <button type="button" className="button sm" onClick={() => setSelectedId(String(r.id))}>
                    Inspect / Copy
                  </button>
                  {r.status === "active" && r.address_type === "freight_forwarder" && !r.is_default_forwarder && (
                    <button type="button" className="button sm" disabled={busy} onClick={() => void handleSetDefault(String(r.id), Number(r.revision))}>
                      Set Default
                    </button>
                  )}
                  {r.status === "active" && (
                    <button
                      type="button"
                      className="button sm"
                      onClick={() => {
                        setArchivingEntry(r);
                        setReplacementDefaultId("");
                        setClearDefaultOnArchive(false);
                      }}
                    >
                      Archive
                    </button>
                  )}
                </div>,
              ])}
            />
          )}

          {archivingEntry && (
            <div className="notice" style={{ marginTop: 12, display: "grid", gap: 8 }}>
              <strong>Archive Address: {archivingEntry.nickname}</strong>
              {archivingEntry.is_default_forwarder ? (
                <>
                  <div className="small">
                    This is your current <strong>Default Freight Forwarder</strong>. Select a replacement active freight forwarder OR explicitly clear your default forwarder (supplier return addresses cannot be promoted automatically).
                  </div>
                  <select
                    value={replacementDefaultId}
                    onChange={(e) => {
                      setReplacementDefaultId(e.target.value);
                      if (e.target.value) setClearDefaultOnArchive(false);
                    }}
                  >
                    <option value="">-- Select replacement freight forwarder --</option>
                    {activeForwarders
                      .filter((f) => f.id !== archivingEntry.id)
                      .map((f) => (
                        <option key={String(f.id)} value={String(f.id)}>{f.nickname} ({f.recipient_name})</option>
                      ))}
                  </select>
                  <label className="small" style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    <input
                      type="checkbox"
                      checked={clearDefaultOnArchive}
                      onChange={(e) => {
                        setClearDefaultOnArchive(e.target.checked);
                        if (e.target.checked) setReplacementDefaultId("");
                      }}
                    />
                    Clear default freight forwarder instead (choose explicitly at next dispatch)
                  </label>
                </>
              ) : (
                <div className="small">Archived addresses cannot be selected for new shipments, while historical quotes and orders stay intact.</div>
              )}
              <div className="actions">
                <button type="button" className="button sm primary" disabled={busy} onClick={() => void handleArchiveConfirm()}>
                  Confirm Archive
                </button>
                <button type="button" className="button sm" onClick={() => setArchivingEntry(null)}>
                  Cancel
                </button>
              </div>
            </div>
          )}

          {selectedId && detailLoad.error && <ErrorBlock error={detailLoad.error} />}
          {selectedId && detailLoad.data && (
            <div className="panel" style={{ marginTop: 12, display: "grid", gap: 8 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <strong>Full Address Detail · {detailLoad.data.nickname} (Snapshot {String(detailLoad.data.latest_snapshot_id).slice(0, 8)})</strong>
                <div className="actions">
                  {detailLoad.data.status === "active" && (
                    <button type="button" className="button sm" onClick={() => detailLoad.data && startEdit(detailLoad.data)}>
                      Edit Entry
                    </button>
                  )}
                  <button
                    type="button"
                    className="button sm primary"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(String(detailLoad.data?.formatted_shipping_text ?? ""));
                        setNotice("Full Chinese shipping text copied to clipboard.");
                      } catch {
                        setNotice("Copy failed — copy directly from the preview box below.");
                      }
                    }}
                  >
                    Copy Full Chinese Address
                  </button>
                </div>
              </div>
              <pre className="small code" style={{ whiteSpace: "pre-wrap", margin: 0 }}>
                {detailLoad.data.formatted_shipping_text}
              </pre>
              {Array.isArray(detailLoad.data.usage_history) && detailLoad.data.usage_history.length > 0 && (
                <div>
                  <div className="small muted">Immutable Snapshot Usage Ledger ({detailLoad.data.usage_history.length}):</div>
                  <ul className="small" style={{ margin: "4px 0 0 18px" }}>
                    {detailLoad.data.usage_history.map((u: Row) => (
                      <li key={String(u.id)}>
                        <span className="code">{u.entity_type}</span> · snap <span className="code">{String(u.address_snapshot_id).slice(0, 8)}</span> · {u.note ?? ""}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </Panel>
      </div>
    </section>
  );
}
