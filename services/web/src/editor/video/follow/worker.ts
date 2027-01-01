/// <reference lib="webworker" />
/** Follows objects through a video away from the page. No picture leaves the computer. */
import { downloader, openRuntime } from "../../canvas/tools/smart/runtime";
import { drawn, type Frames, NotRead, openFrames } from "./frames";
import { networkFrom } from "./network";
import { type News, type Order, Run } from "./run";
import { type Network, Tracker } from "./tracker";

export interface FollowerFiles {
  /** The address of each file by name. */
  files: Record<string, string>;
  config: { template: string; search: string };
}

export interface Video {
  url: string;
  fps: number;
  count: number;
  width: number;
  height: number;
}

export type Request =
  /** Gets the model. Videos can be opened meanwhile. */
  | { load: FollowerFiles }
  | { open: Video }
  | { follow: Order[] }
  | { stop: number[] }
  /** A frame that the page was asked for, or null when it cannot be read. */
  | { frame: ImageBitmap | null; url: string };

export type Answer =
  | { progress: number }
  /** Whether it looks at every frame, because it has a graphics card. */
  | { ready: true; isQuick: boolean }
  | { news: News[]; pace: number }
  /** The page has to give this frame, because it cannot be decoded here. */
  | { want: number; url: string }
  | { failed: string; isAddress: boolean };

declare const self: DedicatedWorkerGlobalScope;
const say = (answer: Answer) => self.postMessage(answer);

const EVERY = 3; // frames without a graphics card, where each takes ten times as long

let network: Promise<{ network: Network; gpu: boolean }>;
let current: { url: string; run: Promise<Run>; stop: AbortController } | null = null;

async function load({ files, config }: FollowerFiles) {
  const download = downloader((progress) => say({ progress }));
  const [runtime, template, search] = await Promise.all([
    openRuntime(download),
    download(files[config.template]!, true),
    download(files[config.search]!, true),
  ]);
  const made = await networkFrom(runtime, { template, search });
  say({ ready: true, isQuick: runtime.gpu });
  return { network: made, gpu: runtime.gpu };
}

/** What waits for a frame of the page. They are asked for one after the other. */
let given: ((frame: ImageBitmap | null) => void) | null = null;
let asked: Promise<unknown> = Promise.resolve();

const framesOfPage = ({ url }: Video): Frames =>
  async function* (from, to, every) {
    const way = to < from ? -every : every;
    for (
      let frame = from;
      ;
      frame = way > 0 ? Math.min(to, frame + way) : Math.max(to, frame + way)
    ) {
      const answer = asked.then(
        () =>
          new Promise<ImageBitmap | null>((done) => {
            given = done;
            say({ want: frame, url });
          }),
      );
      asked = answer;
      const image = await answer;
      if (!image) throw new Error("The pictures of this video cannot be read by this page");
      const picture = drawn(image, image.width, image.height);
      image.close();
      yield { frame, picture };
      if (frame === to) return;
    }
  };

const fail = (error: unknown) => {
  current = null;
  say({
    failed: error instanceof Error ? error.message : String(error),
    isAddress: error instanceof NotRead,
  });
};

function open(video: Video): void {
  current?.stop.abort();
  given?.(null); // nobody waits for it any more
  asked = Promise.resolve();
  const stop = new AbortController();
  const begin = async () => {
    const [model, direct] = await Promise.all([
      network,
      openFrames(video.url, video.fps, stop.signal),
    ]);
    return new Run(
      new Tracker(model.network),
      direct ?? framesOfPage(video),
      video,
      model.gpu ? 1 : EVERY,
      (news, pace) => stop.signal.aborted || say({ news, pace }),
      (error) => stop.signal.aborted || fail(error),
    );
  };
  const run = begin();
  run.catch((error) => stop.signal.aborted || fail(error));
  current = { url: video.url, run, stop };
}

self.onmessage = ({ data }: MessageEvent<Request>) => {
  if ("load" in data) network = load(data.load);
  else if ("open" in data) open(data.open);
  else if ("frame" in data) {
    if (data.url === current?.url) given?.(data.frame);
  } else
    current?.run.then(
      (run) => ("follow" in data ? run.add(data.follow) : run.stop(data.stop)),
      () => {}, // it was said already
    );
};
