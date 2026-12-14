"use client";

import { useMemo, useState } from "react";
import { useLocale } from "./i18n-client";
import { Empty, ErrorBlock, Panel, request, RequestError, Table, Tag, useLoad, type Row } from "./ui";

type RegionOption = {
  id: string;
  name_zh: string;
  name_en: string;
  official_code: string;
  level: string;
  is_terminal_official?: boolean;
};

export function CustomerAddressBookPage({ customerId }: { customerId: string }) {
  const { locale } = useLocale();
  const copy = (en: string, zh: string) => locale === "zh-CN" ? zh : en;
  const addressTypes: Record<string, string> = {
    freight_forwarder: copy("Freight forwarder", "集运仓"),
    supplier_return: copy("Supplier return", "退商家地址"),
    other_domestic: copy("Other domestic address", "其他国内地址"),
    international_billing: copy("International billing", "境外账单地址"),
  };
  const regionLabel = (region: RegionOption) => locale === "en-US" && region.name_en
    ? `${region.name_zh} (${region.name_en})` : region.name_zh;
  const [typeFilter, setTypeFilter] = useState<string>("");
  const [includeArchived, setIncludeArchived] = useState<boolean>(false);
  const queryUrl = `/me/addresses?${new URLSearchParams({
    ...(typeFilter ? { address_type: typeFilter } : {}),
    ...(includeArchived ? { include_archived: "true" } : {}),
  }).toString()}`;
  const listLoad = useLoad(queryUrl);
  const [selectedId, setSelectedId] = useState<string>("");
  const detailLoad = useLoad(selectedId ? `/me/addresses/${selectedId}` : null);

  // 4-level region dropdown cascades (province -> prefecture -> county -> township)
  const provincesLoad = useLoad("/regions/children?level=province&limit=100");
  const [provinceId, setProvinceId] = useState<string>("");
  const prefecturesLoad = useLoad(provinceId ? `/regions/children?parent_id=${provinceId}&limit=200` : null);
  const [prefectureId, setPrefectureId] = useState<string>("");
  const countiesLoad = useLoad(prefectureId ? `/regions/children?parent_id=${prefectureId}&limit=200` : null);
  const [countyId, setCountyId] = useState<string>("");
  const townshipsLoad = useLoad(countyId ? `/regions/children?parent_id=${countyId}&limit=200` : null);
  const [townshipId, setTownshipId] = useState<string>("");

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
  const prefectureChildren: RegionOption[] = Array.isArray(countiesLoad.data?.items) ? countiesLoad.data.items : [];
  const subCountyList: RegionOption[] = prefectureChildren.filter((x) => x.level === "county");
  const directPrefTownshipList: RegionOption[] = prefectureChildren.filter((x) => x.level === "township");
  const countyList: RegionOption[] = prefectureId ? subCountyList : directCountyList;
  const townshipList: RegionOption[] = countyId
    ? (Array.isArray(townshipsLoad.data?.items) ? townshipsLoad.data.items : [])
    : (prefectureId ? directPrefTownshipList : []);

  const selectedProvince = provinceList.find((p) => p.id === provinceId);
  const selectedPrefecture = prefectureList.find((p) => p.id === prefectureId);
  const selectedCounty = countyList.find((c) => c.id === countyId);
  const selectedTownship = townshipList.find((t) => t.id === townshipId);

  const previewShippingText = useMemo(() => {
    const regionStr = [selectedProvince?.name_zh, selectedPrefecture?.name_zh, selectedCounty?.name_zh, selectedTownship?.name_zh].filter(Boolean).join("");
    const lines = [
      `收件人：${recipientName || "—"}`,
      `电话：${contactPhoneRaw || "—"}`,
      `地址：${regionStr}${detailAddress || "—"}${postalCode ? `（邮编：${postalCode}）` : ""}`,
    ];
    if (deliveryNote) lines.push(`备注：${deliveryNote}`);
    return lines.join("\n");
  }, [selectedProvince, selectedPrefecture, selectedCounty, selectedTownship, recipientName, contactPhoneRaw, detailAddress, postalCode, deliveryNote]);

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
    setTownshipId("");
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
    setTownshipId(detail.township_region_id ? String(detail.township_region_id) : "");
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
      if (res.region_path?.township?.id) setTownshipId(String(res.region_path.township.id));
      else setTownshipId("");
      setNotice(copy("Address text parsed for your review. Verify highlighted fields and confirm before saving.", "已智能解析地址，请核对高亮字段并勾选确认后再保存。"));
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
      const target = detail.region ?? detail.node;
      const prov = chain.find((n) => n.level === "province") ?? (target?.level === "province" ? target : null);
      const pref = chain.find((n) => n.level === "prefecture") ?? (target?.level === "prefecture" ? target : null);
      const cnty = chain.find((n) => n.level === "county") ?? (target?.level === "county" ? target : null);
      const town = chain.find((n) => n.level === "township") ?? (target?.level === "township" ? target : null);
      setProvinceId(prov ? String(prov.id) : "");
      setPrefectureId(pref ? String(pref.id) : "");
      setCountyId(cnty ? String(cnty.id) : "");
      setTownshipId(town ? String(town.id) : "");
      setNotice(copy(`Region hierarchy updated to ${target?.name_zh ?? "selected region"}. Review and confirm before saving.`, `已更新地区层级为：${target?.name_zh ?? "所选地区"}。核对无误后请勾选确认并保存。`));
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
          copy(
            "Please check the confirmation box after reviewing the recipient, phone number, region, and inline forwarder identifier.",
            "请核对收件人、电话、地区和集运编号，并勾选确认框后再保存。",
          ),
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
        township_region_id: isMainland ? (townshipId || (editingId ? null : undefined)) : (editingId ? null : undefined),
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
        setNotice(copy(`Address updated (${updated.nickname}). Existing confirmed/paid shipments remain locked to their original immutable snapshot.`, `已更新地址“${updated.nickname}”，历史已确认/已付款发运仍锁定原快照。`));
      } else {
        const created = await request("/me/addresses", "POST", payload);
        setSelectedId(String(created.id));
        setNotice(copy(`Saved new address (${created.nickname}) with immutable snapshot ${String(created.latest_snapshot_id).slice(0, 8)}.`, `已新增地址“${created.nickname}”（快照 ${String(created.latest_snapshot_id).slice(0, 8)}）。`));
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
      setNotice(copy("Default freight forwarder updated.", "已更新默认集运仓地址。"));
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
        title={copy("Address book", "地址簿")}
        subtitle={copy("Manage addresses for forwarding, returns, domestic delivery and international billing.", "管理集运仓、退商家、国内寄送及境外账单地址。")}
      >
        <div className="notice small">
          {copy("Paste the full Chinese address. Keep any forwarder code where it appears in the original text.", "可直接粘贴完整中文地址。请把集运编号保留在原文的位置。")}
        </div>
        {notice && <div className="notice" style={{ marginTop: 8 }}>{notice}</div>}
        {formError && <ErrorBlock error={formError.message} />}
        {listLoad.error && <ErrorBlock error={listLoad.error} />}
      </Panel>

      <div className="address-book-layout" data-page-id="PAGE-C26">
        <Panel
          title={editingId ? copy("Edit address", "编辑地址") : copy("Add an address", "新增地址")}
        >
          <div className="form address-book-editor">
            <div>
              <label htmlFor="address-book-paste">{copy("Smart Paste Chinese Address (Optional multi-line or single-line text)","粘贴中文地址（选填）")}</label>
              <textarea
                id="address-book-paste"
                rows={3}
                value={rawPaste}
                onChange={(e) => {
                  setRawPaste(e.target.value);
                  setConfirmed(false);
                }}
                placeholder={copy("Example: 张伟(CW8899) 13812345678 广东省深圳市宝安区福永街道88号(入库码CW8899)","例如：张伟(CW8899) 13812345678 广东省深圳市宝安区福永街道88号(入库码CW8899)")}
                style={{ width: "100%", marginTop: 4 }}
              />
              <div className="actions" style={{ marginTop: 6 }}>
                <button type="button" className="button sm primary" disabled={busy || !rawPaste.trim()} onClick={() => void handleParsePaste()}>
                  {copy("Parse Chinese Address","识别地址")}
                </button>
                {editingId && (
                  <button type="button" className="button sm" onClick={resetForm}>
                    {copy("Cancel Edit","取消编辑")}
                  </button>
                )}
              </div>
            </div>

            {parseResult && (
              <div className="notice small" style={{ display: "grid", gap: 6 }}>
                <div>
                  <strong>{copy("Parse Review:","识别结果")}</strong>{" "}
                  {parseResult.ready_for_dispatch ? (
                    <Tag tone="green">{copy("Domestic Dispatch Ready","可用于国内发货")}</Tag>
                  ) : (
                    <Tag tone="yellow">{copy("Needs Manual Verification","需人工核对")}</Tag>
                  )}
                  {Array.isArray(parseResult.warnings) && parseResult.warnings.length > 0 && (
                    <span className="muted" style={{ marginLeft: 8 }}>
                      {copy("Warnings: ","提示")}{parseResult.warnings.join(", ")}
                    </span>
                  )}
                </div>
                {Array.isArray(parseResult.candidates) && parseResult.candidates.length > 0 && (
                  <div>
                    <div className="small">{copy("Ambiguous or conflicting region candidates — pick the correct one:","识别到多个地区，请选择正确的一项。")}</div>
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
                    {copy("Possible duplicate active address detected: ","可能已有相同地址")}{parseResult.possible_duplicates.map((d: Row) => `${d.nickname} (${d.phone_masked})`).join("; ")}
                  </div>
                )}
              </div>
            )}

            <form onSubmit={(e) => void handleSaveAddress(e)} className="form">
              <label>
                {copy("Address Type","地址用途")}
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
                  {Object.entries(addressTypes).map(([k, label]) => (
                    <option key={k} value={k}>{label}</option>
                  ))}
                </select>
              </label>

              <label>
                {copy("Nickname / Label","地址昵称")}
                <input required value={nickname} onChange={(e) => setNickname(e.target.value)} placeholder={copy("e.g. Shenzhen Baoan Forwarder A","例如：深圳宝安集运仓")} style={{ width: "100%" }} />
              </label>

              <label style={{ borderColor: lowConfidence.has("recipient_name") ? "#d97706" : undefined }}>
                {copy("Recipient Name (keep inline forwarder code if given)","收件人（如原文有集运编号，请保留）")}
                <input required value={recipientName} onChange={(e) => setRecipientName(e.target.value)} placeholder={copy("e.g. 张伟(CW8899)","例如：张伟(CW8899)")} style={{ width: "100%" }} />
              </label>

              <label style={{ borderColor: lowConfidence.has("contact_phone_raw") ? "#d97706" : undefined }}>
                {copy("Contact Phone (unmasked mobile or landline; never masked ****)","联系电话（完整手机或座机号码）")}
                <input required value={contactPhoneRaw} onChange={(e) => setContactPhoneRaw(e.target.value)} placeholder={copy("e.g. 13812345678 or 0755-82345678-102","例如：13812345678 或 0755-82345678-102")} style={{ width: "100%" }} />
              </label>

              <label>
                {copy("Market Scope","适用地区")}
                <select value={marketScope} onChange={(e) => setMarketScope(e.target.value as "cn_mainland" | "hk_mo_tw" | "international")} style={{ width: "100%" }}>
                  <option value="cn_mainland">{copy("China Mainland (Standard Domestic Region)","中国大陆")}</option>
                  <option value="hk_mo_tw">{copy("HK / Macau / Taiwan (Chinese Original Preserved; Manual Domestic Exclusion)","香港、澳门及台湾")}</option>
                  <option value="international">{copy("International Billing / Overseas","境外账单地址")}</option>
                </select>
              </label>

              {marketScope === "cn_mainland" && (
                <div className="grid cols2">
                  <label>
                    {copy("Province","省份")}
                    <select
                      value={provinceId}
                      onChange={(e) => {
                        setProvinceId(e.target.value);
                        setPrefectureId("");
                        setCountyId("");
                        setTownshipId("");
                      }}
                      style={{ width: "100%" }}
                    >
                      <option value="">{copy("-- Select Province --","选择省份")}</option>
                      {provinceList.map((p) => (
                        <option key={p.id} value={p.id}>{regionLabel(p)}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    {copy("Prefecture / City","地市")}
                    <select
                      value={prefectureId}
                      disabled={!provinceId || prefectureList.length === 0}
                      onChange={(e) => {
                        setPrefectureId(e.target.value);
                        setCountyId("");
                        setTownshipId("");
                      }}
                      style={{ width: "100%" }}
                    >
                      <option value="">{prefectureList.length === 0 && provinceId ? copy("Direct-administered area", "直辖地区") : copy("Choose a city", "选择地市")}</option>
                      {prefectureList.map((p) => (
                        <option key={p.id} value={p.id}>{regionLabel(p)}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    {copy("County / District","区县")}
                    <select
                      value={countyId}
                      disabled={!provinceId || countyList.length === 0}
                      onChange={(e) => {
                        setCountyId(e.target.value);
                        setTownshipId("");
                      }}
                      style={{ width: "100%" }}
                    >
                      <option value="">{countyList.length === 0 && prefectureId ? copy("Direct city-to-township area", "直筒子市无区县层级") : copy("-- Select County --","选择区县")}</option>
                      {countyList.map((c) => (
                        <option key={c.id} value={c.id}>{regionLabel(c)}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    {copy("Township / Street (Optional)","乡镇 / 街道（选填）")}
                    <select value={townshipId} disabled={!provinceId || townshipList.length === 0} onChange={(e) => setTownshipId(e.target.value)} style={{ width: "100%" }}>
                      <option value="">{copy("-- Select Township / Street --","选择乡镇/街道")}</option>
                      {townshipList.map((tNode) => (
                        <option key={tNode.id} value={tNode.id}>{regionLabel(tNode)}</option>
                      ))}
                    </select>
                  </label>
                </div>
              )}

              <label style={{ borderColor: lowConfidence.has("detail_address") ? "#d97706" : undefined }}>
                {copy("Street / Building / Detail Address (Chinese original preserved)","详细地址（保留中文原文）")}
                <input required value={detailAddress} onChange={(e) => setDetailAddress(e.target.value)} placeholder={copy("e.g. Bldg A, 88 Fuhai Ave (Code CW8899)", "福海大道88号A栋 (入库码CW8899)")} style={{ width: "100%" }} />
              </label>

              <div className="grid cols2">
                <label>
                  {copy("Postal Code (Optional)","邮编（选填）")}
                  <input value={postalCode} onChange={(e) => setPostalCode(e.target.value)} placeholder="518103" style={{ width: "100%" }} />
                </label>
                <label>
                  {copy("Forwarder / Receiving Note (Optional)","收件备注（选填）")}
                  <input value={deliveryNote} onChange={(e) => setDeliveryNote(e.target.value)} placeholder={copy("e.g. Scan barcode upon warehouse intake", "入库请扫条码")} style={{ width: "100%" }} />
                </label>
              </div>

              {addressType === "freight_forwarder" && (
                <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <input type="checkbox" checked={isDefaultForwarder} onChange={(e) => setIsDefaultForwarder(e.target.checked)} />
                  {copy("Set as Default Freight Forwarder (preselected when dispatching; seller return addresses cannot be default)","设为默认集运仓")}
                </label>
              )}

              <div className="panel" style={{ background: "rgba(0,0,0,0.03)", padding: 8 }}>
                <div className="small muted">{copy("Shipping Text Preview (exact verbatim Chinese text saved to immutable snapshot):","中文寄件文本预览")}</div>
                <pre className="small code" style={{ whiteSpace: "pre-wrap", margin: "4px 0 0" }}>{previewShippingText}</pre>
              </div>

              <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
                {copy("I confirm recipient, phone number, region hierarchy, and inline forwarder identification text are accurate.","我已核对收件人、电话、地区和集运编号。")}
              </label>

              <button type="submit" className="button primary" disabled={busy}>
                {editingId ? copy("Save changes", "保存修改") : copy("Save address", "保存地址")}
              </button>
            </form>
          </div>
        </Panel>

        <Panel
          title={copy(`Saved addresses (${items.length})`, `已保存地址（${items.length}）`)}
          badge={
            <div className="actions">
              <select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)}>
                <option value="">{copy("All Types","全部地址类型")}</option>
                {Object.entries(addressTypes).map(([k, label]) => (
                  <option key={k} value={k}>{label}</option>
                ))}
              </select>
              <label className="small" style={{ display: "flex", gap: 4, alignItems: "center" }}>
                <input type="checkbox" checked={includeArchived} onChange={(e) => setIncludeArchived(e.target.checked)} />
                {copy("Show Archived","显示已归档地址")}
              </label>
            </div>
          }
        >
          {items.length === 0 ? (
            <Empty>{copy("No addresses saved yet. Your first QC order does not require an address book entry.","暂无地址。首笔质检委托可以直接下单。")}</Empty>
          ) : (
            <Table
              headers={[copy("Address", "地址"), copy("Recipient", "收件人"), copy("Summary", "地址摘要"), copy("Status", "状态"), copy("Actions", "操作")]}
              rows={items.map((r: Row) => [
                <div key="n">
                  <strong>{r.nickname}</strong>
                  <div className="small muted">{addressTypes[r.address_type] ?? r.address_type}</div>
                </div>,
                <div key="rec">
                  <span>{r.recipient_name}</span>
                  <div className="small code muted">{r.phone_masked}</div>
                </div>,
                <span key="sum" className="small">{r.address_summary}</span>,
                <div key="st">
                  {r.is_default_forwarder && <Tag tone="green">{copy("Default Forwarder","默认集运仓")}</Tag>}
                  {r.status === "archived" && <Tag tone="gray">{copy("Archived","已归档")}</Tag>}
                  {!r.domestic_deliverable && <Tag tone="yellow">{copy("Non-Mainland / Manual","非大陆地址 / 人工确认")}</Tag>}
                  <div className="small muted">{copy(`Used ${r.usage_count ?? 0} times · v${r.revision}`, `已使用 ${r.usage_count ?? 0} 次 · 第 ${r.revision} 版`)}</div>
                </div>,
                <div key="act" className="actions" style={{ flexWrap: "wrap" }}>
                  <button type="button" className="button sm" onClick={() => setSelectedId(String(r.id))}>
                    {copy("Inspect / Copy","查看或复制")}
                  </button>
                  {r.status === "active" && r.address_type === "freight_forwarder" && !r.is_default_forwarder && (
                    <button type="button" className="button sm" disabled={busy} onClick={() => void handleSetDefault(String(r.id), Number(r.revision))}>
                      {copy("Set Default","设为默认")}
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
                      {copy("Archive","归档")}
                    </button>
                  )}
                </div>,
              ])}
            />
          )}

          {archivingEntry && (
            <div className="notice" style={{ marginTop: 12, display: "grid", gap: 8 }}>
              <strong>{copy("Archive address", "归档地址")} · {archivingEntry.nickname}</strong>
              {archivingEntry.is_default_forwarder ? (
                <>
                  <div className="small">
                    {copy("Choose a new default forwarder or clear the current default.", "请选择新的默认集运仓，或清除当前默认项。")}
                  </div>
                  <select
                    value={replacementDefaultId}
                    onChange={(e) => {
                      setReplacementDefaultId(e.target.value);
                      if (e.target.value) setClearDefaultOnArchive(false);
                    }}
                  >
                    <option value="">{copy("-- Select replacement freight forwarder --","选择新的默认集运仓")}</option>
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
                    {copy("Clear default freight forwarder instead (choose explicitly at next dispatch)","清除默认集运仓，下次出库时重新选择")}
                  </label>
                </>
              ) : (
                <div className="small">{copy("Archived addresses cannot be selected for new shipments, while historical quotes and orders stay intact.","已归档地址无法用于新出库，历史报价和订单仍保留原地址。")}</div>
              )}
              <div className="actions">
                <button type="button" className="button sm primary" disabled={busy} onClick={() => void handleArchiveConfirm()}>
                  {copy("Confirm Archive", "确认归档")}
                </button>
                <button type="button" className="button sm" onClick={() => setArchivingEntry(null)}>
                  {copy("Cancel", "取消")}
                </button>
              </div>
            </div>
          )}

          {selectedId && detailLoad.error && <ErrorBlock error={detailLoad.error} />}
          {selectedId && detailLoad.data && (
            <div className="panel" style={{ marginTop: 12, display: "grid", gap: 8 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <strong>{copy("Full Address Detail", "完整地址详情")} · {detailLoad.data.nickname} ({copy("Snapshot", "快照")} {String(detailLoad.data.latest_snapshot_id).slice(0, 8)})</strong>
                <div className="actions">
                  {detailLoad.data.status === "active" && (
                    <button type="button" className="button sm" onClick={() => detailLoad.data && startEdit(detailLoad.data)}>
                      {copy("Edit Entry", "编辑地址")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="button sm primary"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(String(detailLoad.data?.formatted_shipping_text ?? ""));
                        setNotice(copy("Full Chinese shipping text copied to clipboard.", "已复制完整中文收件信息。"));
                      } catch {
                        setNotice(copy("Copy failed — copy directly from the preview box below.", "复制失败，请从下方文本框手动复制。"));
                      }
                    }}
                  >
                    {copy("Copy Full Chinese Address", "复制完整中文寄件地址")}
                  </button>
                </div>
              </div>
              <pre className="small code" style={{ whiteSpace: "pre-wrap", margin: 0 }}>
                {detailLoad.data.formatted_shipping_text}
              </pre>
              {Array.isArray(detailLoad.data.usage_history) && detailLoad.data.usage_history.length > 0 && (
                <div>
                  <div className="small muted">{copy(`Immutable Snapshot Usage Ledger (${detailLoad.data.usage_history.length}):`, `不可变快照引用记录（${detailLoad.data.usage_history.length}）：`)}</div>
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
