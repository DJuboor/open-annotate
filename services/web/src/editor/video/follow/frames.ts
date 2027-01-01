/**
 * Every frame of a video, one after the other, forwards or backwards, as fast as they can be
 * decoded. Works in a worker, and the video on the page goes on undisturbed.
 *
 * H.264 in MP4, which is what nearly all videos are here, is decoded directly. For anything else
 * `openFrames` returns null, and the page gets the frames out of a video element, slower.
 */
import { type Movie, type Read, readMovie, type Sample } from "./mp4";
import type { Picture } from "./tracker";

interface Decoded {
  frame: number;
  /** Whoever gets it closes it. Decoders stop when too many are open. */
  picture: VideoFrame;
}

export interface Frame {
  frame: number;
  /** Its pixels stay the same until two more frames were taken. */
  picture: Picture;
}

/** Every so many frames from one to another, backwards when the second is smaller. */
export type Frames = (from: number, to: number, every: number) => AsyncGenerator<Frame>;

let canvas: OffscreenCanvasRenderingContext2D | null = null;

/** All pixels of a picture that can only be drawn. */
export function drawn(source: CanvasImageSource, width: number, height: number): Picture {
  if (canvas?.canvas.width !== width || canvas.canvas.height !== height)
    canvas = new OffscreenCanvas(width, height).getContext("2d", { willReadFrequently: true })!;
  canvas.drawImage(source, 0, 0, width, height);
  return { data: canvas.getImageData(0, 0, width, height).data, width, height };
}

/** All pixels of a frame at their full size, written into what was used before. */
async function pixelsOf(picture: VideoFrame, room: Uint8ClampedArray<ArrayBuffer>[]) {
  const { width, height } = picture.visibleRect!;
  const size = width * height * 4;
  const old = room.length > 2 ? room.shift() : undefined;
  const data = old?.length === size ? old : new Uint8ClampedArray(size);
  try {
    await picture.copyTo(data, { format: "RGBA", colorSpace: "srgb" });
    room.push(data);
    return { data, width, height };
  } catch {
    // Not every browser can change the format on the way.
    return drawn(picture, width, height);
  }
}

/** The number of a frame by its time, as the player counts them. */
const numberOf = (microseconds: number, fps: number): number =>
  Math.floor((microseconds / 1e6) * fps + 0.4);

const PIECE = 4 << 20; // bytes that are fetched at once
const AHEAD = 8; // frames that wait to be looked at
const BACK = 12; // frames that are kept at once to go backwards

/** The server, or the storage, does not give the file any more. */
export class NotRead extends Error {}

/** Reads a file piece by piece, and keeps the last pieces because the next frame is mostly there. */
function reader(url: string, signal: AbortSignal): Read {
  const pieces = new Map<number, Promise<Uint8Array<ArrayBuffer>>>();
  let size = Number.POSITIVE_INFINITY;
  const piece = (number: number) => {
    const known = pieces.get(number);
    if (known) return known;
    const from = number * PIECE;
    const asked = (async () => {
      const headers = { Range: `bytes=${from}-${from + PIECE - 1}` };
      const answer = await fetch(url, { headers, signal });
      if (answer.status === 416) return new Uint8Array();
      if (!answer.ok) throw new NotRead(`The video could not be read (${answer.status})`);
      const data = new Uint8Array(await answer.arrayBuffer());
      if (answer.status === 206) {
        size = Number(answer.headers.get("Content-Range")?.split("/")[1]) || size;
        return data;
      }
      // A server that always sends the whole file.
      size = data.length;
      for (let i = 0; i * PIECE < size; i++)
        pieces.set(i, Promise.resolve(data.subarray(i * PIECE, (i + 1) * PIECE)));
      return data.subarray(from, from + PIECE);
    })();
    pieces.set(number, asked);
    if (pieces.size > 4 && size > 16 * PIECE) pieces.delete(pieces.keys().next().value!);
    return asked;
  };
  return async (from, to) => {
    const parts: Uint8Array[] = [];
    for (let i = Math.floor(from / PIECE); i * PIECE < Math.min(to, size); i++) {
      const data = await piece(i);
      parts.push(data.subarray(Math.max(0, from - i * PIECE), Math.max(0, to - i * PIECE)));
      if (data.length < PIECE) break;
    }
    const whole = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const part of parts) {
      whole.set(part, at);
      at += part.length;
    }
    return whole;
  };
}

/**
 * Prepares a video for reading its frames, or null when only a video element can play it.
 *
 * @throws {NotRead} When the address does not work any more.
 */
export async function openFrames(
  url: string,
  fps: number,
  signal: AbortSignal,
): Promise<Frames | null> {
  if (typeof VideoDecoder === "undefined") return null;
  const read = reader(url, signal);
  const movie = await readMovie(read).catch((error: unknown) => {
    if (signal.aborted || error instanceof NotRead) throw error;
    return null;
  });
  if (!movie || !(await VideoDecoder.isConfigSupported(movie.config)).supported) return null;
  return async function* (from, to, every) {
    const room: Uint8ClampedArray<ArrayBuffer>[] = [];
    for await (const { frame, picture } of framesOf(movie, read, fps, from, to, signal)) {
      const isWanted = (frame - from) % every === 0 || frame === to;
      const pixels = isWanted && (await pixelsOf(picture, room));
      picture.close();
      if (pixels) yield { frame, picture: pixels };
    }
  };
}

/** The frames from one to another, both included. Backwards when the second is smaller. */
async function* framesOf(
  movie: Movie,
  read: Read,
  fps: number,
  from: number,
  to: number,
  signal: AbortSignal,
): AsyncGenerator<Decoded> {
  if (from <= to) {
    yield* forwards(movie, read, fps, from, to, signal);
    return;
  }
  for (let last = from; last >= to; last -= BACK) {
    const kept: Decoded[] = [];
    try {
      for await (const one of forwards(
        movie,
        read,
        fps,
        Math.max(to, last - BACK + 1),
        last,
        signal,
      ))
        kept.push(one);
      while (kept.length) yield kept.pop()!;
    } finally {
      for (const { picture } of kept) picture.close();
    }
  }
}

async function* forwards(
  { config, samples }: Movie,
  read: Read,
  fps: number,
  from: number,
  to: number,
  signal: AbortSignal,
): AsyncGenerator<Decoded> {
  const number = (sample: Sample) => numberOf(sample.time, fps);
  let first = samples.findIndex((s) => number(s) >= from);
  while (first > 0 && !(samples[first]!.isKey && number(samples[first]!) <= from)) first -= 1;
  const ready: Decoded[] = [];
  let failed: Error | null = null;
  let wake = () => {};
  const decoder = new VideoDecoder({
    output(picture) {
      const frame = numberOf(picture.timestamp, fps);
      if (picture.timestamp < 0 || frame < from || frame > to) return picture.close();
      ready.push({ frame, picture });
      wake();
    },
    error(error) {
      failed = error;
      wake();
    },
  });
  decoder.configure({ ...config, optimizeForLatency: false });
  decoder.addEventListener("dequeue", () => wake());
  let ended = false;
  let over = false;
  const flush = () => {
    over = true;
    decoder.flush().then(
      () => {
        ended = true;
        wake();
      },
      () => {},
    );
  };
  try {
    for (let i = Math.max(0, first); ; ) {
      signal.throwIfAborted();
      if (failed) throw failed;
      while (!over && ready.length + decoder.decodeQueueSize < AHEAD) {
        const sample = samples[i];
        // Pictures are stored a little out of order, but never across a keyframe.
        if (!sample || (sample.isKey && number(sample) > to)) {
          flush();
          break;
        }
        const data = await read(sample.offset, sample.offset + sample.size);
        const type = sample.isKey ? "key" : "delta";
        decoder.decode(new EncodedVideoChunk({ type, timestamp: sample.time, data }));
        i += 1;
      }
      const next = ready.shift();
      if (next) {
        yield next;
        if (next.frame >= to) return;
      } else if (ended) return;
      else
        await new Promise<void>((done) => {
          wake = done;
          if (ready.length || ended || failed || (!over && decoder.decodeQueueSize < AHEAD)) done();
        });
    }
  } finally {
    for (const { picture } of ready) picture.close();
    if (decoder.state !== "closed") decoder.close();
  }
}
