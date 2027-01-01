/** Follows the selected label through the slices on which nobody drew it. See walk.ts for how. */
import { createStore } from "zustand/vanilla";
import { plural } from "@/lib/format";
import { toast } from "@/ui";
import { toPolygon } from "../canvas/convert";
import { maskOf, type Piece } from "../canvas/mask";
import type { EditorSession } from "../session";
import { isTrack, type Label, type Track } from "../types";
import { columnsOf, stackOf } from "./cut";
import { spacingOf } from "./planes";
import { isArea, isFilled, type Slices, standsAlone, withFollowed } from "./stack";
import type { Viewer } from "./viewer";
import type { Columns } from "./walk";
import type { Order } from "./walk.worker";

/** Up to here the shapes at both ends say as much as the slices in between, and more surely. */
const NEAR = 10;

let worker: Worker | null = null;
let count = 0;
const waiting = new Map<number, (columns: Columns | null) => void>();

function ask(order: Order): Promise<Columns | null> {
  if (!worker) {
    worker = new Worker(new URL("./walk.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = ({ data }: MessageEvent<{ id: number; columns: Columns | null }>) => {
      waiting.get(data.id)?.(data.columns);
      waiting.delete(data.id);
    };
  }
  const id = count++;
  return new Promise((done) => {
    waiting.set(id, done);
    worker!.postMessage({ id, order });
  });
}

/** From one painted slice to the next, or from the last one on until the thing ends. */
type Span = { from: number; to: number } | { from: number; way: 1 | -1 };

/**
 * What can be followed: beyond what somebody painted or a model made, and between two slices that
 * are far apart.
 *
 * @param around Only what this slice changes, where it was followed before.
 * @param isBeyond That slice is past where it ended, so it goes on from there.
 */
export function spansOf(slices: Slices, around?: number, isBeyond = false): Span[] {
  const painted = [...slices].filter(([, k]) => standsAlone(k)).map(([n]) => n); // biome-ignore format: a list
  painted.sort((a, b) => a - b);
  const [first, last] = [painted[0], painted.at(-1)];
  if (first === undefined || last === undefined) return [];
  const spans: Span[] = [];
  const isNear = (n: number) => around === undefined || n === around;
  const wasFollowed = (from: number, to: number) => {
    for (let n = from + 1; n < to; n++) if (slices.get(n)?.computed === "followed") return true;
    return false;
  };
  for (const [i, from] of painted.entries()) {
    const to = painted[i + 1];
    if (to === undefined || to - from <= NEAR || !(isNear(from) || isNear(to))) continue;
    if (around !== undefined && !wasFollowed(from, to)) continue;
    spans.push({ from, to });
  }
  const ends = [...slices.keys()];
  if (isNear(last) && (around === undefined || isBeyond || Math.max(...ends) > last))
    spans.push({ from: last, way: 1 });
  if (isNear(first) && (around === undefined || isBeyond || Math.min(...ends) < first))
    spans.push({ from: first, way: -1 });
  return spans;
}

/** On which slices somebody drew it. */
const paintedOf = (track: Track, count: number): Set<number> =>
  new Set([...stackOf(track, count)].flatMap(([n, k]) => (k.computed ? [] : [n])));

export class Follower {
  readonly store = createStore<{ busy: boolean; at: number | null }>()(() => ({
    busy: false,
    at: null,
  }));
  private round = 0;
  private readonly stop: () => void;

  constructor(
    private readonly session: EditorSession,
    private readonly viewer: Viewer,
  ) {
    // Once a slice was corrected, those that were worked out from it are worked out again.
    this.stop = session.store.subscribe((state, before) => {
      if (state.labels === before.labels || state.readOnly || session.replaying) return;
      const [id, more] = state.selected;
      const [now, old] = [state.labels.get(id ?? ""), before.labels.get(id ?? "")];
      if (!now || !old || more || now === old || !isTrack(now.data) || !isTrack(old.data)) return;
      if (!now.data.keyframes.some((k) => k.computed === "followed")) return;
      const { slices } = this.viewer.header;
      const was = stackOf(old.data, slices);
      const changed = [...paintedOf(now.data, slices)].filter(
        (n) => was.get(n)?.shape !== stackOf(now.data as Track, slices).get(n)?.shape,
      );
      const [n] = changed;
      if (changed.length !== 1) return;
      const ends = [...was.keys()];
      void this.run(now, n, n! > Math.max(...ends) || n! < Math.min(...ends));
    });
  }

  destroy(): void {
    this.stop();
    this.cancel();
  }

  cancel(): void {
    this.round += 1;
    this.store.setState({ busy: false, at: null });
  }

  can(label: Label | undefined): label is Label & { data: Track } {
    return !!label && isTrack(label.data) && isFilled(label.data);
  }

  /** @param around A slice that somebody has just corrected, or drawn past the end. */
  async run(label: Label, around?: number, isBeyond = false): Promise<void> {
    if (!this.can(label)) return;
    const { header } = this.viewer;
    const slices = stackOf(label.data, header.slices);
    const spans = spansOf(slices, around, isBeyond);
    this.cancel();
    const { round } = this;
    if (!spans.length) return;
    this.store.setState({ busy: true });
    const found = new Map<number, Columns | null>();
    try {
      await Promise.all(spans.map((span) => this.walk(span, slices, found, round)));
    } catch {
      if (round === this.round) toast("A slice could not be loaded, so it ends there");
    }
    if (round !== this.round) return;
    this.store.setState({ busy: false, at: null });
    const now = this.session.state.labels.get(label.id);
    // Somebody went on working on it meanwhile. The next correction starts this again.
    if (!now || now.data !== label.data) return;
    const { width, height } = header;
    const asked = label.data.keyframes[0]!.shape;
    const shapes = new Map(
      [...found].map(([n, columns]) => {
        const mask = columns && maskOf(piecesOf(columns), width, height);
        if (!mask) return [n, null] as const;
        return [
          n,
          "counts" in asked ? mask : toPolygon({ kind: "mask", data: mask }, 0.7),
        ] as const;
      }),
    );
    const data = withFollowed(label.data, shapes, header.slices);
    if (!data) return;
    const change = () => this.session.change((draft) => draft.put({ ...now, data } as Label));
    if (around !== undefined) return this.session.amend(change);
    change();
    const made = [...shapes.values()].filter(Boolean).length;
    toast(
      made
        ? `Followed through ${plural(made, "slice")}. Correct one where it is wrong, and the rest follows`
        : "It was not found in the next slices",
    );
  }

  private async walk(
    span: Span,
    slices: Slices,
    found: Map<number, Columns | null>,
    round: number,
  ): Promise<void> {
    const { header } = this.viewer;
    if ("to" in span) {
      const [a, b] = await Promise.all([
        this.oneWay(span.from, 1, span.to, slices, round),
        this.oneWay(span.to, -1, span.from, slices, round),
      ]);
      for (let n = span.from + 1; n < span.to; n++) {
        const [p, q] = [a.get(n), b.get(n)];
        const share = (n - span.from) / (span.to - span.from);
        const { width, height } = header;
        if (p && q) found.set(n, await ask({ do: "mix", a: p, b: q, share, width, height }));
        else if (p ?? q) found.set(n, p ?? q!);
      }
      return;
    }
    const { from, way } = span;
    const seen = await this.oneWay(from, way, null, slices, round);
    // What was worked out further out before is not there any more.
    for (const [n, { computed }] of slices)
      if ((n - from) * way > 0 && computed) found.set(n, null);
    for (const [n, columns] of seen) found.set(n, columns);
  }

  /** Slice by slice from where somebody drew it. */
  private async oneWay(
    from: number,
    way: 1 | -1,
    to: number | null,
    slices: Slices,
    round: number,
  ): Promise<Map<number, Columns>> {
    const seen = new Map<number, Columns>();
    const { volume, header } = this.viewer;
    const { width, height } = header;
    const { shape } = slices.get(from)!;
    if (!isArea(shape)) return seen;
    const walk = count++;
    await ask({
      do: "start",
      walk,
      slice: await volume.slice(from),
      drawn: columnsOf(shape, width, height) as Columns,
      width,
      height,
      spacing: spacingOf(header)[0],
    });
    const end = to ?? (way > 0 ? header.slices : -1);
    for (let n = from + way; n !== end && round === this.round; n += way) {
      const slice = await volume.slice(n);
      const columns = await ask({ do: "next", walk, slice, goesOn: to !== null });
      if (!columns) break;
      seen.set(n, columns);
      if (round === this.round) this.store.setState({ at: n });
    }
    void ask({ do: "end", walk });
    return seen;
  }
}

function* piecesOf(columns: Columns): Generator<Piece> {
  for (let i = 0; i < columns.length; i += 3) yield [columns[i]!, columns[i + 1]!, columns[i + 2]!];
}
