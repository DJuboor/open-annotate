/**
 * The objects on the page and what people say about them.
 *
 * What is decided leaves at once and goes to the server behind it, one decision after the other.
 * Another page of objects is always here already, with its pictures, so the next ones only move up.
 */
import { createStore } from "zustand/vanilla";
import { http, isAway, type Schemas } from "@/api/client";

export type FoundObject = Schemas["FoundObjectOut"];
export type Verdict = "right" | "wrong" | "other";

/** What somebody said about some objects. Without a verdict it takes back what was said before. */
interface Saying {
  readonly ids: string[];
  readonly verdict: Verdict | null;
  readonly classId: string | null;
}

/** One step for Undo: the objects that left, and where they were. */
interface Step {
  readonly left: readonly { readonly at: number; readonly object: FoundObject }[];
}

export interface ObjectsState {
  /** Those that are shown, and behind them those that come next. */
  objects: FoundObject[];
  loading: boolean;
  /** Why the next ones could not be loaded. */
  error: unknown;
  /** Why decisions could not be kept. They wait here. */
  unsent: unknown;
  /** The server has no others. */
  exhausted: boolean;
  canUndo: boolean;
  /** Decisions that are kept, with the time of the server. Taking one back counts as less than none. */
  decided: readonly { readonly at: number; readonly n: number }[];
  /** How many more are on their way to the server. */
  sending: number;
}

const AGAIN = [1, 3, 10, 30]; // seconds
const KEPT_ALIVE = 1000; // ids. Browsers send 64 KB after a page is closed

export class ObjectsWork {
  readonly store = createStore<ObjectsState>()(() => ({
    objects: [],
    loading: true,
    error: null,
    unsent: null,
    exhausted: false,
    canUndo: false,
    decided: [],
    sending: 0,
  }));
  private readonly steps: Step[] = [];
  private waiting: Saying[] = [];
  private onItsWay: Saying | null = null;
  private sending: Promise<void> | null = null;
  private taking: Promise<void> | null = null;
  private closed = false;

  constructor(
    private readonly projectId: string,
    readonly classId: string,
    /** How many are shown. */
    private size: number,
    /** How large, in pixels of the screen. */
    private side: number,
    /** Hears about objects that were decided too late. */
    private readonly onGone: (n: number) => void,
  ) {}

  get state(): ObjectsState {
    return this.store.getState();
  }

  resize(size: number, side: number): void {
    this.size = size;
    this.side = side;
    void this.fill();
  }

  /** Loads more when less than another page is waiting. */
  fill(): Promise<void> {
    this.taking ??= this.take().finally(() => {
      this.taking = null;
      const { objects, exhausted, error } = this.state;
      if (!this.closed && !error && !exhausted && objects.length < 2 * this.size) void this.fill();
    });
    return this.taking;
  }

  private async take(): Promise<void> {
    const { objects, exhausted } = this.state;
    if (this.closed || exhausted || objects.length >= 2 * this.size) return;
    this.store.setState({ loading: true, error: null });
    const unsent = this.waiting.flatMap((s) => (s.verdict ? s.ids : []));
    try {
      const { data = [] } = await http.POST("/projects/{project_id}/objects/next", {
        params: { path: { project_id: this.projectId } },
        body: {
          class_id: this.classId,
          limit: Math.min(Math.max(this.size, 2 * this.size - objects.length), 500),
          side: this.side,
          besides: [...objects.map((o) => o.id), ...unsent],
        },
      });
      for (const { near } of data) new Image().src = near.url; // it is in the cache when it is shown
      const have = new Set(this.state.objects.map((o) => o.id));
      const next = data.filter((o) => !have.has(o.id));
      this.store.setState(({ objects }) => ({
        objects: [...objects, ...next],
        exhausted: next.length === 0,
        loading: false,
      }));
    } catch (error) {
      this.store.setState({ error, loading: false });
    }
  }

  /** Says the same about some objects, or different things about some, as one step for Undo. */
  decide(...sayings: Saying[]): void {
    const ids = new Set(sayings.flatMap((s) => s.ids));
    if (!ids.size) return;
    const { objects } = this.state;
    this.steps.push({
      left: objects.flatMap((object, at) => (ids.has(object.id) ? { at, object } : [])),
    });
    this.waiting.push(...sayings.filter((s) => s.ids.length));
    this.store.setState({ objects: objects.filter((o) => !ids.has(o.id)), canUndo: true });
    this.count();
    void this.send();
    void this.fill();
  }

  /** Brings back what was decided last, and returns where the first of it is. */
  undo(): number | null {
    const step = this.steps.pop();
    if (!step) return null;
    const ids = new Set(step.left.map((l) => l.object.id));
    const before = this.waiting.length;
    this.waiting = this.waiting.filter(
      (s) => s === this.onItsWay || !s.ids.some((i) => ids.has(i)),
    );
    const isKept = before === this.waiting.length || this.onItsWay?.ids.some((i) => ids.has(i));
    if (isKept) this.waiting.push({ ids: [...ids], verdict: null, classId: null });
    const objects = [...this.state.objects];
    for (const { at, object } of step.left) objects.splice(at, 0, object);
    this.store.setState({ objects, canUndo: this.steps.length > 0 });
    this.count();
    void this.send();
    return step.left[0]!.at;
  }

  private count(): void {
    const sending = this.waiting.reduce((sum, s) => sum + (s.verdict ? 1 : -1) * s.ids.length, 0);
    this.store.setState({ sending });
  }

  /** Sends what was said, in the order in which it was said. */
  send(): Promise<void> {
    this.sending ??= this.sendAll().finally(() => {
      this.sending = null;
    });
    return this.sending;
  }

  private async sendAll(): Promise<void> {
    for (let failures = 0; this.waiting[0]; ) {
      const saying = this.waiting[0];
      this.onItsWay = saying;
      try {
        const { data } = await http.POST("/projects/{project_id}/objects/decide", {
          params: { path: { project_id: this.projectId } },
          body: { ids: saying.ids, verdict: saying.verdict, class_id: saying.classId },
          keepalive: saying.ids.length <= KEPT_ALIVE,
        });
        failures = 0;
        this.waiting.shift();
        const { gone, at } = data!;
        const n = (saying.verdict ? 1 : -1) * (saying.ids.length - gone.length);
        this.store.setState(({ decided }) => ({
          unsent: null,
          decided: [...decided, { at: Date.parse(at), n }],
        }));
        this.count();
        if (gone.length && saying.verdict) this.onGone(gone.length);
      } catch (error) {
        this.store.setState({ unsent: error });
        if (!isAway(error)) {
          this.waiting.shift(); // the server will never take it
          this.count();
          continue;
        }
        await new Promise((done) => setTimeout(done, AGAIN[Math.min(failures++, 3)]! * 1000));
      } finally {
        this.onItsWay = null;
      }
    }
  }

  close(): void {
    this.closed = true;
  }
}

/** How many are left: what the server counted, less what was decided since. */
export function leftOf(
  counted: number,
  countedAt: string | null,
  { decided, sending }: Pick<ObjectsState, "decided" | "sending">,
): number {
  const since = countedAt ? Date.parse(countedAt) : 0;
  const later = decided.reduce((sum, d) => sum + (d.at > since ? d.n : 0), 0);
  return Math.max(counted - later - sending, 0);
}
