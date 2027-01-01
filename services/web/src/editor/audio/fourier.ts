/** The Fourier transform, for lengths that are powers of two up to 65,536. */
interface Tables {
  cos: Float32Array;
  sin: Float32Array;
  reversed: Uint16Array;
}
const known = new Map<number, Tables>();
export function tablesOf(length: number): Tables {
  let found = known.get(length);
  if (!found) {
    const half = length / 2;
    const angle = (2 * Math.PI) / length;
    found = {
      cos: Float32Array.from({ length: half }, (_, i) => Math.cos(angle * i)),
      sin: Float32Array.from({ length: half }, (_, i) => Math.sin(angle * i)),
      reversed: Uint16Array.from({ length }, (_, i) => {
        let r = 0;
        for (let bit = 1; bit < length; bit <<= 1) r = (r << 1) | (i & bit ? 1 : 0);
        return r;
      }),
    };
    known.set(length, found);
  }
  return found;
}

/** The transform in place, of values that were put where `reversed` says. */
export function transform(re: Float32Array, im: Float32Array, { cos, sin }: Tables): void {
  const length = re.length;
  for (let half = 1; half < length; half <<= 1) {
    const step = length / (2 * half);
    for (let start = 0; start < length; start += 2 * half) {
      for (let k = 0; k < half; k++) {
        const a = start + k;
        const b = a + half;
        const c = cos[k * step]!;
        const s = sin[k * step]!;
        const r = re[b]! * c + im[b]! * s;
        const i = im[b]! * c - re[b]! * s;
        re[b] = re[a]! - r;
        im[b] = im[a]! - i;
        re[a]! += r;
        im[a]! += i;
      }
    }
  }
}
