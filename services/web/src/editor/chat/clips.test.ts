import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { asShown, clipsIn } from "./content";
import { arrange, Together } from "./together";

/** A video that shows what it is told to at once, except while it is waiting for its file. */
class Video extends EventTarget {
  currentTime = 0;
  playbackRate = 1;
  paused = true;
  seeking = false;
  readyState = 4;
  videoWidth = 1600;
  videoHeight = 900;
  constructor(readonly duration: number) {
    super();
  }
  play = () => {
    this.paused = false;
    return Promise.resolve();
  };
  pause = () => {
    this.paused = true;
  };
}

beforeEach(
  () =>
    void vi.useFakeTimers({
      toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"],
    }),
);
afterEach(() => void vi.useRealTimers());

function two(first = 4, second = 5) {
  const videos = [new Video(first), new Video(second)] as const;
  const together = new Together(["a", "b"]);
  together.add("a", videos[0] as unknown as HTMLVideoElement, false);
  together.add("b", videos[1] as unknown as HTMLVideoElement, false);
  /** The clock of the videos goes on like that of the page. */
  const pass = (ms: number) => {
    for (let at = 0; at < ms; at += 16) {
      vi.advanceTimersByTime(16);
      for (const v of videos)
        if (!v.paused) v.currentTime = Math.min(v.duration, v.currentTime + 0.016 * v.playbackRate);
    }
  };
  return { videos, together, pass };
}

test("two videos start, wait and stop together", () => {
  const { videos, together, pass } = two();
  const [a, b] = videos;
  together.play();
  pass(1000);
  expect(Math.abs(a.currentTime - b.currentTime)).toBeLessThan(0.03);
  expect(a.currentTime).toBeGreaterThan(0.8);
  // One of them has to load: the other does not run ahead.
  b.readyState = 1;
  pass(500);
  const { time } = together.state;
  expect(a.paused).toBe(true);
  pass(500);
  expect(together.state.time).toBe(time);
  b.readyState = 4;
  pass(100);
  expect(a.paused).toBe(false);
  together.pause();
  expect([a.paused, b.paused, a.currentTime]).toEqual([true, true, b.currentTime]);
});

test("the shorter one waits at its last frame until both start again", () => {
  const { videos, together, pass } = two(1, 2);
  together.play();
  pass(1500);
  expect(videos[0].paused).toBe(true);
  expect(videos[1].paused).toBe(false);
  pass(800);
  expect(together.state.time).toBeLessThan(0.5);
  expect(videos[0].paused).toBe(false);
});

test("single frames move both, also while they play", () => {
  const { videos, together } = two();
  together.frame = 0.1;
  together.play();
  together.step(1);
  expect(together.state.playing).toBe(false);
  expect(videos.map((v) => v.currentTime)).toEqual([0.15000000000000002, 0.15000000000000002]);
  together.step(-5);
  expect(videos[0].currentTime).toBe(0.05);
});

test("a video that does not open does not stop the other", () => {
  const { videos, together, pass } = two();
  videos[0].dispatchEvent(new Event("error"));
  expect(together.state.failed).toEqual(["a"]);
  together.play();
  pass(500);
  expect(videos[1].currentTime).toBeGreaterThan(0.3);
});

test("videos stand where they are largest", () => {
  const room = { gap: 12, above: 32, beside: 40 };
  const [wide, tall] = [16 / 9, 9 / 16];
  expect(arrange([wide, wide], { width: 1380, height: 600 }, room)).toMatchObject({ columns: 2 });
  expect(arrange([wide, wide], { width: 374, height: 400 }, room)).toMatchObject({
    columns: 1,
    isBeside: true,
  });
  expect(arrange([tall, tall], { width: 374, height: 400 }, room)).toMatchObject({ columns: 2 });
});

test("responses are compared as videos only when each of them is one", () => {
  const video = (id: string) => ({
    id,
    content: [{ type: "video_url", video_url: { url: `/${id}.mp4` } }],
  });
  const order = asShown([video("a"), video("b")], ["b", "a"]);
  expect(clipsIn(order)?.map((c) => c.url)).toEqual(["/b.mp4", "/a.mp4"]);
  expect(clipsIn([video("a"), { id: "b", content: "words" }])).toBeNull();
  expect(clipsIn([])).toBeNull();
});
