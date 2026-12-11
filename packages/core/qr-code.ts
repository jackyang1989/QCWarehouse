// Pure TypeScript ISO/IEC 18004 QR Code Matrix & SVG generator (EC Level M, Versions 1–8, Byte mode).
// Used for own-domain report verification QR codes in HTML, PDF, and customer verification UI.

interface QrVersionSpec {
  version: number;
  size: number;
  totalDataCodewords: number;
  ecPerBlock: number;
  numBlocksGroup1: number;
  dataPerBlockGroup1: number;
  numBlocksGroup2: number;
  dataPerBlockGroup2: number;
  alignmentCenters: number[];
}

// ISO/IEC 18004 Table 9 for EC Level M (Versions 1..8, covers up to 152 data bytes)
const QR_M_SPECS: QrVersionSpec[] = [
  { version: 1, size: 21, totalDataCodewords: 16, ecPerBlock: 10, numBlocksGroup1: 1, dataPerBlockGroup1: 16, numBlocksGroup2: 0, dataPerBlockGroup2: 0, alignmentCenters: [] },
  { version: 2, size: 25, totalDataCodewords: 28, ecPerBlock: 16, numBlocksGroup1: 1, dataPerBlockGroup1: 28, numBlocksGroup2: 0, dataPerBlockGroup2: 0, alignmentCenters: [6, 18] },
  { version: 3, size: 29, totalDataCodewords: 44, ecPerBlock: 26, numBlocksGroup1: 1, dataPerBlockGroup1: 44, numBlocksGroup2: 0, dataPerBlockGroup2: 0, alignmentCenters: [6, 22] },
  { version: 4, size: 33, totalDataCodewords: 64, ecPerBlock: 18, numBlocksGroup1: 2, dataPerBlockGroup1: 32, numBlocksGroup2: 0, dataPerBlockGroup2: 0, alignmentCenters: [6, 26] },
  { version: 5, size: 37, totalDataCodewords: 86, ecPerBlock: 24, numBlocksGroup1: 2, dataPerBlockGroup1: 43, numBlocksGroup2: 0, dataPerBlockGroup2: 0, alignmentCenters: [6, 30] },
  { version: 6, size: 41, totalDataCodewords: 108, ecPerBlock: 16, numBlocksGroup1: 4, dataPerBlockGroup1: 27, numBlocksGroup2: 0, dataPerBlockGroup2: 0, alignmentCenters: [6, 34] },
  { version: 7, size: 45, totalDataCodewords: 124, ecPerBlock: 18, numBlocksGroup1: 4, dataPerBlockGroup1: 31, numBlocksGroup2: 0, dataPerBlockGroup2: 0, alignmentCenters: [6, 22, 38] },
  { version: 8, size: 49, totalDataCodewords: 154, ecPerBlock: 22, numBlocksGroup1: 2, dataPerBlockGroup1: 38, numBlocksGroup2: 2, dataPerBlockGroup2: 39, alignmentCenters: [6, 24, 42] },
];

// Version information >= 7 (18-bit Golay)
const VERSION_INFO_BITS: Record<number, number> = {
  7: 0x07c94,
  8: 0x085bc,
};

// GF(256) with primitive polynomial 0x11d
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly: number[] = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array<number>(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return Uint8Array.from(poly);
}

function rsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const res = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ res[0];
    res.copyWithin(0, 1);
    res[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        res[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return res;
}

// Precomputed 15-bit format bits for EC Level M (00) + masks 0..7
function computeFormatBits(mask: number): number {
  const data = (0 << 3) | mask; // EC Level M = 00 in ISO 18004 format info table!
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if (rem & (1 << i)) {
      rem ^= 0x537 << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function encodeByteData(bytes: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >>> i) & 1);
    }
  };
  // Mode indicator 0100 (Byte)
  pushBits(0b0100, 4);
  // Byte mode count indicator is 8 bits for versions 1..9
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);

  const capBits = spec.totalDataCodewords * 8;
  const terminator = Math.min(4, capBits - bits.length);
  for (let i = 0; i < terminator; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const data = new Uint8Array(spec.totalDataCodewords);
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    data[i / 8] = v;
  }
  let idx = bits.length / 8;
  let padTurn = 0;
  while (idx < spec.totalDataCodewords) {
    data[idx++] = padTurn % 2 === 0 ? 0xec : 0x11;
    padTurn++;
  }

  // Split into RS blocks & interleave
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let g = 0; g < spec.numBlocksGroup1; g++) {
    const block = data.slice(offset, offset + spec.dataPerBlockGroup1);
    offset += spec.dataPerBlockGroup1;
    dataBlocks.push(block);
    ecBlocks.push(rsRemainder(block, spec.ecPerBlock));
  }
  for (let g = 0; g < spec.numBlocksGroup2; g++) {
    const block = data.slice(offset, offset + spec.dataPerBlockGroup2);
    offset += spec.dataPerBlockGroup2;
    dataBlocks.push(block);
    ecBlocks.push(rsRemainder(block, spec.ecPerBlock));
  }

  const out: number[] = [];
  const maxDataLen = Math.max(spec.dataPerBlockGroup1, spec.dataPerBlockGroup2);
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) out.push(blk[i]);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const blk of ecBlocks) out.push(blk[i]);
  }
  return Uint8Array.from(out);
}

function buildFunctionGrid(spec: QrVersionSpec): { modules: boolean[][]; isFunction: boolean[][] } {
  const n = spec.size;
  const modules = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));
  const isFunction = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));

  const setFn = (r: number, c: number, val: boolean) => {
    if (r >= 0 && r < n && c >= 0 && c < n) {
      modules[r][c] = val;
      isFunction[r][c] = true;
    }
  };

  const drawFinder = (top: number, left: number) => {
    for (let dy = -1; dy <= 7; dy++) {
      for (let dx = -1; dx <= 7; dx++) {
        const r = top + dy;
        const c = left + dx;
        if (r < 0 || r >= n || c < 0 || c >= n) continue;
        const dark =
          dx >= 0 &&
          dx <= 6 &&
          dy >= 0 &&
          dy <= 6 &&
          (dx === 0 || dx === 6 || dy === 0 || dy === 6 || (dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4));
        setFn(r, c, dark);
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, n - 7);
  drawFinder(n - 7, 0);

  // Alignment patterns
  const centers = spec.alignmentCenters;
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === centers.length - 1) || (i === centers.length - 1 && j === 0)) {
        continue;
      }
      const cy = centers[i];
      const cx = centers[j];
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const dark = Math.max(Math.abs(dx), Math.abs(dy)) !== 1;
          setFn(cy + dy, cx + dx, dark);
        }
      }
    }
  }

  // Timing patterns
  for (let i = 8; i < n - 8; i++) {
    const val = i % 2 === 0;
    if (!isFunction[6][i]) setFn(6, i, val);
    if (!isFunction[i][6]) setFn(i, 6, val);
  }

  // Dark module & reserve format info strips
  setFn(n - 8, 8, true);
  for (let i = 0; i <= 8; i++) {
    if (!isFunction[8][i]) setFn(8, i, false);
    if (!isFunction[i][8]) setFn(i, 8, false);
  }
  for (let i = n - 8; i < n; i++) {
    if (!isFunction[8][i]) setFn(8, i, false);
    if (!isFunction[i][8]) setFn(i, 8, false);
  }

  // Reserve and write version info if >= 7
  if (spec.version >= 7) {
    const vBits = VERSION_INFO_BITS[spec.version] ?? 0;
    for (let i = 0; i < 18; i++) {
      const bit = ((vBits >>> i) & 1) !== 0;
      const a = Math.floor(i / 3);
      const b = n - 11 + (i % 3);
      setFn(a, b, bit);
      setFn(b, a, bit);
    }
  }

  return { modules, isFunction };
}

function drawCodewords(modules: boolean[][], isFunction: boolean[][], codewords: Uint8Array) {
  const n = modules.length;
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < n; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? n - 1 - vert : vert;
        if (!isFunction[y][x] && bitIdx < totalBits) {
          const byteVal = codewords[bitIdx >>> 3];
          const bit = ((byteVal >>> (7 - (bitIdx & 7))) & 1) !== 0;
          modules[y][x] = bit;
          bitIdx++;
        }
      }
    }
  }
}

function applyMask(modules: boolean[][], isFunction: boolean[][], mask: number): boolean[][] {
  const n = modules.length;
  const out = modules.map((row) => [...row]);
  const formatBits = computeFormatBits(mask);

  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (isFunction[y][x]) continue;
      let invert = false;
      switch (mask) {
        case 0: invert = (y + x) % 2 === 0; break;
        case 1: invert = y % 2 === 0; break;
        case 2: invert = x % 3 === 0; break;
        case 3: invert = (y + x) % 3 === 0; break;
        case 4: invert = (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0; break;
        case 5: invert = ((y * x) % 2) + ((y * x) % 3) === 0; break;
        case 6: invert = (((y * x) % 2) + ((y * x) % 3)) % 2 === 0; break;
        case 7: invert = (((y + x) % 2) + ((y * x) % 3)) % 2 === 0; break;
      }
      if (invert) out[y][x] = !out[y][x];
    }
  }

  // Write format bits: MSB (bit 14) at (8,0) & (n-1,8), down to LSB (bit 0) at (0,8) & (8,n-1)
  for (let i = 0; i <= 5; i++) out[8][i] = ((formatBits >>> (14 - i)) & 1) !== 0;
  out[8][7] = ((formatBits >>> 8) & 1) !== 0;
  out[8][8] = ((formatBits >>> 7) & 1) !== 0;
  out[7][8] = ((formatBits >>> 6) & 1) !== 0;
  for (let i = 9; i < 15; i++) out[14 - i][8] = ((formatBits >>> (14 - i)) & 1) !== 0;

  for (let i = 0; i < 7; i++) out[n - 1 - i][8] = ((formatBits >>> (14 - i)) & 1) !== 0;
  for (let i = 7; i < 15; i++) out[8][n - 15 + i] = ((formatBits >>> (14 - i)) & 1) !== 0;

  return out;
}

function penaltyScore(grid: boolean[][]): number {
  const n = grid.length;
  let penalty = 0;
  // Rule 1: runs of >= 5 same color
  for (let y = 0; y < n; y++) {
    let runColor = grid[y][0];
    let runLen = 1;
    for (let x = 1; x < n; x++) {
      if (grid[y][x] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = grid[y][x];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let x = 0; x < n; x++) {
    let runColor = grid[0][x];
    let runLen = 1;
    for (let y = 1; y < n; y++) {
      if (grid[y][x] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = grid[y][x];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  // Rule 2: 2x2 blocks
  for (let y = 0; y < n - 1; y++) {
    for (let x = 0; x < n - 1; x++) {
      const c = grid[y][x];
      if (c === grid[y][x + 1] && c === grid[y + 1][x] && c === grid[y + 1][x + 1]) {
        penalty += 3;
      }
    }
  }
  return penalty;
}

export function encodeQrMatrix(text: string): boolean[][] | null {
  const bytes = new TextEncoder().encode(text);
  // Version <= 8 Byte mode capacity check (4-bit mode + 8-bit count = 12 bits header)
  const spec = QR_M_SPECS.find((s) => s.totalDataCodewords * 8 >= 12 + bytes.length * 8 + 4);
  if (!spec) return null;

  const codewords = encodeByteData(bytes, spec);
  const { modules, isFunction } = buildFunctionGrid(spec);
  drawCodewords(modules, isFunction, codewords);

  let bestGrid = applyMask(modules, isFunction, 0);
  let bestPenalty = penaltyScore(bestGrid);
  for (let mask = 1; mask < 8; mask++) {
    const candidate = applyMask(modules, isFunction, mask);
    const score = penaltyScore(candidate);
    if (score < bestPenalty) {
      bestPenalty = score;
      bestGrid = candidate;
    }
  }
  return bestGrid;
}

export function renderQrSvg(text: string, opts?: { pxSize?: number; label?: string }): string | null {
  const matrix = encodeQrMatrix(text);
  if (!matrix) return null;
  const n = matrix.length;
  const quiet = 2;
  const total = n + quiet * 2;
  const pxSize = opts?.pxSize ?? 92;
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${pxSize}" height="${pxSize}" role="img" aria-label="${(opts?.label ?? "Report Verification QR").replace(/"/g, "&quot;")}">`,
    `<rect width="${total}" height="${total}" fill="#ffffff"/>`,
  ];
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (matrix[y][x]) {
        parts.push(`<rect x="${x + quiet}" y="${y + quiet}" width="1" height="1" fill="#0f172a"/>`);
      }
    }
  }
  parts.push(`</svg>`);
  return parts.join("");
}
