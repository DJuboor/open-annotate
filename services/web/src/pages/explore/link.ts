/**
 * What somebody chose on a map, short enough for the address: the way from each point to the next,
 * with seven bits in a byte, because points that lie together have numbers that do too.
 */
import { type Bits, bitsOf, fromBase64, listBits, toBase64 } from "@/map/bits";

/** Longer addresses are cut off by some programs that people send them with. */
const LONGEST = 1500;

/** The chosen points of a map as text, or null when they are too many for an address. */
export function toLink(mapId: string, chosen: Bits): string | null {
  const bytes: number[] = [];
  let last = -1;
  for (const n of listBits(chosen)) {
    let way = n - last - 1;
    last = n;
    for (; way > 127; way >>= 7) bytes.push((way & 127) | 128);
    bytes.push(way);
    if (bytes.length > LONGEST) return null;
  }
  const text = toBase64(Uint8Array.from(bytes));
  const link = `${mapId}.${text.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")}`;
  return bytes.length && link.length <= LONGEST ? link : null;
}

/** The map and the points in such a text. No points when somebody edited it by hand. */
export function fromLink(link: string, count: number): { mapId: string; chosen: Bits | null } {
  const [mapId = "", text = ""] = link.split(".");
  const points: number[] = [];
  try {
    let [n, way, shift] = [-1, 0, 0];
    for (const byte of fromBase64(text.replaceAll("-", "+").replaceAll("_", "/"))) {
      way |= (byte & 127) << shift;
      shift += 7;
      if (byte > 127) continue;
      n += way + 1;
      points.push(n);
      [way, shift] = [0, 0];
    }
  } catch {
    // Not base64.
  }
  const isWhole = points.length > 0 && points.every((n) => n >= 0 && n < count);
  return { mapId, chosen: isWhole ? bitsOf(count, points) : null };
}
