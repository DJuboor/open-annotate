/**
 * Finds the pictures in an H.264 MP4 file: where each is, when it is shown, and what a decoder has
 * to know. Only the index of the file is read, so a long video does not have to be downloaded first.
 */

export interface Sample {
  offset: number;
  size: number;
  isKey: boolean;
  /** When it is shown, in microseconds from the start of the video. */
  time: number;
}

export interface Movie {
  config: VideoDecoderConfig;
  /** In the order in which they have to be decoded. */
  samples: Sample[];
}

/** Reads some bytes of the file. Fewer when it ends before. */
export type Read = (from: number, to: number) => Promise<Uint8Array<ArrayBuffer>>;

interface Box {
  type: string;
  /** Where its content starts and ends in the bytes it was found in. */
  from: number;
  to: number;
}

const at = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset, data.byteLength);

function boxesIn(data: Uint8Array, from: number, to: number): Box[] {
  const view = at(data);
  const found: Box[] = [];
  while (from + 8 <= to) {
    let size = view.getUint32(from);
    let head = 8;
    if (size === 1) [size, head] = [Number(view.getBigUint64(from + 8)), 16];
    if (size === 0) size = to - from;
    if (size < head) break;
    const type = String.fromCharCode(...data.subarray(from + 4, from + 8));
    found.push({ type, from: from + head, to: Math.min(to, from + size) });
    from += size;
  }
  return found;
}

/** The index of the file, wherever it is: at the start, or after all of the pictures. */
async function indexOf(read: Read): Promise<Uint8Array | null> {
  for (let from = 0; ; ) {
    const head = await read(from, from + 16);
    if (head.length < 8) return null;
    const view = at(head);
    const type = String.fromCharCode(...head.subarray(4, 8));
    const size = view.getUint32(0) === 1 ? Number(view.getBigUint64(8)) : view.getUint32(0);
    if (type === "moov") return read(from, from + size);
    if (size < 8) return null;
    from += size;
  }
}

/** Null for files that are something else, or turned: those are played by a video element. */
export async function readMovie(read: Read): Promise<Movie | null> {
  const data = await indexOf(read);
  if (!data) return null;
  const view = at(data);
  const inside = (box: Box | undefined, skip = 0) =>
    box ? boxesIn(data, box.from + skip, box.to) : [];
  const moov = boxesIn(data, 0, data.length)[0];
  const child = (box: Box | undefined, ...path: string[]): Box | undefined =>
    path.reduce((b: Box | undefined, type) => inside(b).find((c) => c.type === type), box);
  const track = inside(moov).find((box) => {
    const handler = child(box, "mdia", "hdlr");
    return box.type === "trak" && handler && view.getUint32(handler.from + 8) === 0x76696465; // vide
  });
  const table = child(track, "mdia", "minf", "stbl");
  const head = child(track, "tkhd");
  const clock = child(track, "mdia", "mdhd");
  const movie = child(moov, "mvhd");
  if (!table || !head || !clock || !movie) return null;

  const turned = head.from + (data[head.from] ? 52 : 40);
  if (view.getInt32(turned) !== 0x10000 || view.getInt32(turned + 16) !== 0x10000) return null;
  const perSecond = (box: Box) => view.getUint32(box.from + (data[box.from] ? 20 : 12));
  const scale = perSecond(clock);

  const entry = inside(child(table, "stsd"), 8)[0];
  const avc = inside(entry, 78).find((box) => box.type === "avcC");
  if (!entry || entry.type !== "avc1" || !avc) return null;
  const hex = [1, 2, 3].map((i) => data[avc.from + i]!.toString(16).padStart(2, "0")).join("");

  /** The rows of a table: how many, and where each starts. */
  const rows = (type: string, width: number, skip = 4) => {
    const box = child(table, type);
    const count = box ? view.getUint32(box.from + skip) : 0;
    return { box, count, row: (i: number) => box!.from + skip + 4 + i * width };
  };
  const sizes = rows("stsz", 4, 8);
  if (!sizes.count) return null; // in pieces, as live recordings are
  const same = view.getUint32(sizes.box!.from + 4);

  // What is shown at the start of the video is not always the first picture in the file.
  const edits = child(track, "edts", "elst");
  let start = 0;
  if (edits) {
    const long = data[edits.from] === 1;
    for (let i = 0; i < view.getUint32(edits.from + 4); i++) {
      const row = edits.from + 8 + i * (long ? 20 : 12);
      const length = long ? Number(view.getBigUint64(row)) : view.getUint32(row);
      const media = long ? Number(view.getBigInt64(row + 8)) : view.getInt32(row + 4);
      if (media >= 0) {
        start += media;
        break;
      }
      start -= (length * scale) / perSecond(movie); // nothing is shown yet
    }
  }

  const keys = rows("stss", 4);
  const isKey = new Set(Array.from({ length: keys.count }, (_, i) => view.getUint32(keys.row(i))));
  const samples: Sample[] = [];
  const [steps, shifts] = [rows("stts", 8), rows("ctts", 8)];
  let [time, step, left, shift, more] = [0, -1, 0, -1, 0];
  const shorts = rows("stco", 4);
  const places = shorts.count ? shorts : rows("co64", 8);
  const groups = rows("stsc", 12);
  for (let chunk = 0, group = 0; chunk < places.count; chunk++) {
    if (group + 1 < groups.count && view.getUint32(groups.row(group + 1)) === chunk + 1) group += 1;
    const row = places.row(chunk);
    let offset = shorts.count ? view.getUint32(row) : Number(view.getBigUint64(row));
    for (
      let i = view.getUint32(groups.row(group) + 4);
      i > 0 && samples.length < sizes.count;
      i--
    ) {
      while (!left && step + 1 < steps.count) left = view.getUint32(steps.row(++step));
      while (!more && shift + 1 < shifts.count) more = view.getUint32(shifts.row(++shift));
      const later = more ? view.getInt32(shifts.row(shift) + 4) : 0;
      const number = samples.length;
      const size = same || view.getUint32(sizes.row(number));
      const shown = ((time + later - start) / scale) * 1e6;
      samples.push({
        offset,
        size,
        isKey: !keys.box || isKey.has(number + 1),
        time: Math.round(shown),
      });
      offset += size;
      time += view.getUint32(steps.row(step) + 4);
      left -= 1;
      more = Math.max(0, more - 1);
    }
  }
  if (!samples.length) return null;
  return {
    config: {
      codec: `avc1.${hex}`,
      codedWidth: view.getUint16(entry.from + 24),
      codedHeight: view.getUint16(entry.from + 26),
      description: data.slice(avc.from, avc.to),
    },
    samples,
  };
}
