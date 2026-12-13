import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const files = {
  regular: "NotoSansSC-Regular.ttf",
  bold: "NotoSansSC-Bold.ttf",
  latin: "dist/compiled/@vercel/og/Geist-Regular.ttf",
} as const;

// These are runtime assets, not JavaScript modules. The API's file trace
// includes the three files at exactly these paths under its deployment root.
// Workers invoked from a different cwd can resolve the package, never the TTF.
export function readReportFont(face: keyof typeof files): Buffer {
  const installed = path.join(process.cwd(), "node_modules", face === "latin" ? "next" : "@reogrid/font-sc", files[face]);
  if (existsSync(installed)) return wordAlignReportFont(readFileSync(installed));
  const local = createRequire(import.meta.url);
  const manifest = face === "latin" ? local.resolve("next/package.json") : local.resolve("@reogrid/font-sc/package.json");
  // Only non-root workers use this fallback. Its three allowlisted assets
  // are traced explicitly in next.config.ts; inferring a package root from
  // the resolved manifest would otherwise bundle the entire repository.
  const fallback = path.join(/*turbopackIgnore: true*/ path.dirname(manifest), files[face]);
  return wordAlignReportFont(readFileSync(/*turbopackIgnore: true*/ fallback));
}

// Fontkit compacts a small subset's loca offsets into *two-byte units*.
// Noto Sans SC's long loca table permits odd offsets. Rounding those down
// silently replaces valid outlines with blank glyphs in PDFium and Quartz.
// Word-align original glyphs before subsetting. Preserve every glyph ID,
// composite reference, advance and Unicode mapping; never edit installed fonts.
export function wordAlignReportFont(source: Buffer): Buffer {
  if (source.readUInt32BE(0) !== 0x00010000) throw new Error("Expected TrueType outlines");
  const count = source.readUInt16BE(4);
  const tables = Array.from({ length: count }, (_, i) => {
    const entry = 12 + 16 * i;
    const start = source.readUInt32BE(entry + 8);
    const length = source.readUInt32BE(entry + 12);
    return { entry, name: source.toString("ascii", entry, entry + 4), bytes: source.subarray(start, start + length) };
  });
  const table = (name: string) => {
    const found = tables.find(t => t.name === name);
    if (!found) throw new Error("Missing TrueType table: " + name);
    return found;
  };
  const head = table("head");
  if (head.bytes.readInt16BE(50) === 0) return source;
  const glyf = table("glyf");
  const loca = table("loca");
  const n = table("maxp").bytes.readUInt16BE(4);
  const offsets = Buffer.alloc((n + 1) * 4);
  const outlines = Buffer.alloc(glyf.bytes.length + n);
  let cursor = 0;
  for (let i = 0; i < n; i++) {
    const start = loca.bytes.readUInt32BE(i * 4);
    const end = loca.bytes.readUInt32BE(i * 4 + 4);
    if (end < start || end > glyf.bytes.length) throw new Error("Invalid TrueType glyph offset");
    cursor += glyf.bytes.copy(outlines, cursor, start, end);
    cursor += cursor % 2;
    offsets.writeUInt32BE(cursor, i * 4 + 4);
  }
  glyf.bytes = outlines.subarray(0, cursor);
  loca.bytes = offsets;
  const headerSize = 12 + 16 * count;
  const align = (length: number) => (length + 3) & ~3;
  const dest = Buffer.alloc(tables.reduce((size, t) => size + align(t.bytes.length), headerSize));
  source.copy(dest, 0, 0, headerSize);
  const sum = (start: number, end: number) => {
    let checksum = 0;
    for (let i = start; i < end; i += 4) checksum = (checksum + dest.readUInt32BE(i)) >>> 0;
    return checksum;
  };
  cursor = headerSize;
  let adjustment = 0;
  for (const t of tables) {
    t.bytes.copy(dest, cursor);
    if (t === head) {
      adjustment = cursor + 8;
      dest.writeUInt32BE(0, adjustment);
    }
    dest.writeUInt32BE(sum(cursor, cursor + t.bytes.length), t.entry + 4);
    dest.writeUInt32BE(cursor, t.entry + 8);
    dest.writeUInt32BE(t.bytes.length, t.entry + 12);
    cursor += align(t.bytes.length);
  }
  dest.writeUInt32BE((0xb1b0afba - sum(0, dest.length)) >>> 0, adjustment);
  return dest;
}
