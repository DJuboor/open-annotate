/**
 * Finds the thing somebody points at. One model for all tasks, so moving on to the next one
 * does not load it again.
 */
import { createStore, type StoreApi } from "zustand/vanilla";
import { http, type Schemas } from "@/api/client";
import { type Form, isArea, toBox, toMask, toPolygon } from "../../convert";
import type { Bounds } from "../../geometry";
import type {
  Answer,
  Calls,
  FinderFiles,
  Found,
  ModelFiles,
  Outline,
  Question,
  Request,
  Search,
} from "./worker";

export type { Found } from "./worker";

/** A picture that is labeled: how to tell it from others, and where its pixels are. */
export interface Subject {
  key: string;
  /** One that is too large for a browser gives a part of itself, with about this many pixels. */
  source: ImageBitmapSource | ((region: Bounds, side: number) => Promise<ImageBitmap>);
  width: number;
  height: number;
  /** The part on the screen, where finding everything in a very large picture stops. */
  seen?: () => Bounds;
  /** Which one of a video. */
  frame?: number;
}

export type Ask = Omit<Question, "key" | "size" | "region"> & {
  /** The part of the picture to look at. A small part gives finer edges. */
  region: Bounds;
};

export interface SegmenterState {
  phase: "idle" | "loading" | "ready" | "failed";
  /** How much is downloaded, from 0 to 1. */
  progress: number;
  /** Why it does not work, for people. */
  error: string | null;
  /** The picture is being looked at for the first time. */
  reading: boolean;
  /** Quick enough to show what a click would select while the pointer moves. */
  quick: boolean;
  /** Quick enough to look a second time from close up, for finer edges. */
  sharp: boolean;
  /** The larger model that finds things, while it is downloaded: the share, and its size in bytes. */
  learning: { share: number; size: number } | null;
}

export interface Segmenter {
  readonly store: StoreApi<SegmenterState>;
  start(): void;
  /** Looks at a picture ahead of time. */
  prepare(subject: Subject): Promise<void>;
  find(subject: Subject, ask: Ask): Promise<Found | null>;
}

const STATE: SegmenterState = {
  phase: "idle",
  progress: 0,
  error: null,
  reading: false,
  quick: false,
  sharp: false,
  learning: null,
};
const QUICK = 130; // ms for one answer
// What is remembered of a picture takes 17 MB.
const WHOLE = 3;
const PARTS = 3;

export const wholeOf = ({ width, height }: Subject): Bounds => ({
  x0: 0,
  y0: 0,
  x1: width,
  y1: height,
});
/** What a model on the server gets of a picture that is too large for it: x, y, width, height. */
export const partOf = ({ x0, y0, x1, y1 }: Bounds): [number, number, number, number] => [
  x0,
  y0,
  x1 - x0,
  y1 - y0,
];
const nameOf = ({ key }: Subject, { x0, y0, x1, y1 }: Bounds) => `${key} ${x0} ${y0} ${x1} ${y1}`;

const sizeFor = ({ config }: ModelFiles): ImageBitmapOptions => ({
  resizeWidth: config.image_size,
  resizeHeight: config.image_size,
  resizeQuality: "high",
});

/** The model in the browser. */
export class BrowserSegmenter implements Segmenter {
  readonly store = createStore<SegmenterState>()(() => STATE);
  private worker: Worker | null = null;
  private waiting = new Map<
    number,
    { resolve: (result: never) => void; reject: (error: Error) => void }
  >();
  private count = 0;
  private ready: Promise<void> | null = null;
  /** What the model looked at, the latest last. */
  private readonly known = new Map<string, { reading: Promise<void>; isWhole: boolean }>();
  private times: number[] = [];
  /** The picture whose pixels the worker has. */
  private held: { key: string; handed: Promise<void> } | null = null;
  private learned: Promise<void> | null = null;

  constructor(private readonly model: ModelFiles) {}

  start(): void {
    if (this.store.getState().phase !== "ready") void this.load().catch(() => {});
  }

  private load(): Promise<void> {
    this.ready ??= this.open();
    return this.ready;
  }

  private async open(): Promise<void> {
    this.store.setState({ ...STATE, phase: "loading" });
    this.worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    this.worker.onmessage = ({ data }: MessageEvent<Answer>) => {
      if ("progress" in data) {
        const { progress, size, of } = data;
        return this.store.setState(
          of === "load" ? { progress } : { learning: { share: progress, size } },
        );
      }
      const asked = this.waiting.get(data.id);
      this.waiting.delete(data.id);
      if ("error" in data) asked?.reject(new Error(data.error));
      else asked?.resolve(data.result as never);
    };
    this.worker.onerror = (event) => this.fail(new Error(event.message || "It did not start"));
    try {
      const runsOn = await this.call("load", this.model);
      // Looking takes about 20 ms on a graphics card, and half a second without one.
      this.store.setState({ phase: "ready", sharp: runsOn === "webgpu" });
    } catch (error) {
      this.fail(error);
      throw error;
    }
  }

  /** Gives up. Starting again begins with a new worker. */
  private fail(error: unknown): void {
    this.worker?.terminate();
    this.worker = null;
    this.ready = null;
    this.known.clear();
    this.held = null;
    this.learned = null;
    for (const { reject } of this.waiting.values()) reject(error as Error);
    this.waiting.clear();
    this.store.setState({ ...STATE, phase: "failed", error: reasonFor(error) });
  }

  private call<K extends keyof Calls>(
    call: K,
    input: Parameters<Calls[K]>[0],
    transfer: Transferable[] = [],
  ): Promise<ReturnType<Calls[K]>> {
    const id = this.count++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.worker!.postMessage({ id, call, input } as Request, transfer);
    });
  }

  /** Makes sure that the model knows a part of a picture. */
  private read(subject: Subject, region: Bounds): Promise<void> {
    const name = nameOf(subject, region);
    const isWhole = name === nameOf(subject, wholeOf(subject));
    const known = this.known.get(name) ?? { reading: this.look(subject, region, name), isWhole };
    this.known.delete(name);
    this.known.set(name, known);
    const alike = [...this.known.keys()].filter((n) => this.known.get(n)!.isWhole === isWhole);
    for (const old of alike.slice(0, isWhole ? -WHOLE : -PARTS)) {
      this.known.delete(old);
      void this.call("forget", old).catch(() => {});
    }
    return known.reading;
  }

  private async look(subject: Subject, region: Bounds, name: string): Promise<void> {
    const { width, height, source } = subject;
    if (typeof source === "function") {
      const pixels = await source(region, this.model.config.image_size);
      return this.call("read", { key: name, pixels }, [pixels]);
    }
    if (region.x1 - region.x0 === width && region.y1 - region.y0 === height) {
      const pixels = await createImageBitmap(source, sizeFor(this.model));
      return this.call("read", { key: name, pixels }, [pixels]);
    }
    await this.handOver(subject);
    return this.call("read", { key: name, region });
  }

  /**
   * The browser unpacks a large photo again for every part, and the page stands still meanwhile.
   * So the worker gets all of it once, and cuts out the parts itself.
   */
  private handOver({ key, source, width, height }: Subject): Promise<void> {
    if (typeof source === "function") return Promise.resolve(); // it gives each part by itself
    if (this.held?.key !== key) {
      const hand = async () => {
        const all = await createImageBitmap(source, 0, 0, width, height);
        await this.call("hold", all, [all]);
      };
      this.held = { key, handed: hand() };
    }
    return this.held.handed;
  }

  /** Gets the model that finds things, which is large. Asking again waits for the same one. */
  async learn(model: FinderFiles): Promise<void> {
    await this.load();
    this.learned ??= this.guard(this.call("learn", model)).finally(() =>
      this.store.setState({ learning: null }),
    );
    return this.learned;
  }

  async search(subject: Subject, search: Search) {
    await this.guard(this.handOver(subject));
    const pixels = await this.partOf(subject, search.part);
    return this.guard(this.call("search", { ...search, pixels }, pixels && [pixels]));
  }

  async outline(subject: Subject, wanted: Omit<Outline, "size">) {
    const { width, height } = subject;
    await this.guard(this.handOver(subject));
    const pixels = await this.partOf(subject, wanted.part);
    const outline: Outline = { ...wanted, pixels, size: [width, height] };
    return this.guard(this.call("outline", outline, pixels && [pixels]));
  }

  /** The pixels of a part, when the worker cannot cut it out itself. */
  private partOf({ source }: Subject, part: Bounds): Promise<ImageBitmap> | undefined {
    return typeof source === "function" ? source(part, this.model.config.image_size) : undefined;
  }

  async prepare(subject: Subject): Promise<void> {
    await this.load();
    const region = wholeOf(subject);
    await this.guard(this.read(subject, region));
    if (this.times.length) return;
    // Two questions nobody asked, to know how quick the answers are.
    const middle = [subject.width / 2, subject.height / 2, true] as const;
    const ask: Ask = { points: [middle], box: null, region, kind: "bbox", guess: 0 };
    await this.find(subject, ask);
    await this.find(subject, ask);
  }

  async find(subject: Subject, { region, ...ask }: Ask): Promise<Found | null> {
    await this.load();
    const name = nameOf(subject, region);
    if (!this.known.has(name)) this.store.setState({ reading: true });
    try {
      await this.guard(this.read(subject, region));
    } finally {
      this.store.setState({ reading: false });
    }
    const start = performance.now();
    const size: [number, number] = [subject.width, subject.height];
    const found = await this.guard(this.call("find", { ...ask, key: name, region, size }));
    this.times = [...this.times.slice(-4), performance.now() - start];
    const usual = this.times.toSorted((a, b) => a - b)[(this.times.length - 1) >> 1]!;
    this.store.setState({ quick: usual < QUICK });
    return found;
  }

  /** After an error the model is not trusted anymore: the graphics card may be gone. */
  private async guard<T>(work: Promise<T>): Promise<T> {
    try {
      return await work;
    } catch (error) {
      if (this.worker) this.fail(error);
      throw error;
    }
  }
}

function reasonFor(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  if (/failed to fetch|networkerror|load failed/i.test(text))
    return "The model could not be downloaded. Check your connection";
  if (/memory|allocat|device.*lost|lost.*device/i.test(text))
    return "There is not enough memory for the model. Close other tabs or programs";
  if (/server answered/.test(text)) return `The model could not be downloaded. ${text}`;
  return `The model stopped working: ${text.split("\n")[0]!.slice(0, 160)}`;
}

/** A model on the server, for when there is none for the browser. It never answers on hover. */
export class ServerSegmenter implements Segmenter {
  readonly store = createStore<SegmenterState>()(() => ({ ...STATE, phase: "ready" }));

  constructor(
    private readonly taskId: string,
    private readonly modelId: string,
    private readonly classId: () => string | null,
  ) {}

  start(): void {}
  async prepare(): Promise<void> {}

  async find(subject: Subject, { points, box, kind, region }: Ask): Promise<Found | null> {
    const classId = this.classId();
    this.store.setState({ reading: true });
    try {
      const { data } = await http.POST("/tasks/{task_id}/predict", {
        params: { path: { task_id: this.taskId } },
        body: {
          model_connection_id: this.modelId,
          task: "segment",
          class_ids: classId ? [classId] : [],
          prompt: {
            points: points.map(([x, y, inside]): [number, number, 0 | 1] => [x, y, inside ? 1 : 0]),
            box: box && [box.x0, box.y0, box.x1 - box.x0, box.y1 - box.y0],
            frame: subject.frame,
          },
          part: subject.seen && partOf(region),
        },
      });
      return data?.annotations[0] ? asFound(data.annotations[0], kind, subject) : null;
    } finally {
      this.store.setState({ reading: false });
    }
  }
}

/** The answer of a server, turned into what the class allows. */
function asFound(label: Schemas["AnnotationIn"], kind: Ask["kind"], subject: Subject) {
  if (!isArea(label.kind)) return null;
  const about = {
    reach: null,
    region: wholeOf(subject),
    guesses: 1,
    isCutOff: false,
    agrees: true,
  };
  const shape = { kind: label.kind, data: label.data as unknown as Form["data"] };
  if (kind === "bbox") return { ...about, kind, data: toBox(shape) };
  if (kind === "polygon") {
    const data = toPolygon(shape);
    return data && { ...about, kind, data };
  }
  const data = toMask(shape, subject.width, subject.height);
  return data && { ...about, kind, data, outline: [] };
}
