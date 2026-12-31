/**
 * QR codes for short texts such as the address of an authenticator secret, which must not go
 * through a service of somebody else. Bytes, error correction level M, up to 666 of them.
 * After ISO/IEC 18004; names in comments are those of the standard.
 */

// By version, from 1 on: error correction codewords in each block, and the number of blocks.
const EC_PER_BLOCK = [
  10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26,
];
const BLOCKS = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16];

/** The dark modules of a QR code, row by row, without the quiet zone of 4 around it. */
export function qr(text: string): boolean[][] {
  const data = new TextEncoder().encode(text);
  const version = EC_PER_BLOCK.findIndex((_, i) => data.length <= room(i + 1)) + 1;
  if (!version) throw new Error("This text is too long for a QR code");
  const size = version * 4 + 17;
  const dark = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const fixed = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const set = (x: number, y: number, value: boolean) => {
    dark[y]![x] = value;
    fixed[y]![x] = true;
  };
  drawPatterns(version, size, set);
  drawFormat(size, 0, set); // reserves the place until the mask is known
  drawCodewords(size, dark, fixed, codewords(data, version));

  let best = { mask: 0, penalty: Number.POSITIVE_INFINITY };
  for (let mask = 0; mask < 8; mask++) {
    applyMask(dark, fixed, mask);
    drawFormat(size, mask, set);
    const penalty = penaltyOf(dark);
    if (penalty < best.penalty) best = { mask, penalty };
    applyMask(dark, fixed, mask); // twice is not at all
  }
  applyMask(dark, fixed, best.mask);
  drawFormat(size, best.mask, set);
  return dark;
}

/** The code as the path of an SVG, one unit for each module. */
export const qrPath = (modules: boolean[][]): string =>
  modules
    .flatMap((row, y) => row.map((isDark, x) => (isDark ? `M${x} ${y}h1v1h-1z` : "")))
    .join("");

const alignmentsIn = (version: number) => (version === 1 ? 0 : Math.floor(version / 7) + 2);

/** How many codewords fit, for data and error correction together. */
function capacity(version: number): number {
  let modules = (16 * version + 128) * version + 64;
  const n = alignmentsIn(version);
  if (n) modules -= (25 * n - 10) * n - 55;
  if (version >= 7) modules -= 36;
  return modules >> 3;
}

const dataCodewords = (version: number) =>
  capacity(version) - EC_PER_BLOCK[version - 1]! * BLOCKS[version - 1]!;

/** How many bytes of text fit, next to the mode and their number. */
const room = (version: number) => dataCodewords(version) - (version < 10 ? 2 : 3);

type Set = (x: number, y: number, dark: boolean) => void;

function drawPatterns(version: number, size: number, set: Set): void {
  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [
    [3, 3],
    [size - 4, 3],
    [3, size - 4],
  ] as const) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const ring = Math.max(Math.abs(dx), Math.abs(dy));
        const [x, y] = [cx + dx, cy + dy];
        if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, ring !== 2 && ring !== 4);
      }
    }
  }
  const at = alignmentCenters(version, size);
  for (const [i, cx] of at.entries()) {
    for (const [j, cy] of at.entries()) {
      const last = at.length - 1;
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }
  if (version >= 7) {
    let rest = version;
    for (let i = 0; i < 12; i++) rest = (rest << 1) ^ ((rest >>> 11) * 0x1f25);
    const bits = (version << 12) | rest;
    for (let i = 0; i < 18; i++) {
      const [a, b] = [size - 11 + (i % 3), Math.floor(i / 3)];
      set(a, b, bit(bits, i));
      set(b, a, bit(bits, i));
    }
  }
}

function alignmentCenters(version: number, size: number): number[] {
  const n = alignmentsIn(version);
  if (!n) return [];
  const step = Math.ceil((version * 4 + 4) / (n * 2 - 2)) * 2;
  return [6, ...Array.from({ length: n - 1 }, (_, i) => size - 7 - (n - 2 - i) * step)];
}

/** The format: level M, whose bits are 00, and the mask. */
function drawFormat(size: number, mask: number, set: Set): void {
  let rest = mask;
  for (let i = 0; i < 10; i++) rest = (rest << 1) ^ ((rest >>> 9) * 0x537);
  const bits = ((mask << 10) | rest) ^ 0x5412;
  for (let i = 0; i <= 5; i++) set(8, i, bit(bits, i));
  set(8, 7, bit(bits, 6));
  set(8, 8, bit(bits, 7));
  set(7, 8, bit(bits, 8));
  for (let i = 9; i < 15; i++) set(14 - i, 8, bit(bits, i));
  for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(bits, i));
  for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(bits, i));
  set(8, size - 8, true);
}

const bit = (value: number, i: number) => ((value >>> i) & 1) === 1;

/** The text with its header and padding, and the error correction, in the order they are drawn. */
function codewords(data: Uint8Array, version: number): number[] {
  const bits: number[] = [];
  const push = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  push(4, 4); // bytes
  push(data.length, version < 10 ? 8 : 16);
  for (const byte of data) push(byte, 8);
  const total = dataCodewords(version);
  push(0, Math.min(4, total * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const bytes = Array.from({ length: bits.length / 8 }, (_, i) =>
    bits.slice(i * 8, i * 8 + 8).reduce((byte, b) => (byte << 1) | b, 0),
  );
  for (let pad = 0xec; bytes.length < total; pad ^= 0xec ^ 0x11) bytes.push(pad);

  const [blockCount, ecLength] = [BLOCKS[version - 1]!, EC_PER_BLOCK[version - 1]!];
  const short = Math.floor(total / blockCount);
  const shortBlocks = blockCount - (total % blockCount);
  const divisor = generator(ecLength);
  const blocks: { data: number[]; ec: number[] }[] = [];
  for (let i = 0, from = 0; i < blockCount; i++) {
    const length = short + (i < shortBlocks ? 0 : 1);
    const block = bytes.slice(from, from + length);
    from += length;
    blocks.push({ data: block, ec: remainder(block, divisor) });
  }
  const drawn: number[] = [];
  for (let i = 0; i <= short; i++) {
    for (const { data } of blocks) if (i < data.length) drawn.push(data[i]!);
  }
  for (let i = 0; i < ecLength; i++) for (const { ec } of blocks) drawn.push(ec[i]!);
  return drawn;
}

/** Fills everything that is not fixed, in pairs of columns, going up and down from the right. */
function drawCodewords(size: number, dark: boolean[][], fixed: boolean[][], words: number[]): void {
  let i = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // the timing pattern
    const isUp = ((right + 1) & 2) === 0;
    for (let step = 0; step < size; step++) {
      const y = isUp ? size - 1 - step : step;
      for (const x of [right, right - 1]) {
        if (fixed[y]![x] || i >= words.length * 8) continue;
        dark[y]![x] = bit(words[i >>> 3]!, 7 - (i & 7));
        i++;
      }
    }
  }
}

const MASKS: ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

function applyMask(dark: boolean[][], fixed: boolean[][], mask: number): void {
  const flips = MASKS[mask]!;
  for (const [y, row] of dark.entries()) {
    for (let x = 0; x < row.length; x++) if (!fixed[y]![x] && flips(x, y)) row[x] = !row[x];
  }
}

const FINDER_LIKE = [
  [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0],
  [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1],
].map((p) => p.map(Boolean));

/** How hard a code is to read: long runs, blocks, what looks like a corner, too dark or light. */
function penaltyOf(dark: boolean[][]): number {
  const size = dark.length;
  let penalty = 0;
  const columns = dark.map((_, x) => dark.map((row) => row[x]!));
  for (const line of [...dark, ...columns]) {
    let run = 0;
    for (let i = 0; i < size; i++) {
      run = i > 0 && line[i] === line[i - 1] ? run + 1 : 1;
      if (run === 5) penalty += 3;
      else if (run > 5) penalty += 1;
      for (const pattern of FINDER_LIKE) {
        if (pattern.every((p, k) => line[i + k] === p)) penalty += 40;
      }
    }
  }
  let count = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const here = dark[y]![x];
      if (here) count++;
      if (
        x + 1 < size &&
        y + 1 < size &&
        here === dark[y]![x + 1] &&
        here === dark[y + 1]![x] &&
        here === dark[y + 1]![x + 1]
      ) {
        penalty += 3;
      }
    }
  }
  return penalty + 10 * Math.floor(Math.abs((count / size ** 2) * 100 - 50) / 5);
}

// --- Reed-Solomon codes over GF(256), with the polynomial 0x11d ------------------------------

function multiply(a: number, b: number): number {
  let product = 0;
  for (let i = 7; i >= 0; i--) {
    product = (product << 1) ^ ((product >>> 7) * 0x11d);
    product ^= ((b >>> i) & 1) * a;
  }
  return product;
}

/** The generator polynomial of a degree, without its leading 1. */
function generator(degree: number): number[] {
  const found = new Array<number>(degree).fill(0);
  found[degree - 1] = 1;
  for (let i = 0, root = 1; i < degree; i++, root = multiply(root, 2)) {
    for (let j = 0; j < degree; j++) {
      found[j] = multiply(found[j]!, root) ^ (found[j + 1] ?? 0);
    }
  }
  return found;
}

function remainder(data: number[], divisor: number[]): number[] {
  const rest = divisor.map(() => 0);
  for (const byte of data) {
    const factor = byte ^ rest.shift()!;
    rest.push(0);
    for (const [i, d] of divisor.entries()) rest[i]! ^= multiply(d, factor);
  }
  return rest;
}
