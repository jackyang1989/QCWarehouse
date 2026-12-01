import { parseOcrDocument, type OcrRawBlock } from "./ocr-parser";

export type SizeChartUnit = "cm" | "inch";
export type CircumferenceMode = "flat_half" | "full_circumference" | "linear";
export type StretchState = "natural_relaxed" | "stretched" | "both_recorded";
export type MeasurementBasis = "garment_flat" | "garment_full_circumference" | "body_size_reference";
export type EvaluationMode = "record_actual_only" | "spec_with_tolerance";
export type ToleranceSource = "none" | "customer_provided" | "platform_suggested_confirmed";

export interface SizeChartSpecRow {
  row_id: string;
  sku_ref: string | null;
  size_label: string;
  item_index: number | null;
  point_code: string;
  point_label: string;
  measurement_method: string;
  circumference_mode: CircumferenceMode;
  stretch_state: StretchState;
  unit: SizeChartUnit;
  target_value: number | null;
  tolerance_plus: number | null;
  tolerance_minus: number | null;
  confidence: number | null;
  low_confidence_flag: boolean;
  semantic_conflict_flag: boolean;
  conflict_reason: string | null;
  human_verified: boolean;
}

export interface SizeChartSemanticWarning {
  code: string;
  severity: "warning" | "blocking";
  message: string;
  row_ids: string[];
}

export interface ParsedSizeChartResult {
  detected_unit: SizeChartUnit;
  mixed_units_detected: boolean;
  detected_basis: MeasurementBasis;
  detected_stretch_state: StretchState;
  rows: SizeChartSpecRow[];
  warnings: SizeChartSemanticWarning[];
  requires_human_confirmation: boolean;
}

export interface PurchaseTextCandidate {
  candidate_id: string;
  field_kind: "supplier" | "platform_order_no" | "tracking_no" | "label_text" | "color_size_hint" | "qty_hint" | "unknown_text";
  text: string;
  confidence: number | null;
  low_confidence: boolean;
  page: number | null;
  bbox: [number, number, number, number] | null;
}

const SIZE_TOKEN_RE = /^(?:XXS|XS|S|M|L|XL|XXL|2XL|3XL|4XL|5XL|ONE\s*SIZE|均码|\d{2,3}(?:CM)?)$/i;
const SKU_HEADER_RE = /^(?:sku|sku_?code|款号|货号|item\s*code|style\s*no)$/i;
const SIZE_HEADER_RE = /^(?:size|尺码|码数|规格)$/i;
const POINT_HEADER_RE = /^(?:point|pom|measurement|部位|测量部位|点位|项目)$/i;
const BODY_SIZE_RE = /(?:人体|净体|身高|体重|建议体重|适合体重|适合身高|body\s*size|height|weight|recomm(?:end)?ed)/i;
const STRETCHED_RE = /(?:拉伸|拉量|拉直|最大拉伸|stretched|max\s*stretch)/i;
const BOTH_STRETCH_RE = /(?:自然.*拉伸|relaxed.*stretched|flat.*stretch)/i;
const FLAT_HALF_RE = /(?:半胸|半腰|半臀|半围|平铺|half|flat\s*half|1\/2)/i;
const FULL_CIRCUM_RE = /(?:胸围|腰围|臀围|整围|全围|circumference|girth|full\s*(?:chest|waist|hip))/i;
const GIRTH_POINT_RE = /(?:chest|bust|waist|hip|hem|胸|腰|臀|下摆)/i;
const AMOUNT_RE = /(?:[$¥￥€£]\s*\d+(?:\.\d{1,2})?|(?:usd|cny|rmb)\s*\d+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?\s*(?:usd|cny|rmb|元|块))/i;

function slugPointCode(label: string, idx: number): string {
  const cleaned = label
    .toLowerCase()
    .replace(/\(.*?\)|（.*?）/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (cleaned.length >= 2) return cleaned.slice(0, 60);
  if (/胸/.test(label)) return "chest";
  if (/腰/.test(label)) return "waist";
  if (/臀/.test(label)) return "hip";
  if (/衣长|身长|后中长/.test(label)) return "body_length";
  if (/肩/.test(label)) return "shoulder";
  if (/袖/.test(label)) return "sleeve_length";
  return `pom_${idx + 1}`;
}

export function inferCircumferenceMode(label: string): CircumferenceMode {
  if (FLAT_HALF_RE.test(label)) return "flat_half";
  if (FULL_CIRCUM_RE.test(label)) return "full_circumference";
  return "linear";
}

function unquoteCsvCell(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/""/g, '"').trim();
  }
  return s;
}

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (inQuotes) {
        inQuotes = false;
      } else if (cur.length === 0) {
        inQuotes = true;
      } else {
        cur += '"';
      }
    } else if (ch === "," && !inQuotes) {
      out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out.map(unquoteCsvCell);
}

function detectUnitMarkers(text: string): { hasCm: boolean; hasInch: boolean } {
  const hasCm = /\bcm\b|厘米|公分/i.test(text);
  const hasInch = /\binch(?:es)?\b|英寸|\(\s*in\.?\s*\)|(?:\d+(?:\.\d+)?)\s*(?:in\.?\b|")/i.test(text);
  return { hasCm, hasInch };
}

function parseValueAndTolerance(rawCell: string): {
  target: number | null;
  tolPlus: number | null;
  tolMinus: number | null;
} {
  const s = rawCell.trim();
  if (!s) return { target: null, tolPlus: null, tolMinus: null };

  // Pattern: "54 +1.5/-1" or "54 +1 -0.5"
  const asym = s.match(/(\d+(?:\.\d+)?)\s*\+(\d+(?:\.\d+)?)\s*\/\s*-(\d+(?:\.\d+)?)/);
  if (asym) {
    return {
      target: Number(asym[1]),
      tolPlus: Number(asym[2]),
      tolMinus: Number(asym[3]),
    };
  }
  // Pattern: "54 ± 1.5" or "54 +/- 1"
  const sym = s.match(/(\d+(?:\.\d+)?)\s*(?:±|\+\/-)\s*(\d+(?:\.\d+)?)/);
  if (sym) {
    const tol = Number(sym[2]);
    return { target: Number(sym[1]), tolPlus: tol, tolMinus: tol };
  }
  // Plain numeric value (optionally with unit suffix)
  const plain = s.match(/^(\d+(?:\.\d+)?)\s*(?:cm|厘米|inch(?:es)?|in|英寸|")?$/i);
  if (plain) {
    return { target: Number(plain[1]), tolPlus: null, tolMinus: null };
  }
  return { target: null, tolPlus: null, tolMinus: null };
}

function findConfidenceForTokens(tokens: string[], blocks: OcrRawBlock[]): number | null {
  if (!blocks || blocks.length === 0) return null;
  const cleanTokens = tokens.map((t) => t.trim().toLowerCase()).filter(Boolean);
  if (cleanTokens.length === 0) return null;
  const matched = blocks.filter((b) => {
    const bt = b.text.toLowerCase();
    return cleanTokens.some((tok) => bt.includes(tok));
  });
  if (matched.length === 0) return null;
  return Number(Math.min(...matched.map((m) => Number(m.confidence ?? 0))).toFixed(4));
}

function splitRowCells(line: string): string[] {
  if (line.includes("\t")) return line.split("\t").map(unquoteCsvCell);
  if (line.includes(",")) return splitCsvLine(line);
  if (line.includes("|")) return line.split("|").map(unquoteCsvCell).filter(Boolean);
  return line.trim().split(/\s{2,}/).map(unquoteCsvCell).filter(Boolean);
}

export function analyzeSizeChartRows(
  rows: SizeChartSpecRow[],
  meta?: {
    unit?: SizeChartUnit;
    measurement_basis?: MeasurementBasis;
    stretch_state?: StretchState;
    evaluation_mode?: EvaluationMode;
    mixed_units_detected?: boolean;
    raw_text_hint?: string;
  },
): { rows: SizeChartSpecRow[]; warnings: SizeChartSemanticWarning[] } {
  const warnings: SizeChartSemanticWarning[] = [];
  const conflictIds: string[] = [];
  const lowConfIds: string[] = [];
  const missingTargetIds: string[] = [];
  const unitSet = new Set<SizeChartUnit>();

  const checked = rows.map((row) => {
    unitSet.add(row.unit);
    let semanticConflict = false;
    let conflictReason: string | null = null;

    const valCm =
      row.target_value == null
        ? null
        : row.unit === "inch"
          ? row.target_value * 2.54
          : row.target_value;
    const isGirthPoint = GIRTH_POINT_RE.test(row.point_label) || GIRTH_POINT_RE.test(row.point_code);

    if (valCm !== null && isGirthPoint) {
      if (row.circumference_mode === "flat_half" && valCm >= 80) {
        semanticConflict = true;
        conflictReason = `Value ${row.target_value} ${row.unit} looks like full circumference rather than flat half-width.`;
      } else if (row.circumference_mode === "full_circumference" && valCm <= 65) {
        semanticConflict = true;
        conflictReason = `Value ${row.target_value} ${row.unit} looks like flat half-width rather than full circumference.`;
      }
    }

    if (semanticConflict) conflictIds.push(row.row_id);
    if (row.low_confidence_flag && !row.human_verified) lowConfIds.push(row.row_id);
    if (
      meta?.evaluation_mode === "spec_with_tolerance" &&
      (row.target_value == null || row.target_value <= 0 || row.tolerance_plus == null || row.tolerance_minus == null)
    ) {
      missingTargetIds.push(row.row_id);
    }

    return {
      ...row,
      semantic_conflict_flag: semanticConflict,
      conflict_reason: conflictReason,
    };
  });

  if (meta?.mixed_units_detected || unitSet.size > 1) {
    warnings.push({
      code: "MIXED_UNIT_CONFLICT",
      severity: "blocking",
      message: "Mixed measurement units (cm and inch) detected; confirm a consistent unit or convert rows before locking.",
      row_ids: checked.map((r) => r.row_id),
    });
  }
  if (conflictIds.length > 0) {
    warnings.push({
      code: "CIRCUMFERENCE_SEMANTIC_CONFLICT",
      severity: "blocking",
      message: "Half-width vs full-circumference semantics conflict with numeric values on highlighted rows; review and confirm.",
      row_ids: conflictIds,
    });
  }
  if (
    meta?.measurement_basis === "body_size_reference" ||
    (meta?.raw_text_hint && BODY_SIZE_RE.test(meta.raw_text_hint))
  ) {
    warnings.push({
      code: "BODY_SIZE_CONFIRMATION_REQUIRED",
      severity: "blocking",
      message: "Table contains body-size / height-weight cues; never auto-apply as flat garment spec without explicit customer confirmation.",
      row_ids: checked.map((r) => r.row_id),
    });
  }
  if (lowConfIds.length > 0) {
    warnings.push({
      code: "LOW_CONFIDENCE_ROWS",
      severity: "blocking",
      message: "Low-confidence OCR cells detected; inspect against the original image/text and mark verified before confirming.",
      row_ids: lowConfIds,
    });
  }
  if (missingTargetIds.length > 0) {
    warnings.push({
      code: "MISSING_TARGET_OR_TOLERANCE",
      severity: "warning",
      message: "Some rows are missing target value or tolerances; fill tolerances or switch mode to record_actual_only.",
      row_ids: missingTargetIds,
    });
  }

  return { rows: checked, warnings };
}

export function parseSizeChartTableText(
  rawText: string,
  blocks: OcrRawBlock[] = [],
  defaultUnit: SizeChartUnit = "cm",
): ParsedSizeChartResult {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const normalizedTextForUnits = lines.flatMap(splitRowCells).join(" ");
  const units = detectUnitMarkers(normalizedTextForUnits);
  const mixedUnits = units.hasCm && units.hasInch;
  const detectedUnit: SizeChartUnit = units.hasInch && !units.hasCm ? "inch" : defaultUnit;
  const detectedBasis: MeasurementBasis = BODY_SIZE_RE.test(rawText)
    ? "body_size_reference"
    : FULL_CIRCUM_RE.test(rawText) && !FLAT_HALF_RE.test(rawText)
      ? "garment_full_circumference"
      : "garment_flat";
  const detectedStretch: StretchState = BOTH_STRETCH_RE.test(rawText)
    ? "both_recorded"
    : STRETCHED_RE.test(rawText)
      ? "stretched"
      : "natural_relaxed";

  const rows: SizeChartSpecRow[] = [];
  let rowSeq = 0;

  // Attempt structured grid parsing first (CSV / TSV / Pipe / Space-separated matrix)
  const grid = lines.map(splitRowCells).filter((cells) => cells.length >= 2);
  let headerIdx = -1;
  for (let i = 0; i < grid.length; i++) {
    const r = grid[i];
    const sizeCells = r.slice(1).filter((c) => SIZE_TOKEN_RE.test(c));
    if (sizeCells.length >= 2 || SIZE_HEADER_RE.test(r[0] ?? "") || POINT_HEADER_RE.test(r[0] ?? "") || SKU_HEADER_RE.test(r[0] ?? "")) {
      headerIdx = i;
      break;
    }
  }

  if (headerIdx >= 0 && grid[headerIdx].length >= 2) {
    const header = grid[headerIdx];
    const sizeCols = header.slice(1).filter((c) => SIZE_TOKEN_RE.test(c));
    const skuColIdx = header.findIndex((h) => SKU_HEADER_RE.test(h));
    const sizeColIdx = header.findIndex((h) => SIZE_HEADER_RE.test(h));

    if (sizeCols.length >= 2 && !SIZE_HEADER_RE.test(header[0] ?? "")) {
      // Orientation A: Header = [Point / POM, S, M, L, ...], Rows = points
      const sizes = header.slice(1);
      for (let r = headerIdx + 1; r < grid.length; r++) {
        const lineCells = grid[r];
        const pointLabel = lineCells[0] ?? "";
        if (!pointLabel) continue;
        const circumMode = inferCircumferenceMode(pointLabel);
        const pointCode = slugPointCode(pointLabel, r);
        const lineUnits = detectUnitMarkers(pointLabel);
        const rowUnit: SizeChartUnit = lineUnits.hasInch && !lineUnits.hasCm ? "inch" : lineUnits.hasCm && !lineUnits.hasInch ? "cm" : detectedUnit;

        for (let c = 1; c < header.length && c < lineCells.length; c++) {
          const sizeLabel = sizes[c - 1];
          const parsedVal = parseValueAndTolerance(lineCells[c]);
          if (!sizeLabel || parsedVal.target === null) continue;
          const conf = findConfidenceForTokens([pointLabel, lineCells[c]], blocks);
          const lowConf = conf !== null && conf < 0.78;
          rows.push({
            row_id: `r_${++rowSeq}`,
            sku_ref: null,
            size_label: sizeLabel.toUpperCase(),
            item_index: null,
            point_code: pointCode,
            point_label: pointLabel,
            measurement_method: circumMode === "flat_half" ? "flat_half" : circumMode === "full_circumference" ? "full_circumference" : "linear_flat",
            circumference_mode: circumMode,
            stretch_state: STRETCHED_RE.test(pointLabel) ? "stretched" : detectedStretch,
            unit: rowUnit,
            target_value: parsedVal.target,
            tolerance_plus: parsedVal.tolPlus,
            tolerance_minus: parsedVal.tolMinus,
            confidence: conf,
            low_confidence_flag: lowConf,
            semantic_conflict_flag: false,
            conflict_reason: null,
            human_verified: !lowConf && blocks.length === 0,
          });
        }
      }
    } else if (sizeColIdx >= 0 || header.length >= 2) {
      // Orientation B: Header = [Size (and optional SKU), Point1, Point2, ...], Rows = sizes/SKUs
      const actualSizeIdx = sizeColIdx >= 0 ? sizeColIdx : 0;
      const pointCols: Array<{ idx: number; label: string }> = [];
      header.forEach((h, idx) => {
        if (idx !== actualSizeIdx && idx !== skuColIdx && h) {
          pointCols.push({ idx, label: h });
        }
      });

      for (let r = headerIdx + 1; r < grid.length; r++) {
        const cells = grid[r];
        const sizeLabel = (cells[actualSizeIdx] ?? "").trim();
        if (!sizeLabel) continue;
        const explicitSku = skuColIdx >= 0 ? (cells[skuColIdx]?.trim() || null) : null;
        for (const pc of pointCols) {
          const rawCell = cells[pc.idx] ?? "";
          const parsedVal = parseValueAndTolerance(rawCell);
          if (parsedVal.target === null) continue;
          const circumMode = inferCircumferenceMode(pc.label);
          const lineUnits = detectUnitMarkers(pc.label + " " + rawCell);
          const rowUnit: SizeChartUnit = lineUnits.hasInch && !lineUnits.hasCm ? "inch" : lineUnits.hasCm && !lineUnits.hasInch ? "cm" : detectedUnit;
          const conf = findConfidenceForTokens([sizeLabel, pc.label, rawCell], blocks);
          const lowConf = conf !== null && conf < 0.78;
          rows.push({
            row_id: `r_${++rowSeq}`,
            sku_ref: explicitSku,
            size_label: sizeLabel.toUpperCase(),
            item_index: null,
            point_code: slugPointCode(pc.label, pc.idx),
            point_label: pc.label,
            measurement_method: circumMode === "flat_half" ? "flat_half" : circumMode === "full_circumference" ? "full_circumference" : "linear_flat",
            circumference_mode: circumMode,
            stretch_state: STRETCHED_RE.test(pc.label) ? "stretched" : detectedStretch,
            unit: rowUnit,
            target_value: parsedVal.target,
            tolerance_plus: parsedVal.tolPlus,
            tolerance_minus: parsedVal.tolMinus,
            confidence: conf,
            low_confidence_flag: lowConf,
            semantic_conflict_flag: false,
            conflict_reason: null,
            human_verified: !lowConf && blocks.length === 0,
          });
        }
      }
    }
  }

  // Fallback / Inline pattern parsing (e.g. OCR line "Chest: M 54 / L 56 / XL 58")
  if (rows.length === 0) {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const colonIdx = line.indexOf(":") >= 0 ? line.indexOf(":") : line.indexOf("：");
      if (colonIdx <= 0) continue;
      const pointLabel = line.slice(0, colonIdx).trim();
      const rest = line.slice(colonIdx + 1).trim();
      const circumMode = inferCircumferenceMode(pointLabel);
      const pointCode = slugPointCode(pointLabel, i);
      const lineUnits = detectUnitMarkers(line);
      const rowUnit: SizeChartUnit = lineUnits.hasInch && !lineUnits.hasCm ? "inch" : lineUnits.hasCm && !lineUnits.hasInch ? "cm" : detectedUnit;
      const pairRe = /\b(XXS|XS|S|M|L|XL|XXL|2XL|3XL|4XL|\d{2,3})\b[:：\s]+(\d+(?:\.\d+)?(?:\s*(?:±|\+\/-)\s*\d+(?:\.\d+)?)?)/gi;
      let m: RegExpExecArray | null;
      while ((m = pairRe.exec(rest)) !== null) {
        const sizeLabel = m[1].toUpperCase();
        const parsedVal = parseValueAndTolerance(m[2]);
        if (parsedVal.target === null) continue;
        const conf = findConfidenceForTokens([pointLabel, m[1], m[2]], blocks);
        const lowConf = conf !== null && conf < 0.78;
        rows.push({
          row_id: `r_${++rowSeq}`,
          sku_ref: null,
          size_label: sizeLabel,
          item_index: null,
          point_code: pointCode,
          point_label: pointLabel,
          measurement_method: circumMode === "flat_half" ? "flat_half" : circumMode === "full_circumference" ? "full_circumference" : "linear_flat",
          circumference_mode: circumMode,
          stretch_state: STRETCHED_RE.test(pointLabel) ? "stretched" : detectedStretch,
          unit: rowUnit,
          target_value: parsedVal.target,
          tolerance_plus: parsedVal.tolPlus,
          tolerance_minus: parsedVal.tolMinus,
          confidence: conf,
          low_confidence_flag: lowConf,
          semantic_conflict_flag: false,
          conflict_reason: null,
          human_verified: !lowConf && blocks.length === 0,
        });
      }
    }
  }

  const analyzed = analyzeSizeChartRows(rows, {
    unit: detectedUnit,
    measurement_basis: detectedBasis,
    stretch_state: detectedStretch,
    mixed_units_detected: mixedUnits,
    raw_text_hint: rawText,
  });

  const finalRows = analyzed.rows.map((r) =>
    r.semantic_conflict_flag || r.low_confidence_flag || blocks.length > 0
      ? { ...r, human_verified: false }
      : r,
  );

  const requiresConfirm =
    analyzed.warnings.some((w) => w.severity === "blocking") ||
    finalRows.some((r) => !r.human_verified || r.low_confidence_flag || r.semantic_conflict_flag);

  return {
    detected_unit: detectedUnit,
    mixed_units_detected: mixedUnits,
    detected_basis: detectedBasis,
    detected_stretch_state: detectedStretch,
    rows: finalRows,
    warnings: analyzed.warnings,
    requires_human_confirmation: requiresConfirm,
  };
}

export function parsePurchaseEvidenceCandidates(
  rawText: string,
  blocks: OcrRawBlock[] = [],
): { candidates: PurchaseTextCandidate[]; warnings: string[] } {
  const candidates: PurchaseTextCandidate[] = [];
  const warnings: string[] = [];
  let seq = 0;

  const avgConf =
    blocks.length > 0 ? blocks.reduce((acc, b) => acc + Number(b.confidence ?? 0.8), 0) / blocks.length : 0.85;
  const parsedDoc = parseOcrDocument(rawText, blocks, avgConf);

  if (parsedDoc.supplier_name) {
    candidates.push({
      candidate_id: `pc_${++seq}`,
      field_kind: "supplier",
      text: parsedDoc.supplier_name,
      confidence: Number(avgConf.toFixed(4)),
      low_confidence: avgConf < 0.78,
      page: 1,
      bbox: null,
    });
  }
  if (parsedDoc.platform_order_no) {
    candidates.push({
      candidate_id: `pc_${++seq}`,
      field_kind: "platform_order_no",
      text: parsedDoc.platform_order_no,
      confidence: Number(avgConf.toFixed(4)),
      low_confidence: avgConf < 0.78,
      page: 1,
      bbox: null,
    });
  }
  if (parsedDoc.tracking_no) {
    candidates.push({
      candidate_id: `pc_${++seq}`,
      field_kind: "tracking_no",
      text: parsedDoc.tracking_no,
      confidence: Number(avgConf.toFixed(4)),
      low_confidence: avgConf < 0.78,
      page: 1,
      bbox: null,
    });
  }

  for (const row of parsedDoc.candidates) {
    if (row.item_name) {
      candidates.push({
        candidate_id: `pc_${++seq}`,
        field_kind: "label_text",
        text: row.item_name,
        confidence: row.confidence,
        low_confidence: row.confidence < 0.78,
        page: row.bbox?.page ?? null,
        bbox: row.bbox?.rect ?? null,
      });
    }
    const cs = [row.color, row.size].filter(Boolean).join(" / ");
    if (cs) {
      candidates.push({
        candidate_id: `pc_${++seq}`,
        field_kind: "color_size_hint",
        text: cs,
        confidence: row.confidence,
        low_confidence: row.confidence < 0.78,
        page: row.bbox?.page ?? null,
        bbox: row.bbox?.rect ?? null,
      });
    }
    if (row.quantity > 0) {
      candidates.push({
        candidate_id: `pc_${++seq}`,
        field_kind: "qty_hint",
        text: String(row.quantity),
        confidence: row.confidence,
        low_confidence: row.confidence < 0.78,
        page: row.bbox?.page ?? null,
        bbox: row.bbox?.rect ?? null,
      });
    }
  }

  if (candidates.length === 0 && rawText.trim()) {
    for (const line of rawText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 12)) {
      candidates.push({
        candidate_id: `pc_${++seq}`,
        field_kind: "unknown_text",
        text: line.slice(0, 200),
        confidence: blocks.length > 0 ? findConfidenceForTokens([line], blocks) : null,
        low_confidence: blocks.length > 0 ? (findConfidenceForTokens([line], blocks) ?? 0.7) < 0.78 : false,
        page: 1,
        bbox: null,
      });
    }
  }

  if (AMOUNT_RE.test(rawText)) {
    warnings.push("PURCHASE_AMOUNT_NOT_QC_FEE: Seller purchase amounts extracted from reference evidence are never QC service fees.");
  }
  if (parsedDoc.warnings.length > 0) {
    warnings.push(...parsedDoc.warnings);
  }

  return { candidates, warnings };
}
