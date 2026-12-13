// Presentation only: no template lookup, string translation or unit inference.
// Existing candidate source hashes include the original, small vocabulary.
// Keep additions in the reader vocabulary, never in that signed projection.
type Dimension = "length" | "mass" | "mass-per-area";
type Label = readonly [en: string, zh: string, dimension?: Dimension];
const canonical = new Map<string, Label>([
  ["appearance", ["Appearance", "外观"]], ["label", ["Label", "标签"]],
  ["body_length", ["Body length", "衣长", "length"]], ["chest_width", ["Chest width", "胸宽", "length"]],
  ["shoulder_width", ["Shoulder width", "肩宽", "length"]], ["sleeve_width", ["Sleeve width", "袖宽", "length"]],
  ["outer_diameter", ["Outer diameter", "外径", "length"]], ["barcode_scannable", ["Barcode scan", "条码识读"]],
]);
export function canonicalReportCheck(key: string, zh: boolean) {
  return canonical.get(key)?.[zh ? 1 : 0];
}

// Exact legacy template keys (008_apparel_subcategory_templates and the
// original standard checks). Frozen point names take priority over this list.
const checks = new Map<string, Label>([
  ...canonical,
  ["width", ["Flat width", "平铺宽度", "length"]],
  ["body_length_cm", ["Front body length (HPS)", "前衣长（肩顶至下摆）", "length"]],
  ["chest_flat_cm", ["Half chest width, flat", "平铺半胸围", "length"]],
  ["chest_width_cm", ["Chest width", "胸宽", "length"]],
  ["shoulder_width_cm", ["Shoulder width", "肩宽", "length"]],
  ["sleeve_length_cm", ["Sleeve length", "袖长", "length"]],
  ["sleeve_length", ["Sleeve length", "袖长", "length"]],
  ["hem_flat_cm", ["Half hem width", "平铺下摆宽", "length"]],
  ["neck_opening_cm", ["Neck opening width", "领口宽", "length"]],
  ["waist_flat_cm", ["Half waist width, relaxed", "平铺半腰围", "length"]],
  ["hip_flat_cm", ["Half hip width, flat", "平铺半臀围", "length"]],
  ["front_rise_cm", ["Front rise incl. waistband", "前浪长（含腰头）", "length"]],
  ["back_rise_cm", ["Back rise incl. waistband", "后浪长（含腰头）", "length"]],
  ["inseam_cm", ["Inseam length", "内长", "length"]],
  ["outseam_cm", ["Outseam length", "外裤长", "length"]],
  ["leg_opening_flat_cm", ["Half leg opening width", "平铺半脚口宽", "length"]],
  ["bust_flat_cm", ["Half bust width, flat", "平铺半胸围", "length"]],
  ["underbust_flat_cm", ["Half underbust band, relaxed", "平铺半下扒宽", "length"]],
  ["strap_to_hem_cm", ["Shoulder strap to underbust", "肩带顶点至下扒总长", "length"]],
  ["center_front_height_cm", ["Center front height", "前中高度", "length"]],
  ["band_height_cm", ["Underbust elastic band height", "下扒松紧带高度", "length"]],
  ["unit_weight_g", ["Unit weight", "单件重量", "mass"]],
  ["finished_garment_weight", ["Finished garment weight", "整件重量", "mass"]],
  ["fabric_gsm", ["Fabric mass per unit area (GSM)", "面料克重（GSM）", "mass-per-area"]],
  ["workmanship_seams", ["Seams and stitching", "车缝与线头外观"]],
  ["fabric_surface", ["Fabric surface", "面料外观"]],
  ["label_marking_check", ["Label and size markings", "唛头与尺码核对"]],
  ["crotch_flatlock_check", ["Crotch gusset and flatlock seam", "裆部拼缝与四针六线"]],
  ["pad_symmetry_check", ["Pad symmetry and smoothness", "胸垫对称度与平整度"]],
  ["strap_bar_tack_check", ["Strap reinforcement and binding", "肩带打枣加固与包边车缝"]],
  ["care_label_present", ["Care label", "水洗标"]],
]);
const statuses = new Map<string, Label>([
  ["RECORDED", ["Recorded", "已记录"]], ["NOT_TESTED", ["Not tested", "未检测"]],
  ["NOT_APPLICABLE", ["Not applicable", "不适用"]], ["BLOCKED", ["Blocked", "受阻"]],
  ["NOT_OBSERVED", ["No issue observed", "未见异常"]], ["OBSERVED_ISSUE", ["Issue observed", "发现异常"]],
  ["PENDING_RETEST", ["Retest pending", "待复测"]], ["UNABLE_TO_TEST", ["Unable to test", "无法检测"]],
]);
export function reportCheckName(key: string, zh: boolean) {
  return checks.get(key)?.[zh ? 1 : 0];
}
// A dimension constrains an explicitly supplied unit; it never supplies one.
export function reportCheckDimension(key: string) {
  return checks.get(key)?.[2];
}
export function reportResultStatus(status: string, zh: boolean) {
  return statuses.get(status)?.[zh ? 1 : 0] ?? (zh ? "待复核" : "Review required");
}

// Legacy shares supply a single published title, not separate key/label
// fields. Keep readable titles intact; never humanize an unknown identifier.
export function reportTitleOrFallback(title: string, zh: boolean) {
  const name = reportCheckName(title, zh);
  if (name) return name;
  if (typeof title!=="string" || !title.trim() || /^ins_|^[\w.-]*_[\w.-]*$|^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(title.trim())) {
    return zh ? "检查项名称待核实" : "Check name unverified";
  }
  return title;
}

const shots = new Map<string, Label>([
  ["front_full", ["Front flat lay", "正面平铺全景"]], ["back_full", ["Back flat lay", "背面平铺全景"]],
  ["collar_label", ["Collar and main label", "领口与主唛"]], ["care_label_shot", ["Care and composition label", "洗水唛与成分标"]],
  ["inside_seams", ["Interior seams", "内里缝线与包边"]], ["chest_tape_shot", ["Chest width tape photo", "胸宽拉尺实拍"]],
  ["waistband_label", ["Waistband and label", "腰头与尺码唛"]], ["crotch_gusset_shot", ["Crotch gusset seam", "裆部拼缝"]],
  ["waist_inseam_tape", ["Waist and inseam tape photo", "腰围与内长拉尺实拍"]],
  ["inner_lining_pads", ["Cup lining and pads", "内胆及胸垫"]], ["underbust_tape", ["Underbust tape photo", "下扒宽拉尺实拍"]],
]);
export function reportCaptureName(key: string, zh: boolean) {
  return shots.get(key)?.[zh ? 1 : 0] ?? reportCheckName(key, zh);
}

const benchmarkStates = new Map<string, Label>([
  ["candidate", ["Needs QA", "待质审"]], ["qa_approved", ["Awaiting seal", "待封存"]],
  ["sealed", ["Sealed", "已封存"]], ["contract_pending_payment", ["Payment due", "保管待付款"]],
  ["active", ["In custody", "保管生效"]], ["frozen", ["Frozen", "已冻结"]],
  ["expired", ["Expired", "已到期"]], ["retired", ["Retired", "已退役"]],
  ["retrieved", ["Retrieval requested", "已申请取回"]],
]);
const custodyEvents = new Map<string, Label>([
  ["callout_checked_out", ["Checked out", "调用出库"]], ["seal_verified", ["Seal verified", "验封"]],
  ["resealed_to_vault", ["Resealed", "复封归位"]], ["anomaly_frozen", ["Anomaly freeze", "异常冻结"]],
]);
export function reportBenchmarkState(key: string, zh: boolean) {
  return benchmarkStates.get(key)?.[zh ? 1 : 0] ?? (zh ? "状态待核实" : "State unverified");
}
export function reportCustodyEvent(key: string, zh: boolean) {
  return custodyEvents.get(key)?.[zh ? 1 : 0] ?? (zh ? "调用记录待核实" : "Custody event unverified");
}
