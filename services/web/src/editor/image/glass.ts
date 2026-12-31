/**
 * Where a slide of a microscope has only glass. People look for what lies on it, so nobody has to
 * go over the rest: that is as bright and even as most of the slide, apart from specks of dust.
 */
const BRIGHT = 200; // of 255, at least, in every color
const EVEN = 12; // how far a color may be from that of the glass
const SPECK = 150; // pixels of the small picture. Dust is not larger, and gray

/** The color that most of the bright pixels have. Null when hardly any are bright. */
function colorOfGlass(data: Uint8ClampedArray): number[] | null {
  const counts = new Uint32Array(64 ** 3);
  let bright = 0;
  let most = 0;
  for (let i = 0; i < data.length; i += 4) {
    const [r, g, b] = [data[i]!, data[i + 1]!, data[i + 2]!];
    if (Math.min(r, g, b) < BRIGHT) continue;
    bright += 1;
    const color = ((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2);
    if (++counts[color]! > counts[most]!) most = color;
  }
  if (bright * 50 < data.length / 4) return null;
  return [most >> 12, (most >> 6) & 63, most & 63].map((part) => part * 4 + 2);
}

/** For each pixel of a small picture of a slide, whether something lies there. */
export function onGlass({ data, width, height }: Pick<ImageData, "data" | "width" | "height">) {
  const there = new Uint8Array(width * height);
  const glass = colorOfGlass(data);
  if (!glass) return there.fill(1);
  const away = (i: number) => glass.map((part, c) => data[i * 4 + c]! - part);
  for (let i = 0; i < there.length; i++) if (away(i).some((n) => Math.abs(n) > EVEN)) there[i] = 1;
  // What is small and gray is dust. Stains have a color.
  const known = new Uint8Array(there.length);
  for (let start = 0; start < there.length; start++) {
    if (!there[start] || known[start]) continue;
    const spot = [start];
    known[start] = 1;
    let isGray = true;
    for (let n = 0; n < spot.length; n++) {
      const i = spot[n]!;
      const colors = away(i);
      isGray &&= Math.max(...colors) - Math.min(...colors) <= EVEN;
      const [x, y] = [i % width, Math.floor(i / width)];
      for (let row = Math.max(0, y - 1); row <= Math.min(height - 1, y + 1); row++)
        for (let column = Math.max(0, x - 1); column <= Math.min(width - 1, x + 1); column++) {
          const next = row * width + column;
          if (!there[next] || known[next]) continue;
          known[next] = 1;
          spot.push(next);
        }
    }
    if (isGray && spot.length <= SPECK) for (const i of spot) there[i] = 0;
  }
  return there;
}
