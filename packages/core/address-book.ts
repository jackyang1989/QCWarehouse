import { z } from "zod";
import type { DB } from "../db";
import { requireCustomerActive } from "./auth";
import { assertWarehouseAccess } from "./label-templates";
import { audit, guard, idempotent, lock, one, organization, revision, role, uuid, type Actor } from "./common";
import { requireStaffPermission } from "./rbac-admin";
import {
  createAddressSnapshot,
  createAddressSnapshotSchema,
  parseChineseAddress,
  parseChineseAddressSchema,
} from "./regions";

export const ADDRESS_TYPES = [
  "freight_forwarder",
  "supplier_return",
  "other_domestic",
  "international_billing",
] as const;
export type CustomerAddressType = (typeof ADDRESS_TYPES)[number];

export const parseCustomerAddressSchema = parseChineseAddressSchema;

export const createCustomerAddressSchema = z.object({
  address_type: z.enum(ADDRESS_TYPES),
  nickname: z.string().trim().min(1).max(80),
  is_default_forwarder: z.boolean().optional().default(false),
  confirmed: z.boolean().optional(),
  raw_input_text: z.string().trim().max(2000).optional(),
  recipient_name: z.string().trim().min(1).max(120),
  contact_phone_raw: z.string().trim().min(5).max(40),
  region_version_id: z.string().uuid().optional(),
  province_region_id: z.string().uuid().optional(),
  prefecture_region_id: z.string().uuid().optional(),
  county_region_id: z.string().uuid().optional(),
  township_region_id: z.string().uuid().optional(),
  detail_address: z.string().trim().min(2).max(500),
  postal_code: z.string().trim().max(20).optional(),
  delivery_note: z.string().trim().max(500).optional(),
  market_scope: z.enum(["cn_mainland", "hk_mo_tw", "international"]).optional(),
  manual_unstandardized: z.boolean().optional().default(false),
});

export const updateCustomerAddressSchema = z.object({
  revision: z.number().int().min(1),
  address_type: z.enum(ADDRESS_TYPES).optional(),
  nickname: z.string().trim().min(1).max(80).optional(),
  is_default_forwarder: z.boolean().optional(),
  confirmed: z.boolean().optional(),
  raw_input_text: z.string().trim().max(2000).nullable().optional(),
  recipient_name: z.string().trim().min(1).max(120).optional(),
  contact_phone_raw: z.string().trim().min(5).max(40).optional(),
  region_version_id: z.string().uuid().nullable().optional(),
  province_region_id: z.string().uuid().nullable().optional(),
  prefecture_region_id: z.string().uuid().nullable().optional(),
  county_region_id: z.string().uuid().nullable().optional(),
  township_region_id: z.string().uuid().nullable().optional(),
  detail_address: z.string().trim().min(2).max(500).optional(),
  postal_code: z.string().trim().max(20).nullable().optional(),
  delivery_note: z.string().trim().max(500).nullable().optional(),
  market_scope: z.enum(["cn_mainland", "hk_mo_tw", "international"]).optional(),
  manual_unstandardized: z.boolean().optional(),
});

export const setDefaultForwarderSchema = z.object({
  revision: z.number().int().min(1).optional(),
});

export const archiveCustomerAddressSchema = z.object({
  revision: z.number().int().min(1).optional(),
  replacement_default_id: z.string().uuid().optional(),
  clear_default: z.boolean().optional().default(false),
});

export const staffCopyAddressSchema = z.object({
  batch_id: z.string().uuid().optional(),
  purpose_note: z.string().trim().max(200).optional(),
});

export function rejectRetiredMemberCodeFields(rawBody: Record<string, unknown>) {
  if (rawBody && typeof rawBody === "object") {
    guard(
      !("member_code" in rawBody) && !("insert_position" in rawBody),
      "MEMBER_CODE_FIELD_RETIRED",
      "Freight forwarder identification text must stay inline inside recipient_name or detail_address; standalone member_code / insert_position fields are not allowed.",
      422,
    );
  }
}

export function maskPhone(raw: string | null | undefined): string {
  const s = String(raw ?? "").trim();
  if (!s) return "—";
  if (s.length <= 4) return "****";
  if (s.length <= 7) return `${s.slice(0, 2)}***${s.slice(-2)}`;
  return `${s.slice(0, 3)}****${s.slice(-4)}`;
}

export function maskAddressSummary(row: {
  region_path_names_zh?: string[] | null;
  detail_address?: string | null;
}): string {
  const regionPart = (row.region_path_names_zh ?? []).filter(Boolean).join(" ");
  const detail = String(row.detail_address ?? "").trim();
  const shortDetail =
    detail.length <= 6
      ? detail
      : `${detail.slice(0, 4)}***${detail.slice(-4)}`;
  return [regionPart, shortDetail].filter(Boolean).join(" ") || "—";
}

/**
 * Formats complete Chinese shipping copy text directly from an immutable address snapshot.
 * If legacy shipments carry an explicit historical member_code not already inside recipient/address,
 * appends it at most once without duplication.
 */
export function buildStandardShippingText(
  snap: {
    recipient_name: string;
    contact_phone_raw: string;
    region_path_names_zh?: string[] | null;
    detail_address: string;
    postal_code?: string | null;
    delivery_note?: string | null;
  },
  legacyMemberCode?: string | null,
): string {
  const regionLine = (snap.region_path_names_zh ?? []).filter(Boolean).join("");
  const baseAddress = `${regionLine}${snap.detail_address}`.trim();
  const code = String(legacyMemberCode ?? "").trim();
  const alreadyEmbedded =
    !code ||
    snap.recipient_name.includes(code) ||
    snap.detail_address.includes(code) ||
    (snap.delivery_note ?? "").includes(code);
  const recipientLine = alreadyEmbedded ? snap.recipient_name : `${snap.recipient_name}（${code}）`;
  const lines = [
    `收件人：${recipientLine}`,
    `电话：${snap.contact_phone_raw}`,
    `地址：${baseAddress}${snap.postal_code ? `（邮编：${snap.postal_code}）` : ""}`,
  ];
  if (snap.delivery_note) {
    lines.push(`备注：${snap.delivery_note}`);
  }
  return lines.join("\n");
}

function buildSnapshotPurpose(addressType: CustomerAddressType): z.infer<typeof createAddressSnapshotSchema>["purpose"] {
  return addressType;
}

function presentBookSummary(row: Record<string, any>) {
  return {
    id: String(row.id),
    address_type: String(row.address_type),
    nickname: String(row.nickname),
    is_default_forwarder: Boolean(row.is_default_forwarder),
    recipient_name: String(row.recipient_name),
    phone_masked: maskPhone(String(row.contact_phone_raw)),
    address_summary: maskAddressSummary(row),
    region_path_codes: Array.isArray(row.region_path_codes) ? row.region_path_codes : [],
    region_path_names_zh: Array.isArray(row.region_path_names_zh) ? row.region_path_names_zh : [],
    market_scope: String(row.market_scope),
    parse_status: String(row.parse_status),
    domestic_deliverable: Boolean(row.domestic_deliverable),
    latest_snapshot_id: String(row.latest_snapshot_id),
    usage_count: Number(row.usage_count ?? 0),
    last_used_at: row.last_used_at ?? null,
    status: String(row.status),
    revision: Number(row.revision),
    updated_at: row.updated_at,
  };
}

export async function parseCustomerAddress(db: DB, actor: Actor, rawBody: Record<string, unknown>) {
  await requireCustomerActive(db, actor);
  const org = organization(actor);
  const input = parseCustomerAddressSchema.parse(rawBody);
  const parsed = await parseChineseAddress(db, input);

  const normalizedDetail = parsed.detail_address.replace(/\s+/g, "").toLowerCase();
  const activeRows = (
    await db.query<{ id: string; nickname: string; address_type: string; recipient_name: string; contact_phone_raw: string; detail_address: string }>(
      `SELECT id, nickname, address_type, recipient_name, contact_phone_raw, detail_address
       FROM customer_address_book
       WHERE org_id = $1 AND status = 'active'
       ORDER BY updated_at DESC
       LIMIT 100`,
      [org],
    )
  ).rows;

  const possibleDuplicates = activeRows
    .filter((r) => {
      const samePhone = parsed.contact_phone_normalized && r.contact_phone_raw.replace(/\s+/g, "") === parsed.contact_phone_normalized;
      const d = r.detail_address.replace(/\s+/g, "").toLowerCase();
      return Boolean(samePhone && (d === normalizedDetail || d.includes(normalizedDetail) || normalizedDetail.includes(d)));
    })
    .map((r) => ({
      id: r.id,
      nickname: r.nickname,
      address_type: r.address_type,
      recipient_name: r.recipient_name,
      phone_masked: maskPhone(r.contact_phone_raw),
    }));

  return {
    ...parsed,
    possible_duplicates: possibleDuplicates,
    confirmation_required: true,
  };
}

export async function listCustomerAddresses(
  db: DB,
  actor: Actor,
  filters: { address_type?: string; include_archived?: boolean } = {},
) {
  await requireCustomerActive(db, actor);
  const org = organization(actor);
  const { rows } = await db.query<Record<string, any>>(
    `SELECT *
     FROM customer_address_book
     WHERE org_id = $1
       AND ($2::text IS NULL OR address_type = $2)
       AND ($3::boolean = true OR status = 'active')
     ORDER BY (status = 'active') DESC, is_default_forwarder DESC, usage_count DESC, updated_at DESC`,
    [org, filters.address_type ?? null, Boolean(filters.include_archived)],
  );

  const defaultRow = rows.find((r) => r.status === "active" && r.is_default_forwarder === true) ?? null;
  return {
    items: rows.map(presentBookSummary),
    default_forwarder_id: defaultRow ? String(defaultRow.id) : null,
    stats: {
      total_active: rows.filter((r) => r.status === "active").length,
      freight_forwarder_count: rows.filter((r) => r.status === "active" && r.address_type === "freight_forwarder").length,
      supplier_return_count: rows.filter((r) => r.status === "active" && r.address_type === "supplier_return").length,
    },
  };
}

export async function getCustomerAddressDetail(db: DB, actor: Actor, addressId: string) {
  await requireCustomerActive(db, actor);
  const org = organization(actor);
  const row = (
    await db.query<Record<string, any>>(
      `SELECT b.*, rdv.version_code AS region_version_code
       FROM customer_address_book b
       LEFT JOIN region_dataset_versions rdv ON rdv.id = b.region_dataset_version_id
       WHERE b.id = $1`,
      [addressId],
    )
  ).rows[0];
  guard(row, "NOT_FOUND", "Address book entry not found.", 404);
  guard(row.org_id === org, "FORBIDDEN", "You cannot access another customer's address book entry.", 403);

  const usageHistory = (
    await db.query<Record<string, any>>(
      `SELECT l.id, l.address_snapshot_id, l.entity_type, l.entity_id, l.note, l.created_at
       FROM customer_address_usage_log l
       WHERE l.address_book_id = $1 AND l.org_id = $2
       ORDER BY l.created_at DESC
       LIMIT 30`,
      [addressId, org],
    )
  ).rows;

  return {
    ...presentBookSummary(row),
    contact_phone_raw: String(row.contact_phone_raw),
    contact_phone_normalized: row.contact_phone_normalized ?? null,
    region_dataset_version_id: row.region_dataset_version_id ?? null,
    region_version_code: row.region_version_code ?? null,
    province_region_id: row.province_region_id ?? null,
    prefecture_region_id: row.prefecture_region_id ?? null,
    county_region_id: row.county_region_id ?? null,
    township_region_id: row.township_region_id ?? null,
    detail_address: String(row.detail_address),
    postal_code: row.postal_code ?? null,
    delivery_note: row.delivery_note ?? null,
    raw_input_text: row.raw_input_text ?? null,
    archived_at: row.archived_at ?? null,
    formatted_shipping_text: buildStandardShippingText({
      recipient_name: String(row.recipient_name),
      contact_phone_raw: String(row.contact_phone_raw),
      region_path_names_zh: Array.isArray(row.region_path_names_zh) ? row.region_path_names_zh : [],
      detail_address: String(row.detail_address),
      postal_code: row.postal_code ?? null,
      delivery_note: row.delivery_note ?? null,
    }),
    usage_history: usageHistory,
  };
}

export async function createCustomerAddress(db: DB, actor: Actor, rawBody: Record<string, unknown>) {
  await requireCustomerActive(db, actor);
  rejectRetiredMemberCodeFields(rawBody);
  const input = createCustomerAddressSchema.parse(rawBody);
  const org = organization(actor);
  await lock(db, "org:" + org);

  guard(
    input.confirmed !== false && (!input.raw_input_text || input.confirmed === true),
    "CONFIRMATION_REQUIRED",
    "Parsed address fields must be explicitly reviewed and confirmed before saving.",
    422,
  );
  if (input.is_default_forwarder) {
    guard(
      input.address_type === "freight_forwarder",
      "DEFAULT_FORWARDER_TYPE_INVALID",
      "Only freight forwarder addresses can be marked as the default forwarder; seller return addresses cannot be used as default forwarder.",
      422,
    );
  }

  const marketScope =
    input.market_scope ?? (input.address_type === "international_billing" ? "international" : "cn_mainland");
  const manualUnstandardized =
    input.manual_unstandardized ||
    (marketScope !== "cn_mainland" &&
      !input.province_region_id &&
      !input.prefecture_region_id &&
      !input.county_region_id &&
      !input.township_region_id);

  const snapshot = await createAddressSnapshot(db, actor, {
    purpose: buildSnapshotPurpose(input.address_type),
    raw_input_text: input.raw_input_text,
    recipient_name: input.recipient_name,
    contact_phone_raw: input.contact_phone_raw,
    region_version_id: input.region_version_id,
    province_region_id: input.province_region_id,
    prefecture_region_id: input.prefecture_region_id,
    county_region_id: input.county_region_id,
    township_region_id: input.township_region_id,
    detail_address: input.detail_address,
    postal_code: input.postal_code,
    delivery_note: input.delivery_note,
    market_scope: marketScope,
    manual_unstandardized: manualUnstandardized,
  });

  if (input.is_default_forwarder) {
    await db.query(
      `UPDATE customer_address_book
       SET is_default_forwarder = false, updated_at = now(), updated_by = $2
       WHERE org_id = $1 AND is_default_forwarder = true`,
      [org, actor.id],
    );
  }

  const entryId = uuid();
  const inserted = await one<Record<string, any>>(
    db,
    `INSERT INTO customer_address_book (
       id, org_id, owner_user_id, address_type, nickname, is_default_forwarder,
       recipient_name, contact_phone_raw, contact_phone_normalized,
       region_dataset_version_id, province_region_id, prefecture_region_id, county_region_id, township_region_id,
       region_path_codes, region_path_names_zh, detail_address, postal_code, delivery_note, raw_input_text,
       market_scope, parse_status, domestic_deliverable, latest_snapshot_id, created_by, updated_by
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       $7, $8, $9,
       $10, $11, $12, $13, $14,
       $15::text[], $16::text[], $17, $18, $19, $20,
       $21, $22, $23, $24, $25, $25
     )
     RETURNING *`,
    [
      entryId,
      org,
      actor.id,
      input.address_type,
      input.nickname,
      Boolean(input.is_default_forwarder),
      snapshot.recipient_name,
      snapshot.contact_phone_raw,
      snapshot.contact_phone_normalized,
      snapshot.region_dataset_version_id,
      snapshot.province_region_id,
      snapshot.prefecture_region_id,
      snapshot.county_region_id,
      snapshot.township_region_id,
      snapshot.region_path_codes,
      snapshot.region_path_names_zh,
      snapshot.detail_address,
      snapshot.postal_code,
      snapshot.delivery_note,
      snapshot.raw_input_text,
      snapshot.market_scope,
      snapshot.parse_status,
      snapshot.domestic_deliverable,
      snapshot.id,
      actor.id,
    ],
  );

  await audit(db, actor, "create_customer_address", "customer_address_book", entryId, {
    address_type: input.address_type,
    is_default_forwarder: Boolean(input.is_default_forwarder),
    market_scope: snapshot.market_scope,
    latest_snapshot_id: snapshot.id,
    phone_masked: maskPhone(String(snapshot.contact_phone_raw)),
  });

  return getCustomerAddressDetail(db, actor, String(inserted.id));
}

export async function updateCustomerAddress(
  db: DB,
  actor: Actor,
  addressId: string,
  rawBody: Record<string, unknown>,
) {
  await requireCustomerActive(db, actor);
  rejectRetiredMemberCodeFields(rawBody);
  const input = updateCustomerAddressSchema.parse(rawBody);
  const org = organization(actor);
  await lock(db, "org:" + org);

  const cur = (
    await db.query<Record<string, any>>(`SELECT * FROM customer_address_book WHERE id = $1 FOR UPDATE`, [addressId])
  ).rows[0];
  guard(cur, "NOT_FOUND", "Address book entry not found.", 404);
  guard(cur.org_id === org, "FORBIDDEN", "You cannot modify another customer's address book entry.", 403);
  guard(cur.status === "active", "INVALID_STATE", "Archived addresses cannot be edited.", 409);
  revision(Number(cur.revision), input.revision);

  const nextType = (input.address_type ?? cur.address_type) as CustomerAddressType;
  const nextDefault = input.is_default_forwarder !== undefined ? input.is_default_forwarder : Boolean(cur.is_default_forwarder);
  if (nextDefault) {
    guard(
      nextType === "freight_forwarder",
      "DEFAULT_FORWARDER_TYPE_INVALID",
      "Only freight forwarder addresses can be marked as default forwarder.",
      422,
    );
  }

  guard(
    input.confirmed !== false && (!input.raw_input_text || input.confirmed === true),
    "CONFIRMATION_REQUIRED",
    "Parsed address fields must be explicitly reviewed and confirmed before saving.",
    422,
  );

  const nextMarketScope = (input.market_scope ?? cur.market_scope) as "cn_mainland" | "hk_mo_tw" | "international";
  const clearingNonMainland =
    nextMarketScope !== "cn_mainland" &&
    input.province_region_id === undefined &&
    input.prefecture_region_id === undefined &&
    input.county_region_id === undefined &&
    input.township_region_id === undefined;
  const provinceChanged =
    input.province_region_id !== undefined && input.province_region_id !== (cur.province_region_id ?? null);
  const prefectureChanged =
    input.prefecture_region_id !== undefined && input.prefecture_region_id !== (cur.prefecture_region_id ?? null);

  const nextProvince = clearingNonMainland
    ? undefined
    : input.province_region_id === null
      ? undefined
      : (input.province_region_id ?? cur.province_region_id ?? undefined);
  const nextPrefecture =
    clearingNonMainland || (provinceChanged && input.prefecture_region_id === undefined)
      ? undefined
      : input.prefecture_region_id === null
        ? undefined
        : (input.prefecture_region_id ?? cur.prefecture_region_id ?? undefined);
  const nextCounty =
    clearingNonMainland || ((provinceChanged || prefectureChanged) && input.county_region_id === undefined)
      ? undefined
      : input.county_region_id === null
        ? undefined
        : (input.county_region_id ?? cur.county_region_id ?? undefined);
  const nextTownship =
    clearingNonMainland || ((provinceChanged || prefectureChanged) && input.township_region_id === undefined)
      ? undefined
      : input.township_region_id === null
        ? undefined
        : (input.township_region_id ?? cur.township_region_id ?? undefined);

  const nextRegionVersionId = clearingNonMainland
    ? undefined
    : input.region_version_id === null
      ? undefined
      : (input.region_version_id ?? cur.region_dataset_version_id ?? undefined);

  const manualUnstandardized =
    input.manual_unstandardized ??
    (nextMarketScope !== "cn_mainland" && !nextProvince && !nextPrefecture && !nextCounty && !nextTownship);

  const newSnap = await createAddressSnapshot(db, actor, {
    purpose: buildSnapshotPurpose(nextType),
    raw_input_text: input.raw_input_text === null ? undefined : (input.raw_input_text ?? cur.raw_input_text ?? undefined),
    recipient_name: input.recipient_name ?? String(cur.recipient_name),
    contact_phone_raw: input.contact_phone_raw ?? String(cur.contact_phone_raw),
    region_version_id: nextRegionVersionId,
    province_region_id: nextProvince,
    prefecture_region_id: nextPrefecture,
    county_region_id: nextCounty,
    township_region_id: nextTownship,
    detail_address: input.detail_address ?? String(cur.detail_address),
    postal_code: input.postal_code === null ? undefined : (input.postal_code ?? cur.postal_code ?? undefined),
    delivery_note: input.delivery_note === null ? undefined : (input.delivery_note ?? cur.delivery_note ?? undefined),
    market_scope: nextMarketScope,
    manual_unstandardized: manualUnstandardized,
  });

  if (nextDefault && !cur.is_default_forwarder) {
    await db.query(
      `UPDATE customer_address_book
       SET is_default_forwarder = false, updated_at = now(), updated_by = $2
       WHERE org_id = $1 AND is_default_forwarder = true AND id <> $3`,
      [org, actor.id, addressId],
    );
  }

  await db.query(
    `UPDATE customer_address_book
     SET address_type = $2,
         nickname = $3,
         is_default_forwarder = $4,
         recipient_name = $5,
         contact_phone_raw = $6,
         contact_phone_normalized = $7,
         region_dataset_version_id = $8,
         province_region_id = $9,
         prefecture_region_id = $10,
         county_region_id = $11,
         township_region_id = $12,
         region_path_codes = $13::text[],
         region_path_names_zh = $14::text[],
         detail_address = $15,
         postal_code = $16,
         delivery_note = $17,
         raw_input_text = $18,
         market_scope = $19,
         parse_status = $20,
         domestic_deliverable = $21,
         latest_snapshot_id = $22,
         revision = revision + 1,
         updated_by = $23,
         updated_at = now()
     WHERE id = $1`,
    [
      addressId,
      nextType,
      input.nickname ?? cur.nickname,
      nextDefault,
      newSnap.recipient_name,
      newSnap.contact_phone_raw,
      newSnap.contact_phone_normalized,
      newSnap.region_dataset_version_id,
      newSnap.province_region_id,
      newSnap.prefecture_region_id,
      newSnap.county_region_id,
      newSnap.township_region_id,
      newSnap.region_path_codes,
      newSnap.region_path_names_zh,
      newSnap.detail_address,
      newSnap.postal_code,
      newSnap.delivery_note,
      newSnap.raw_input_text,
      newSnap.market_scope,
      newSnap.parse_status,
      newSnap.domestic_deliverable,
      newSnap.id,
      actor.id,
    ],
  );

  await audit(db, actor, "update_customer_address", "customer_address_book", addressId, {
    revision: Number(cur.revision) + 1,
    previous_snapshot_id: cur.latest_snapshot_id,
    new_snapshot_id: newSnap.id,
    is_default_forwarder: nextDefault,
    phone_masked: maskPhone(String(newSnap.contact_phone_raw)),
  });

  return getCustomerAddressDetail(db, actor, addressId);
}

export async function setDefaultForwarderAddress(
  db: DB,
  actor: Actor,
  addressId: string,
  rawBody: Record<string, unknown>,
) {
  await requireCustomerActive(db, actor);
  const input = setDefaultForwarderSchema.parse(rawBody ?? {});
  const org = organization(actor);
  await lock(db, "org:" + org);

  const cur = (
    await db.query<Record<string, any>>(`SELECT * FROM customer_address_book WHERE id = $1 FOR UPDATE`, [addressId])
  ).rows[0];
  guard(cur, "NOT_FOUND", "Address book entry not found.", 404);
  guard(cur.org_id === org, "FORBIDDEN", "You cannot modify another customer's address book entry.", 403);
  guard(cur.status === "active", "INVALID_STATE", "Archived addresses cannot be set as default forwarder.", 409);
  guard(
    cur.address_type === "freight_forwarder",
    "DEFAULT_FORWARDER_TYPE_INVALID",
    "Only freight forwarder addresses can be marked as the default forwarder.",
    422,
  );
  if (input.revision !== undefined) revision(Number(cur.revision), input.revision);

  await db.query(
    `UPDATE customer_address_book
     SET is_default_forwarder = false, updated_at = now(), updated_by = $2
     WHERE org_id = $1 AND is_default_forwarder = true AND id <> $3`,
    [org, actor.id, addressId],
  );
  await db.query(
    `UPDATE customer_address_book
     SET is_default_forwarder = true, revision = revision + 1, updated_at = now(), updated_by = $2
     WHERE id = $1`,
    [addressId, actor.id],
  );

  await audit(db, actor, "set_default_forwarder_address", "customer_address_book", addressId, {
    address_type: cur.address_type,
    latest_snapshot_id: cur.latest_snapshot_id,
  });

  return getCustomerAddressDetail(db, actor, addressId);
}

export async function archiveCustomerAddress(
  db: DB,
  actor: Actor,
  addressId: string,
  rawBody: Record<string, unknown>,
) {
  await requireCustomerActive(db, actor);
  const input = archiveCustomerAddressSchema.parse(rawBody ?? {});
  const org = organization(actor);
  await lock(db, "org:" + org);

  const cur = (
    await db.query<Record<string, any>>(`SELECT * FROM customer_address_book WHERE id = $1 FOR UPDATE`, [addressId])
  ).rows[0];
  guard(cur, "NOT_FOUND", "Address book entry not found.", 404);
  guard(cur.org_id === org, "FORBIDDEN", "You cannot archive another customer's address book entry.", 403);
  guard(cur.status === "active", "INVALID_STATE", "Address book entry is already archived.", 409);
  if (input.revision !== undefined) revision(Number(cur.revision), input.revision);

  if (cur.is_default_forwarder) {
    guard(
      Boolean(input.replacement_default_id) || input.clear_default === true,
      "DEFAULT_ADDRESS_ACTION_REQUIRED",
      "Archiving the default freight forwarder requires selecting a replacement freight forwarder or explicitly clearing the default forwarder.",
      409,
    );
    if (input.replacement_default_id) {
      guard(input.replacement_default_id !== addressId, "INVALID_REQUEST", "Replacement default must be a different address.", 422);
      const rep = (
        await db.query<Record<string, any>>(
          `SELECT * FROM customer_address_book WHERE id = $1 AND org_id = $2 FOR UPDATE`,
          [input.replacement_default_id, org],
        )
      ).rows[0];
      guard(
        rep && rep.status === "active" && rep.address_type === "freight_forwarder",
        "DEFAULT_FORWARDER_TYPE_INVALID",
        "Replacement default address must be an active freight forwarder address in your account.",
        422,
      );
    }
  }

  await db.query(
    `UPDATE customer_address_book
     SET status = 'archived',
         is_default_forwarder = false,
         archived_at = now(),
         revision = revision + 1,
         updated_by = $2,
         updated_at = now()
     WHERE id = $1`,
    [addressId, actor.id],
  );

  if (cur.is_default_forwarder && input.replacement_default_id) {
    await db.query(
      `UPDATE customer_address_book
       SET is_default_forwarder = true, revision = revision + 1, updated_by = $2, updated_at = now()
       WHERE id = $1`,
      [input.replacement_default_id, actor.id],
    );
  }

  await audit(db, actor, "archive_customer_address", "customer_address_book", addressId, {
    was_default_forwarder: Boolean(cur.is_default_forwarder),
    replacement_default_id: input.replacement_default_id ?? null,
    cleared_default: Boolean(cur.is_default_forwarder && input.clear_default),
  });

  return {
    ok: true,
    id: addressId,
    status: "archived",
    replacement_default_id: input.replacement_default_id ?? null,
  };
}

export async function resolveAddressForDispatch(
  db: DB,
  orgId: string,
  action: string,
  ref: { address_book_id?: string; address_snapshot_id?: string },
) {
  let bookId: string | null = ref.address_book_id ?? null;
  let snap: Record<string, any> | undefined;

  if (ref.address_book_id) {
    const book = (
      await db.query<Record<string, any>>(
        `SELECT * FROM customer_address_book WHERE id = $1 AND org_id = $2`,
        [ref.address_book_id, orgId],
      )
    ).rows[0];
    guard(book, "NOT_FOUND", "Selected address book entry does not belong to this organization.", 404);
    guard(book.status === "active", "INVALID_STATE", "Archived addresses cannot be selected for new shipments.", 409);
    const snapId = ref.address_snapshot_id ?? String(book.latest_snapshot_id);
    snap = (await db.query<Record<string, any>>(`SELECT * FROM address_snapshots WHERE id = $1`, [snapId])).rows[0];
    guard(snap && snap.org_id === orgId, "NOT_FOUND", "Address snapshot not found.", 404);
  } else if (ref.address_snapshot_id) {
    snap = (
      await db.query<Record<string, any>>(`SELECT * FROM address_snapshots WHERE id = $1`, [ref.address_snapshot_id])
    ).rows[0];
    guard(snap, "NOT_FOUND", "Address snapshot not found.", 404);
    guard(snap.org_id === orgId, "FORBIDDEN", "Cross-organization address snapshots cannot be used.", 403);
    const linked = (
      await db.query<{ id: string }>(
        `SELECT id FROM customer_address_book WHERE latest_snapshot_id = $1 AND org_id = $2 LIMIT 1`,
        [snap.id, orgId],
      )
    ).rows[0];
    bookId = linked?.id ?? null;
  }

  guard(snap, "DESTINATION_INCOMPLETE", "Provide a valid shipping address.", 422);
  guard(
    !/[*＊]{2,}/.test(String(snap.contact_phone_raw ?? "")),
    "MASKED_PHONE_NOT_DISPATCHABLE",
    "Masked contact phone numbers cannot be used for dispatch.",
    422,
  );
  if (action !== "international_billing") {
    guard(
      snap.market_scope === "cn_mainland" && Boolean(snap.domestic_deliverable),
      "ADDRESS_NOT_DOMESTIC_DELIVERABLE",
      "Only confirmed mainland China domestic addresses are eligible for domestic warehouse dispatch.",
      422,
    );
  }

  const fullAddress = `${(Array.isArray(snap.region_path_names_zh) ? snap.region_path_names_zh : []).join("")}${snap.detail_address}`.trim();
  const formattedText = buildStandardShippingText({
    recipient_name: String(snap.recipient_name),
    contact_phone_raw: String(snap.contact_phone_raw),
    region_path_names_zh: Array.isArray(snap.region_path_names_zh) ? snap.region_path_names_zh : [],
    detail_address: String(snap.detail_address),
    postal_code: snap.postal_code ?? null,
    delivery_note: snap.delivery_note ?? null,
  });

  return {
    address_book_id: bookId,
    address_snapshot_id: String(snap.id),
    destination: {
      recipient: String(snap.recipient_name),
      phone: String(snap.contact_phone_raw),
      address: fullAddress,
      address_book_id: bookId,
      address_snapshot_id: String(snap.id),
      region_path_codes: Array.isArray(snap.region_path_codes) ? snap.region_path_codes : [],
      region_path_names_zh: Array.isArray(snap.region_path_names_zh) ? snap.region_path_names_zh : [],
      detail_address: String(snap.detail_address),
      postal_code: snap.postal_code ?? null,
      delivery_note: snap.delivery_note ?? null,
      market_scope: String(snap.market_scope),
    },
    formatted_shipping_text: formattedText,
  };
}

export async function recordAddressUsage(
  db: DB,
  params: {
    orgId: string;
    addressBookId: string | null;
    addressSnapshotId: string;
    entityType: "disposition" | "dispatch_batch" | "shipping_quote" | "shipment" | "staff_copy";
    entityId: string;
    actorId: string;
    note?: string | null;
  },
) {
  await db.query(
    `INSERT INTO customer_address_usage_log (
       org_id, address_book_id, address_snapshot_id, entity_type, entity_id, actor_id, note
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      params.orgId,
      params.addressBookId,
      params.addressSnapshotId,
      params.entityType,
      params.entityId,
      params.actorId,
      params.note ?? null,
    ],
  );
  if (params.addressBookId) {
    await db.query(
      `UPDATE customer_address_book
       SET usage_count = usage_count + 1, last_used_at = now()
       WHERE id = $1 AND org_id = $2`,
      [params.addressBookId, params.orgId],
    );
  }
}

export async function staffCopyAddressSnapshot(
  db: DB,
  actor: Actor,
  snapshotId: string,
  rawBody: Record<string, unknown>,
  key:string,
) {
  await requireStaffPermission(db, actor, "address.copy_shipping_text");
  const input = staffCopyAddressSchema.parse(rawBody ?? {});

  const snap = (
    await db.query<Record<string, any>>(`SELECT * FROM address_snapshots WHERE id = $1`, [snapshotId])
  ).rows[0];
  guard(snap, "NOT_FOUND", "Address snapshot not found.", 404);

  let legacyMemberCode: string | null = null;
  if (input.batch_id) {
    const batchRow = (
      await db.query<{ org_id: string; address_snapshot_id:string|null; destination_snapshot: Record<string, any> | null }>(
        `SELECT org_id, address_snapshot_id, destination_snapshot FROM dispatch_batches WHERE id = $1`,
        [input.batch_id],
      )
    ).rows[0];
    guard(batchRow, "NOT_FOUND", "Dispatch batch not found.", 404);
    guard(
      batchRow.org_id === snap.org_id && batchRow.address_snapshot_id === snapshotId,
      "FORBIDDEN",
      "Dispatch batch does not match this address snapshot.",
      403,
    );
    const jobs=(await db.query<{id:string;warehouse_id:string}>(
      `select j.id,j.warehouse_id from outbound_pick_pack_jobs j
       join dispatch_batches b on b.id=j.dispatch_batch_id and b.org_id=j.org_id
       where j.dispatch_batch_id=$1 and j.org_id=$2 and j.address_snapshot_id=$3 and b.address_snapshot_id=$3
         and j.status not in ('cancelled','superseded')`,[input.batch_id,snap.org_id,snapshotId])).rows;
    guard(jobs.length===1,"OUTBOUND_RELEASE_BLOCKED","请先在寄件任务核对批次、收件快照及出库条件。",409);
    await assertWarehouseAccess(db,actor,jobs[0].warehouse_id);
    const {evaluateOutboundJobReleaseEligibility}=await import("./outbound-packing");
    const eligibility=await evaluateOutboundJobReleaseEligibility(db,jobs[0].id,{lockRows:true});
    guard(eligibility.eligible&&eligibility.remaining_item_count>0,"OUTBOUND_RELEASE_BLOCKED","该批次没有已放行的待寄件实物。",409);
    if (batchRow.destination_snapshot?.member_code) {
      legacyMemberCode = String(batchRow.destination_snapshot.member_code);
    }
  } else {
    const activeBook=await db.query(
      "select 1 from customer_address_book where org_id=$1 and latest_snapshot_id=$2 and status='active'",
      [snap.org_id,snapshotId]);
    guard(activeBook.rowCount,"NOT_FOUND","非当前有效地址簿记录。",404);
    const pending=await db.query(
      `select 1 from dispatch_batches b join dispatch_batch_items i on i.batch_id=b.id
       where b.org_id=$1 and b.address_snapshot_id=$2 and b.state not in ('cancelled','shipped','completed')
       and i.released_at is null and not exists(select 1 from shipment_items si where si.item_id=i.item_id and si.batch_id=b.id)
       limit 1`,[snap.org_id,snapshotId]);
    guard(!pending.rowCount,"DISPATCH_BATCH_REQUIRED","该收件快照存在待寄件实物，请从对应寄件任务复制。",409);
  }

  const fullChineseAddress = `${(Array.isArray(snap.region_path_names_zh) ? snap.region_path_names_zh : []).join("")}${snap.detail_address}`.trim();
  const formattedText = buildStandardShippingText(
    {
      recipient_name: String(snap.recipient_name),
      contact_phone_raw: String(snap.contact_phone_raw),
      region_path_names_zh: Array.isArray(snap.region_path_names_zh) ? snap.region_path_names_zh : [],
      detail_address: String(snap.detail_address),
      postal_code: snap.postal_code ?? null,
      delivery_note: snap.delivery_note ?? null,
    },
    legacyMemberCode,
  );

  // Never cache a plaintext response, even for replay. Recheck permissions and dispatch eligibility first.
  await idempotent(db,actor.id+":address-copy:"+snapshotId,key,input,async()=>{
    if (snap.org_id) {
      const bookRow = (
        await db.query<{ id: string }>(
          `SELECT id FROM customer_address_book WHERE latest_snapshot_id = $1 AND org_id = $2 LIMIT 1`,
          [snapshotId, snap.org_id],
        )
      ).rows[0];
      await db.query(
        `INSERT INTO customer_address_usage_log (
           org_id, address_book_id, address_snapshot_id, entity_type, entity_id, actor_id, note
         ) VALUES ($1, $2, $3, 'staff_copy', $4, $5, $6)`,
        [
          snap.org_id,
          bookRow?.id ?? null,
          snapshotId,
          input.batch_id ?? snapshotId,
          actor.id,
          input.batch_id ? "dispatch_batch_copy" : "address_book_copy",
        ],
      );
    }

    // Privacy guard (SEC-01): NEVER write full plaintext recipient, phone, or street address into audit_logs
    await audit(db, actor, "copy_shipping_address_text", "address_snapshots", snapshotId, {
      batch_id: input.batch_id ?? null,
      org_id: snap.org_id ?? null,
      phone_masked: maskPhone(String(snap.contact_phone_raw)),
      address_summary: maskAddressSummary({
        region_path_names_zh: snap.region_path_names_zh,
        detail_address: String(snap.detail_address),
      }),
    });

    return {audited:true};
  });
  return {
    snapshot_id: String(snap.id),
    recipient_name: String(snap.recipient_name),
    contact_phone: String(snap.contact_phone_raw),
    full_chinese_address: fullChineseAddress,
    postal_code: snap.postal_code ?? null,
    delivery_note: snap.delivery_note ?? null,
    formatted_shipping_text: formattedText,
  };
}

export async function listStaffOrgAddressSnapshots(db: DB, actor: Actor, orgId: string) {
  await requireStaffPermission(db, actor, "address.read_customer");
  const rows = (
    await db.query<Record<string, any>>(
      `SELECT id, org_id, address_type, nickname, is_default_forwarder,
              recipient_name, contact_phone_raw, region_path_codes, region_path_names_zh, detail_address,
              market_scope, parse_status, domestic_deliverable, latest_snapshot_id,
              usage_count, last_used_at, status, revision, updated_at
       FROM customer_address_book
       WHERE org_id = $1
       ORDER BY (status = 'active') DESC, is_default_forwarder DESC, updated_at DESC`,
      [orgId],
    )
  ).rows;
  return {
    org_id: orgId,
    items: rows.map(presentBookSummary),
  };
}
