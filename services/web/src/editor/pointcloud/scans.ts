/**
 * The scans behind an address: one, or the many of a drive (the file "OADR", described in the
 * server's media module). A drive is loaded one scan at a time, the next ones ahead of time.
 *
 * Boxes that follow an object are saved in the coordinates of the sensor at the time of each
 * scan. `open` moves them into the world, which is what the first scan saw, and `close` back.
 * The server does the same (poses.py).
 */
import { prepare, prepared } from "../ahead";
import type { Payloads, Track } from "../types";
import { type Cloud, parseCloud } from "./cloud";
import { carried, inverse, joined, type Pose, STILL, tidied } from "./cuboid";
import { type Glass, Optics } from "./optics";

export interface Camera {
  readonly width: number;
  readonly height: number;
  /** Three rows of four: from a position in the scan to across, down and depth. */
  readonly matrix: Pose;
  /** What the lens does that no matrix can say. */
  readonly optics: Optics | null;
}

interface Part {
  at: number;
  bytes: number;
  /** When it was scanned. */
  ms?: number;
  pose?: Pose;
}

interface Row extends Part {
  pictures: Record<string, [number, number]>;
  /** When each picture was taken, and where the scanner was then. */
  shots?: Record<string, { ms?: number; pose?: Pose }>;
  /** Scans after this one that nobody labels. */
  between?: Part[];
}

interface Header {
  fps: number;
  scans: Row[];
  cameras: Record<string, { width: number; height: number; matrix: Pose; lens?: Glass }>;
  /** All scans added up. Drives that were added before this was made have none. */
  whole?: [at: number, bytes: number];
}

/** A scan beside the one that is shown. */
export interface Beside {
  readonly pose: Pose;
  ready(): Cloud | undefined;
  load(): Promise<Cloud>;
}

const AHEAD = 4; // scans that are loaded before somebody gets there
const MOST_POINTS = 24_000_000; // that stay in memory, about 400 MB
const LEAST_SCANS = 12;

export class Scans {
  readonly count: number;
  readonly fps: number;
  readonly cameras: ReadonlyMap<string, Camera>;
  /** From each scan to the world. null when nobody knows how the sensor moved. */
  readonly poses: readonly Pose[] | null;
  private readonly back: readonly Pose[];
  /** By the number of a scan, or for those in between by that and their own number. */
  private readonly loading = new Map<string, Promise<Cloud>>();
  private readonly loaded = new Map<string, Cloud>();
  private added: Promise<Cloud> | null = null;
  /** All scans with the ones in between, in order. */
  private readonly order: readonly { key: string; part: Part }[];
  private readonly pictures = new Map<string, Promise<ImageBitmap>>();
  private readonly stop = new AbortController();
  /** Gets a new address when the old one expired. */
  renew: () => Promise<string | null> = async () => null;

  /** @param start Where in the file the scans begin. */
  constructor(
    private url: string,
    private readonly header: Header | null,
    private readonly start: number,
    readonly first: { frame: number; cloud: Cloud },
  ) {
    const scans = header?.scans ?? [];
    this.count = Math.max(1, scans.length);
    this.fps = header?.fps ?? 10;
    this.cameras = new Map(
      Object.entries(header?.cameras ?? {}).map(([name, { lens, ...camera }]) => [
        name,
        { ...camera, optics: lens && !Optics.isStraight(lens) ? new Optics(lens) : null },
      ]),
    );
    this.order = scans.flatMap((part, i) => [
      { key: `${i}`, part },
      ...(part.between ?? []).map((part, k) => ({ key: `${i}+${k}`, part })),
    ]);
    this.poses = scans.length > 1 && scans.every((s) => s.pose) ? scans.map((s) => s.pose!) : null;
    this.back = this.poses?.map(inverse) ?? [];
    this.keep(`${first.frame}`, first.cloud);
  }

  destroy(): void {
    this.stop.abort();
    for (const picture of this.pictures.values()) picture.then((p) => p.close()).catch(() => {});
  }

  // --- Loading -------------------------------------------------------------------------------

  /** A scan that is there already. */
  ready(frame: number): Cloud | undefined {
    return this.loaded.get(`${frame}`);
  }

  scan(frame: number): Promise<Cloud> {
    return this.load(`${frame}`, this.header!.scans[frame]!);
  }

  private load(key: string, { at, bytes }: Part): Promise<Cloud> {
    const known = this.loaded.get(key);
    if (known) {
      this.keep(key, known);
      return Promise.resolve(known);
    }
    let cloud = this.loading.get(key);
    if (!cloud) {
      cloud = this.part(at, bytes).then((file) => {
        const cloud = parseCloud(file);
        this.keep(key, cloud);
        return cloud;
      });
      this.loading.set(key, cloud);
      cloud.catch(() => {}).finally(() => this.loading.delete(key));
    }
    return cloud;
  }

  /** So many scans before and after one, with those in between that nobody labels. */
  beside(frame: number, most: number): Beside[] {
    const here = this.order.findIndex((o) => o.key === `${frame}`);
    return this.order.flatMap(({ key, part }, i) =>
      i === here || Math.abs(i - here) > most || !part.pose
        ? []
        : [
            {
              pose: part.pose,
              ready: () => this.loaded.get(key),
              load: () => this.load(key, part),
            },
          ],
    );
  }

  /** Whether the server added all scans up. */
  get hasWhole(): boolean {
    return !!this.header?.whole && !!this.poses;
  }

  /** All scans added up in the world. */
  whole(): Promise<Cloud> {
    this.added ??= this.part(...this.header!.whole!).then((file) => {
      const cloud = parseCloud(file);
      const base = Float32Array.from(
        { length: cloud.count },
        (_, i) => this.toWorld(cloud.seen![i * 3]!)[11]!,
      );
      return { ...cloud, base };
    });
    this.added.catch(() => {
      this.added = null;
    });
    return this.added;
  }

  private keep(key: string, cloud: Cloud): void {
    this.loaded.delete(key);
    this.loaded.set(key, cloud);
    let points = [...this.loaded.values()].reduce((sum, c) => sum + c.count, 0);
    for (const [old, { count }] of this.loaded) {
      if (points <= MOST_POINTS || this.loaded.size <= LEAST_SCANS) break;
      this.loaded.delete(old);
      points -= count;
    }
  }

  /** Loads the scans that come after one, and the one before it. */
  async ahead(frame: number, way: 1 | -1 = 1): Promise<void> {
    for (let i = 1; i <= AHEAD; i++) {
      for (const next of i === 1 ? [frame + way, frame - way] : [frame + way * i])
        if (next >= 0 && next < this.count) await this.scan(next).catch(() => {});
    }
  }

  has(frame: number, camera: string): boolean {
    return !!this.header?.scans[frame]?.pictures[camera];
  }

  /** What a camera saw at the time of a scan. null when it has no picture of it. */
  picture(frame: number, camera: string): Promise<ImageBitmap> | null {
    const place = this.header?.scans[frame]?.pictures[camera];
    if (!place) return null;
    const key = `${camera}:${frame}`;
    let picture = this.pictures.get(key);
    if (!picture) {
      picture = this.part(...place).then((file) => createImageBitmap(new Blob([file])));
      picture.catch(() => this.pictures.delete(key));
      this.pictures.set(key, picture);
      if (this.pictures.size > 24) {
        const [oldest] = this.pictures.keys();
        this.pictures.delete(oldest!);
      }
    }
    return picture;
  }

  private async part(at: number, bytes: number, again = true): Promise<ArrayBuffer> {
    const from = this.start + at;
    const range = `bytes=${from}-${from + bytes - 1}`;
    const { signal } = this.stop;
    const response = await fetch(this.url, { headers: { range }, signal });
    if (response.ok) {
      const file = await response.arrayBuffer();
      // A server that does not know parts sends everything.
      return file.byteLength > bytes ? file.slice(from, from + bytes) : file;
    }
    // Links to files stop working after an hour or two, and people work longer than that.
    const url = again ? await this.renew() : null;
    if (!url) throw new Error(`The server answered ${response.status}`);
    this.url = url;
    return this.part(at, bytes, false);
  }

  // --- Places --------------------------------------------------------------------------------

  /** From the world to where the scanner was when a camera took its picture of a scan. */
  toShot(frame: number, camera: string): Pose {
    const pose = this.poses && this.header?.scans[frame]?.shots?.[camera]?.pose;
    return pose ? inverse(pose) : this.toScan(frame);
  }

  /** From a scan to where the scanner was when a camera took its picture of it. */
  fromScan(frame: number, camera: string): Pose {
    return joined(this.toShot(frame, camera), this.toWorld(frame));
  }

  /** When a picture was taken, counted in scans: 3.4 is between the scans 3 and 4. */
  momentOf(frame: number, camera: string): number {
    const scans = this.header?.scans ?? [];
    const [now, shot] = [scans[frame]?.ms, scans[frame]?.shots?.[camera]?.ms];
    if (now === undefined || shot === undefined || shot === now) return frame;
    const other = scans[shot > now ? frame + 1 : frame - 1] ?? scans[shot > now ? frame - 1 : 1];
    return other?.ms === undefined ? frame : frame + (shot - now) / Math.abs(other.ms - now);
  }

  readonly toWorld = (frame: number): Pose => this.poses?.[frame] ?? STILL;
  readonly toScan = (frame: number): Pose => this.back[frame] ?? STILL;

  /** A track of cuboids in the world. */
  readonly open = (track: Track): Track => this.each(track, this.toWorld);
  /** The same in the coordinates of its scans, as it is saved. */
  readonly close = (track: Track): Track => this.each(track, this.toScan, tidied);

  private each(
    track: Track,
    pose: (frame: number) => Pose,
    neat: (data: Payloads["cuboid"]) => Payloads["cuboid"] = (data) => data,
  ): Track {
    const keyframes = track.keyframes.map((k) =>
      "center" in k.shape ? { ...k, shape: neat(carried(k.shape, pose(k.frame))) } : k,
    );
    return { ...track, keyframes };
  }
}

// --- Opening -----------------------------------------------------------------------------------

export interface Loading {
  scans: Promise<Scans>;
  /** Told about what arrives from now on. */
  progress: { tell: (loaded: number, size: number) => void };
  stop: AbortController;
}

function start(url: string, frame: number): Loading {
  const stop = new AbortController();
  const progress: Loading["progress"] = { tell: () => {} };
  const tell = (loaded: number, size: number) => progress.tell(loaded, size);
  return { scans: load(url, frame, tell, stop.signal), progress, stop };
}

/** Loads the first scan of what comes next. */
export function prepareScans(url: string): void {
  prepare(
    "pointcloud",
    url,
    () => {
      const loading = start(url, 0);
      loading.scans.catch(() => {}); // whoever opens it hears about it
      return loading;
    },
    ({ stop }) => stop.abort(),
  );
}

/** Opens the scans at an address, or goes on with what was prepared. */
export const openScans = (url: string, frame: number): Loading =>
  (frame === 0 && prepared<Loading>("pointcloud", url)) || start(url, frame);

/** Reads as much of the file as the first scan needs, and tells how much of that arrived. */
async function load(
  url: string,
  wanted: number,
  onProgress: (loaded: number, size: number) => void,
  signal: AbortSignal,
): Promise<Scans> {
  const response = await fetch(url, { signal });
  if (!response.ok || !response.body) throw new Error(`The server answered ${response.status}`);
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let loaded = 0;
  let size = Number(response.headers.get("content-length")) || Infinity;
  const until = async (bytes: number) => {
    while (loaded < bytes) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      loaded += value.length;
      if (Number.isFinite(size)) onProgress(Math.min(loaded, size), size);
    }
  };
  const all = () => {
    const file = new Uint8Array(loaded);
    let at = 0;
    for (const part of parts.splice(0)) {
      file.set(part, at);
      at += part.length;
    }
    parts.push(file);
    return file;
  };
  await until(8);
  const top = all();
  if (new TextDecoder().decode(top.subarray(0, 4)) !== "OADR") {
    await until(Infinity);
    return new Scans(url, null, 0, { frame: 0, cloud: parseCloud(all().buffer) });
  }
  const begin = 8 + new DataView(top.buffer).getUint32(4, true);
  await until(begin);
  const header = JSON.parse(new TextDecoder().decode(all().subarray(8, begin))) as Header;
  const frame = Math.min(Math.max(0, wanted), header.scans.length - 1);
  const { at, bytes } = header.scans[frame]!;
  size = begin + bytes;
  if (at === 0) {
    await until(begin + bytes);
    void reader.cancel();
    const cloud = parseCloud(all().slice(begin, begin + bytes).buffer);
    return new Scans(url, header, begin, { frame, cloud });
  }
  void reader.cancel();
  const from = begin + at;
  const range = `bytes=${from}-${from + bytes - 1}`;
  const part = await fetch(url, { headers: { range }, signal });
  if (!part.ok) throw new Error(`The server answered ${part.status}`);
  return new Scans(url, header, begin, { frame, cloud: parseCloud(await part.arrayBuffer()) });
}
