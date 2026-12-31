/**
 * Smart select for the demo. outlines.json has what EdgeTAM found in the photos when it was asked for
 * each thing, so pointing works at once and on a phone, and a click gives the whole thing. The model
 * itself answers everywhere else, and for any other picture.
 */
import { createStore } from "zustand/vanilla";
import { type Form, toBox, toMask } from "@/editor/canvas/convert";
import { contains } from "@/editor/canvas/draw";
import type { Shape } from "@/editor/canvas/geometry";
import { SIDE } from "@/editor/canvas/tools/smart/logits";
import {
  type Ask,
  BrowserSegmenter,
  type Found,
  type Segmenter,
  type SegmenterState,
  type Subject,
} from "@/editor/canvas/tools/smart/segmenter";
import type { ModelFiles } from "@/editor/canvas/tools/smart/worker";
import type { Payloads } from "@/editor/types";

type Outline = Payloads["polygon"];

const KNOWN: SegmenterState = {
  phase: "ready",
  progress: 0,
  error: null,
  reading: false,
  quick: true,
  sharp: false,
  learning: null,
};

export class DemoSegmenter implements Segmenter {
  readonly store = createStore<SegmenterState>()(() => KNOWN);
  /** How far the model itself is, also while the outlines answer. */
  readonly model = createStore<SegmenterState>()(() => ({ ...KNOWN, phase: "idle", quick: false }));
  private browser: Promise<BrowserSegmenter> | null = null;
  private live: BrowserSegmenter | null = null;
  private subject: Subject | null = null;
  /** What the pointer is over, and what was clicked but is not a label yet. */
  readonly pointed = createStore<{ hovered: Found | null; clicked: Found | null }>()(() => ({
    hovered: null,
    clicked: null,
  }));
  /** The next question is about a click. */
  clicks = false;
  /** Pictures that the model has looked at. */
  private readonly seen = new Set<string>();

  constructor(
    private readonly files: () => Promise<ModelFiles>,
    private readonly outlines: ReadonlyMap<string, Outline[]>,
  ) {}

  /** Loads the model. */
  start(): void {
    this.browser ??= this.files().then((files) => {
      const browser = new BrowserSegmenter(files);
      browser.store.subscribe((state) => {
        this.model.setState(state);
        this.show();
      });
      this.live = browser;
      browser.start();
      return browser;
    });
    this.browser.then(
      (browser) => {
        if (browser.store.getState().phase === "failed") browser.start();
        if (this.subject) void this.look(browser, this.subject);
      },
      () => {
        this.browser = null;
        this.model.setState({ phase: "failed", error: "The model could not be downloaded" });
        this.show();
      },
    );
  }

  private async look(browser: BrowserSegmenter, subject: Subject): Promise<void> {
    await browser.prepare(subject);
    this.seen.add(subject.key);
    this.show();
  }

  /** Whether the model answers. Where it takes long, it is asked about clicks and not on the way. */
  private isLive(subject: Subject | null, isClick = false): boolean {
    const { phase, quick } = this.model.getState();
    if (!subject || !this.seen.has(subject.key) || phase !== "ready") return false;
    return quick || isClick || !this.outlines.has(subject.key);
  }

  private show(): void {
    const known = !!this.subject && this.outlines.has(this.subject.key);
    this.store.setState(known && !this.isLive(this.subject) ? KNOWN : this.model.getState());
  }

  async prepare(subject: Subject): Promise<void> {
    this.subject = subject;
    this.show();
    if (!this.outlines.has(subject.key)) this.start();
    if (this.live) await this.look(this.live, subject);
  }

  async find(subject: Subject, ask: Ask): Promise<Found | null> {
    const isClick = this.clicks || !!ask.box || ask.guess === "closer";
    this.clicks = false;
    const found = await this.ask(subject, ask, isClick);
    if (!isClick) this.pointed.setState({ hovered: found });
    else if (found) this.pointed.setState({ hovered: null, clicked: found });
    return found;
  }

  private async ask(subject: Subject, ask: Ask, isClick: boolean): Promise<Found | null> {
    const found = this.known(subject, ask);
    const outline = found[Number(ask.guess) || 0] ?? found[0];
    if (outline) return asFound(outline, found.length, subject, ask);
    return this.live && this.isLive(subject, isClick) ? this.live.find(subject, ask) : null;
  }

  /** The outlines around the clicks, or the one that fits a box best. */
  private known(subject: Subject, { points, box }: Ask): Outline[] {
    const all = this.outlines.get(subject.key) ?? [];
    const around = all.filter((data) =>
      points.every(([x, y, inside]) => contains(polygon(data), [x, y]) === inside),
    );
    if (!box) return around;
    const overlap = (data: Outline) => {
      const b = toBox({ kind: "polygon", data });
      const w = Math.min(b.x + b.w, box.x1) - Math.max(b.x, box.x0);
      const h = Math.min(b.y + b.h, box.y1) - Math.max(b.y, box.y0);
      const both = Math.max(0, w) * Math.max(0, h);
      return both / (b.w * b.h + (box.x1 - box.x0) * (box.y1 - box.y0) - both);
    };
    const fitting = around.filter((data) => overlap(data) > 0.4);
    return fitting.toSorted((a, b) => overlap(b) - overlap(a)).slice(0, 1);
  }
}

const polygon = (data: Outline) => ({ kind: "polygon", data }) as Shape;

function asFound(data: Outline, guesses: number, subject: Subject, ask: Ask): Found | null {
  const shape = { kind: "polygon", data } as Form;
  const { width, height } = subject;
  const region = { x0: 0, y0: 0, x1: width, y1: height };
  const about = { reach: reachOf(data, width, height), region, guesses, isCutOff: false };
  const whole = { ...about, agrees: true };
  if (ask.kind === "polygon") return { ...whole, kind: "polygon", data };
  if (ask.kind === "bbox") return { ...whole, kind: "bbox", data: toBox(shape) };
  const mask = toMask(shape, width, height);
  return mask && { ...whole, kind: "mask", data: mask, outline: [] };
}

const reaches = new WeakMap<Outline, Uint8Array>();

/** Where a click belongs to the same thing, in the cells that the model answers with. */
function reachOf(data: Outline, width: number, height: number): Uint8Array {
  let reach = reaches.get(data);
  if (!reach) {
    const shape = polygon(data);
    reach = Uint8Array.from({ length: SIDE * SIDE }, (_, i) =>
      Number(
        contains(shape, [
          (((i % SIDE) + 0.5) / SIDE) * width,
          ((Math.floor(i / SIDE) + 0.5) / SIDE) * height,
        ]),
      ),
    );
    reaches.set(data, reach);
  }
  return reach;
}
