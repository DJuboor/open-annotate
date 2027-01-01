/** The model that follows objects in the browser. One worker for all tasks, so it is loaded once. */
import { createStore } from "zustand/vanilla";
import type { News, Order } from "./run";
import type { Answer, FollowerFiles, Request, Video } from "./worker";

export interface EngineState {
  phase: "idle" | "loading" | "ready" | "failed";
  /** How much is downloaded, from 0 to 1. */
  progress: number;
  /** Why it does not work, for people. */
  error: string | null;
  /** It has a graphics card to work with. */
  isQuick: boolean;
}

/** Who hears of what is found in the video that is open. */
export interface Listener {
  found(news: News[], pace: number): void;
  /** Everything that was followed is forgotten. With an old address, a new one helps. */
  failed(isAddress: boolean): void;
}

const IDLE: EngineState = { phase: "idle", progress: 0, error: null, isQuick: false };

export class Engine {
  readonly store = createStore<EngineState>()(() => IDLE);
  private worker: Worker | null = null;
  private listener: Listener | null = null;
  private element: Seeker | null = null;

  constructor(private readonly model: FollowerFiles) {}

  /** Gets the model. */
  start(): Worker {
    if (this.worker) return this.worker;
    this.store.setState({ ...IDLE, phase: "loading" });
    this.worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    this.worker.onerror = (event) => this.fail(event.message || "It did not start", false);
    this.worker.onmessage = ({ data }: MessageEvent<Answer>) => {
      if ("progress" in data) this.store.setState({ progress: data.progress });
      else if ("ready" in data) this.store.setState({ phase: "ready", isQuick: data.isQuick });
      else if ("news" in data) this.listener?.found(data.news, data.pace);
      else if ("want" in data) void this.give(data.want, data.url);
      else this.fail(data.failed, data.isAddress);
    };
    this.tell({ load: this.model });
    return this.worker;
  }

  open(video: Video, listener: Listener): void {
    this.start();
    this.element?.close();
    this.element = new Seeker(video);
    this.listener = listener;
    this.tell({ open: video });
  }

  close(): void {
    this.listener = null;
    this.element?.close();
    this.element = null;
  }

  follow(orders: Order[]): void {
    this.tell({ follow: orders });
  }

  stop(jobs: number[]): void {
    this.tell({ stop: jobs });
  }

  private tell(request: Request, transfer: Transferable[] = []): void {
    this.worker?.postMessage(request, transfer);
  }

  private async give(wanted: number, url: string): Promise<void> {
    const { element } = this;
    if (element?.source.url !== url) return;
    const frame = await element.at(wanted).catch(() => null);
    if (element === this.element) this.tell({ frame, url }, frame ? [frame] : []);
    else frame?.close();
  }

  private fail(reason: string, isAddress: boolean): void {
    const { listener } = this;
    if (!isAddress) {
      // The graphics card may be gone, so starting again begins with a new worker.
      this.worker?.terminate();
      this.worker = null;
      this.store.setState({ ...IDLE, phase: "failed", error: reasonFor(reason) });
    }
    listener?.failed(isAddress);
  }
}

const LATE = 60; // ms after a seek in which its picture must have come

/** Gives single frames out of a video element of its own, where a worker cannot decode them. */
export class Seeker {
  private video: HTMLVideoElement | null = null;
  private readonly closing = new AbortController();

  constructor(readonly source: Video) {}

  async at(frame: number): Promise<ImageBitmap> {
    this.video ??= await this.open();
    const { video } = this;
    const shown = new Promise<void>((done) => video.requestVideoFrameCallback(() => done()));
    const there = happened(video, "seeked", this.closing.signal);
    // The middle of the frame, as in the player.
    video.currentTime = (frame + 0.5) / this.source.fps;
    await there;
    await Promise.race([shown, new Promise((done) => setTimeout(done, LATE))]);
    return createImageBitmap(video);
  }

  private async open(): Promise<HTMLVideoElement> {
    const video = document.createElement("video");
    const { url: src } = this.source;
    Object.assign(video, { muted: true, playsInline: true, preload: "auto" });
    Object.assign(video, { crossOrigin: "anonymous", src });
    await happened(video, "loadeddata", this.closing.signal);
    return video;
  }

  close(): void {
    this.closing.abort();
    this.video?.removeAttribute("src");
    this.video?.load();
  }
}

const happened = (video: HTMLVideoElement, name: string, closing: AbortSignal) =>
  new Promise<void>((done, fail) => {
    const stop = () => fail(new Error("It cannot be played"));
    video.addEventListener(name, () => done(), { once: true });
    video.addEventListener("error", stop, { once: true });
    closing.addEventListener("abort", stop, { once: true });
  });

function reasonFor(text: string): string {
  if (/pictures of this video/.test(text)) return text;
  if (/failed to fetch|networkerror|load failed|server answered/i.test(text))
    return "The model that follows objects could not be downloaded";
  if (/memory|allocat|device.*lost|lost.*device/i.test(text))
    return "There is not enough memory to follow objects. Close other tabs or programs";
  return `Following stopped: ${text.split("\n")[0]!.slice(0, 160)}`;
}
