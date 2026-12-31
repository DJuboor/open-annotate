/**
 * Packed numbers as the API sends them, and sets of points as bits.
 *
 * Point n is in a set when `bits[n >> 3] & (1 << (n & 7))`, which is how the server reads it too, so
 * a set of a million points is 125 kB and goes into a filter as it is.
 */
export type Bits = Uint8Array<ArrayBuffer>;

/** Base64 to bytes. `new Uint16Array(fromBase64(text).buffer)` reads wider numbers. */
export function fromBase64(text: string): Bits {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function toBase64(numbers: ArrayBufferView): string {
  const bytes = new Uint8Array(numbers.buffer, numbers.byteOffset, numbers.byteLength);
  const parts: string[] = [];
  // More arguments than this at once do not fit on the stack of every browser.
  for (let i = 0; i < bytes.length; i += 8192)
    parts.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
  return btoa(parts.join(""));
}

/** A set for this many points, with these in it. */
export function bitsOf(count: number, points: Iterable<number> = []): Bits {
  const bits = new Uint8Array((count + 7) >> 3);
  for (const n of points) bits[n >> 3]! |= 1 << (n & 7);
  return bits;
}

export const has = (bits: Bits, n: number): boolean => (bits[n >> 3]! & (1 << (n & 7))) !== 0;

export const and = (a: Bits, b: Bits): Bits => a.map((byte, i) => byte & b[i]!);
export const or = (a: Bits, b: Bits): Bits => a.map((byte, i) => byte | b[i]!);
/** What is in a and not in b. */
export const andNot = (a: Bits, b: Bits): Bits => a.map((byte, i) => byte & ~b[i]!);

export function countBits(bits: Bits): number {
  let count = 0;
  for (let byte of bits) for (; byte; byte &= byte - 1) count += 1;
  return count;
}

/** The points of a set, in order. */
export function listBits(bits: Bits): Uint32Array<ArrayBuffer> {
  const points = new Uint32Array(countBits(bits));
  let at = 0;
  for (let i = 0; i < bits.length; i++) {
    for (let byte = bits[i]!; byte; byte &= byte - 1) {
      points[at++] = i * 8 + (31 - Math.clz32(byte & -byte));
    }
  }
  return points;
}
