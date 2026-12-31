/**
 * The tasks on the page and their answers.
 *
 * As in the editor, an answer goes into the journal of the browser at once and leaves it when
 * the server has it. Closing the window therefore loses nothing: the app sends what is in the
 * journal when it starts again, and the tasks come back to the person who has them. A page more
 * than people see is taken ahead, so submitting shows the next items at once.
 */
import { createStore } from "zustand/vanilla";
import { ApiError, http, type Schemas } from "@/api/client";
import { messageOf } from "@/ui";
import { Activity } from "../activity";
import { type Changes, Journal } from "../journal";
import { onceAdded } from "../queue";
import { answersIn, isAsked, missing } from "../required";
import { isSuggestion, type Label, type LabelSchema, newId, type Question } from "../types";
import { gridQuestions } from "./fit";

export type PageTask = Schemas["PageTask"];
type Answer = Extract<Label, { kind: "answer" }>;

export interface Tile {
  readonly task: PageTask;
  readonly version: number;
  /** What the labels started from, for as long as the version is 0. */
  readonly basedOn: string | null;
  /** What the server has. */
  readonly saved: ReadonlyMap<string, Label>;
  readonly labels: ReadonlyMap<string, Label>;
  /** Suggested answers that a person agreed with. */
  readonly checked: ReadonlySet<string>;
  readonly error: string | null;
  /** Somebody else has the task now, so nothing can be saved. */
  readonly lost: boolean;
}

/** What tiles were before a change. */
interface Step {
  readonly before: Map<string, Pick<Tile, "labels" | "checked">>;
  /** What was answered. Agreeing with suggestions can be about all questions. */
  readonly question?: string;
}

export interface GridState {
  tiles: Tile[];
  /** Tasks on their way to the server. */
  sending: number;
  loading: boolean;
  error: unknown;
  /** Nothing is left to take. */
  exhausted: boolean;
  canUndo: boolean;
}

const MOST = 100; // the server gives no more at once
const LOST = "Somebody else has this item now";
const byId = (labels: readonly unknown[]) =>
  new Map((labels as Label[]).map((l) => [l.id, l] as const));

export const answerOf = (tile: Tile, question: string): Answer | undefined => {
  for (const label of tile.labels.values())
    if (label.kind === "answer" && label.class_id === question && !label.data.target) return label;
};

/** A model gave this answer and nobody looked at it yet. */
export const isUnchecked = (tile: Tile, answer: Answer | undefined): boolean =>
  !!answer && isSuggestion(answer) && !tile.checked.has(answer.id);

export const isAskedIn = (tile: Tile, question: Question): boolean =>
  isAsked(question, answersIn(tile.labels));

/** A question with an answer that a person gave or agreed with, or that is not asked here. */
const isAnswered = (tile: Tile, question: Question): boolean => {
  const answer = answerOf(tile, question.id);
  return !isAskedIn(tile, question) || (!!answer && !isUnchecked(tile, answer));
};

/** For how many items a question has its answer. */
export const answeredIn = (tiles: readonly Tile[], question: Question): number =>
  tiles.filter((t) => isAnswered(t, question)).length;

/** The required question that comes after one and still waits for answers on the page. */
export function nextOpen(
  tiles: readonly Tile[],
  questions: readonly Question[],
  after: Question,
): Question | undefined {
  const at = questions.indexOf(after);
  return [...questions.slice(at + 1), ...questions.slice(0, at)].find(
    (q) => q.required && answeredIn(tiles, q) < tiles.length,
  );
}

/** How far the page is: "20 of 20 have “Topic”, “Urgency” is left". */
export function progressIn(
  tiles: readonly Tile[],
  questions: readonly Question[],
  ready: number,
  current: Question,
): string {
  const all = tiles.length;
  const required = questions.filter((q) => q.required);
  const n = (q: Question) => answeredIn(tiles, q);
  const begun = required.filter((q) => tiles.some((t) => isAskedIn(t, q) && isAnswered(t, q)));
  const about = begun.includes(current) ? current : begun.at(-1);
  if (required.length < 2 || ready === all || !about) return `${ready} of ${all} answered`;
  const left = required.filter((q) => q !== about && n(q) < all);
  const rest =
    left.length > 1
      ? `, ${left.length} questions are left`
      : left[0]
        ? `, “${left[0].title}” is left`
        : "";
  return `${n(about)} of ${all} have “${about.title}”${rest}`;
}

/** What the server does not have yet. Agreeing with a suggestion counts too. */
export function changesOf(tile: Tile): Changes {
  const changes: Changes = new Map();
  for (const [id, label] of tile.labels)
    if (tile.saved.get(id) !== label || tile.checked.has(id)) changes.set(id, label);
  for (const id of tile.saved.keys()) if (!tile.labels.has(id)) changes.set(id, null);
  return changes;
}

const journalOf = ({ task }: Tile) => new Journal(task.work_id, task.task_id, "annotate");

export class GridWork {
  readonly store = createStore<GridState>()(() => ({
    tiles: [],
    sending: 0,
    loading: true,
    error: null,
    exhausted: false,
    canUndo: false,
  }));
  private readonly activity = new Activity();
  private readonly questions: Question[];
  private spare: Tile[] = [];
  private readonly sending = new Map<string, Tile>();
  private undoSteps: Step[] = [];
  /** What the last step belongs to. A sweep over many photos is one step. */
  private stroke: string | undefined;
  private taking: Promise<void> | null = null;
  private closed = false;

  constructor(
    private readonly projectId: string,
    private readonly schema: LabelSchema,
    private size: number,
  ) {
    this.questions = gridQuestions(schema);
  }

  get state(): GridState {
    return this.store.getState();
  }

  // --- Taking tasks ------------------------------------------------------------------------

  /** Fills the page and keeps another one ready. */
  fill(): Promise<void> {
    this.taking ??= this.take().finally(() => {
      this.taking = null;
    });
    return this.taking;
  }

  private async take(): Promise<void> {
    const { tiles } = this.state;
    const known = tiles.length + this.spare.length + this.sending.size;
    const wanted = 2 * this.size - tiles.length - this.spare.length;
    if (wanted <= 0) return this.place();
    this.store.setState({ loading: true, error: null });
    try {
      // The server starts with what this person already has.
      const { data } = await onceAdded(
        () =>
          http.POST("/projects/{project_id}/next-page", {
            params: { path: { project_id: this.projectId } },
            body: { limit: Math.min(MOST, known + wanted) },
          }),
        () => !this.closed,
      );
      const seen = new Set([
        ...this.state.tiles.map((t) => t.task.task_id),
        ...this.spare.map((t) => t.task.task_id),
        ...this.sending.keys(),
      ]);
      const fresh = await Promise.all(
        data!.filter((t) => !seen.has(t.task_id)).map((task) => this.open(task)),
      );
      if (this.closed) return void this.giveBack(fresh);
      this.spare.push(...fresh);
      for (const { task } of fresh) {
        const source = task.thumb_url ?? (task.preview === null ? task.url : null);
        if (source) new Image().src = source;
      }
      this.store.setState({
        loading: false,
        exhausted: data!.length < Math.min(MOST, known + wanted),
      });
      this.place();
    } catch (error) {
      this.store.setState({ loading: false, error });
    }
  }

  private async open(task: PageTask): Promise<Tile> {
    const saved = byId(task.annotations);
    const tile: Tile = {
      task,
      version: task.version,
      basedOn: task.based_on,
      saved,
      labels: saved,
      checked: new Set(),
      error: null,
      lost: false,
    };
    const { changes: kept } = await journalOf(tile).read();
    if (!kept.size) return tile;
    const labels = new Map(saved);
    const checked = new Set<string>();
    for (const [id, label] of kept) {
      if (!label) labels.delete(id);
      else {
        labels.set(id, label);
        checked.add(id);
      }
    }
    return { ...tile, labels, checked };
  }

  /** Moves tasks that were taken ahead to where there is room. */
  private place(): void {
    const { tiles } = this.state;
    const room = this.size - tiles.length;
    if (room > 0 && this.spare.length)
      this.store.setState({ tiles: [...tiles, ...this.spare.splice(0, room)] });
  }

  /** Puts tasks at the front. Untouched ones make room and wait for their turn. */
  private putBack(back: Tile[]): void {
    const tiles = [...back, ...this.state.tiles];
    let excess = tiles.length - this.size;
    const waiting: Tile[] = [];
    for (let i = tiles.length - 1; i >= back.length && excess > 0; i--) {
      if (changesOf(tiles[i]!).size) continue;
      waiting.unshift(...tiles.splice(i, 1));
      excess--;
    }
    this.spare.unshift(...waiting);
    this.store.setState({ tiles });
  }

  resize(size: number): void {
    this.size = size;
    const { tiles } = this.state;
    this.spare.unshift(...tiles.slice(size));
    if (tiles.length > size) this.store.setState({ tiles: tiles.slice(0, size) });
    this.place();
    // What is on its way was asked for a page of the size before.
    void this.taking?.then(() => (this.closed ? undefined : this.fill()));
    void this.fill();
  }

  // --- Answering ---------------------------------------------------------------------------

  private edit(
    ids: Iterable<string>,
    change: (tile: Tile) => Partial<Pick<Tile, "labels" | "checked">> | null,
    question?: string,
    stroke?: string,
  ): void {
    const wanted = new Set(ids);
    const before: Step["before"] = new Map();
    const tiles = this.state.tiles.map((tile) => {
      const part = wanted.has(tile.task.task_id) && !tile.lost ? change(tile) : null;
      if (!part) return tile;
      before.set(tile.task.task_id, { labels: tile.labels, checked: tile.checked });
      const next = { ...tile, ...part, error: null };
      void journalOf(next).write(changesOf(next));
      return next;
    });
    if (!before.size) return;
    if (stroke && stroke === this.stroke) {
      const whole = this.undoSteps.at(-1)!.before;
      for (const [id, tile] of before) if (!whole.has(id)) whole.set(id, tile);
    } else this.undoSteps.push({ before, question });
    this.stroke = stroke;
    this.store.setState({ tiles, canUndo: true });
  }

  /**
   * Answers a question for several items. null takes the answer away.
   *
   * @param stroke Answers with the same one are taken back together.
   */
  answer(ids: Iterable<string>, question: Question, value: unknown, stroke?: string): void {
    const change = (tile: Tile) => {
      if (!isAskedIn(tile, question)) return null;
      const existing = answerOf(tile, question.id);
      const labels = new Map(tile.labels);
      if (value === null) {
        if (!existing) return null;
        labels.delete(existing.id);
        return { labels };
      }
      if (existing && JSON.stringify(existing.data.value) === JSON.stringify(value)) {
        return isUnchecked(tile, existing)
          ? { checked: new Set(tile.checked).add(existing.id) }
          : null;
      }
      const label: Answer = existing
        ? { ...existing, data: { value }, edited: existing.source !== "human" }
        : {
            id: newId(),
            class_id: question.id,
            kind: "answer",
            data: { value },
            attributes: {},
            source: "human",
            confidence: null,
            edited: false,
          };
      labels.set(label.id, label);
      return { labels };
    };
    this.edit(ids, change, question.id, stroke);
  }

  /** Agrees with all suggested answers on the page that nobody looked at. */
  acceptSuggestions(): void {
    this.edit(
      this.state.tiles.map((t) => t.task.task_id),
      (tile) => {
        const open = this.questions
          .map((q) => answerOf(tile, q.id))
          .filter((a): a is Answer => isUnchecked(tile, a));
        return open.length
          ? { checked: new Set([...tile.checked, ...open.map((a) => a.id)]) }
          : null;
      },
    );
  }

  /** @returns Where that was: the first tile that changed, and the question, if it was one. */
  undo(): { index: number; question?: string } | null {
    this.stroke = undefined;
    const step = this.undoSteps.pop();
    if (!step) return null;
    const tiles = this.state.tiles.map((tile) => {
      const before = step.before.get(tile.task.task_id);
      if (!before) return tile;
      const next = { ...tile, ...before };
      void journalOf(next).write(changesOf(next));
      return next;
    });
    this.store.setState({ tiles, canUndo: this.undoSteps.length > 0 });
    const index = tiles.findIndex((tile) => step.before.has(tile.task.task_id));
    return index < 0 ? null : { index, question: step.question };
  }

  // --- Submitting --------------------------------------------------------------------------

  isReady = (tile: Tile): boolean => {
    if (tile.lost) return false;
    const answers = this.questions
      .filter((q) => isAskedIn(tile, q))
      .map((q) => answerOf(tile, q.id))
      .filter((a) => !!a);
    return (
      answers.length > 0 &&
      !answers.some((a) => isUnchecked(tile, a)) &&
      missing(this.schema, null, tile.labels).length === 0
    );
  };

  /**
   * Sends what is answered and puts new items in its place. What cannot be submitted comes back
   * to the front of the page with the reason.
   *
   * @returns The tasks the server took.
   */
  async submit(): Promise<Tile[]> {
    const ready = this.state.tiles.filter(this.isReady);
    if (!ready.length) return [];
    for (const tile of ready) this.sending.set(tile.task.task_id, tile);
    this.undoSteps = [];
    this.stroke = undefined;
    const tiles = this.state.tiles.flatMap((tile) =>
      this.sending.has(tile.task.task_id) ? this.spare.splice(0, 1) : [tile],
    );
    this.store.setState({ tiles, sending: this.sending.size, canUndo: false });

    const done: Tile[] = [];
    const back: Tile[] = [];
    const finish = (tile: Tile) => {
      void journalOf(tile).write(new Map());
      done.push(tile);
    };
    const ms = this.activity.take();
    try {
      const results = await this.send(ready, ms);
      const again: Tile[] = [];
      for (const tile of ready) {
        const failed = failureOf(results.get(tile.task.task_id));
        if (!failed) finish(tile);
        else {
          const known = await this.look(tile, failed);
          if (known === "done") finish(tile);
          else if (known.version !== tile.version && !known.lost) again.push(known);
          else back.push(known);
        }
      }
      // Saved from another window, or from the journal, in the meantime.
      if (again.length) {
        const results = await this.send(again, 0);
        for (const tile of again) {
          const failed = failureOf(results.get(tile.task.task_id));
          if (failed) back.push({ ...tile, error: failed });
          else finish(tile);
        }
      }
    } catch (error) {
      this.activity.give(ms);
      const kept = new Set([...done, ...back].map((t) => t.task.task_id));
      for (const tile of ready)
        if (!kept.has(tile.task.task_id)) back.push({ ...tile, error: messageOf(error) });
    }
    for (const tile of ready) this.sending.delete(tile.task.task_id);
    this.store.setState({ sending: this.sending.size });
    this.putBack(back);
    if (!this.closed) void this.fill();
    return done;
  }

  private async send(tiles: Tile[], ms: number) {
    const { data } = await http.POST("/projects/{project_id}/answers", {
      params: { path: { project_id: this.projectId } },
      body: {
        tasks: tiles.map((tile) => ({
          task_id: tile.task.task_id,
          base_version: tile.version,
          based_on: tile.basedOn,
          ...written(changesOf(tile)),
        })),
        active_ms: ms,
      },
    });
    return new Map(data!.map((r) => [r.task_id, r]));
  }

  /** Asks the server where a task stands that it did not take. */
  private async look(tile: Tile, reason: string): Promise<Tile | "done"> {
    try {
      const { data } = await http.GET("/tasks/{task_id}", {
        params: { path: { task_id: tile.task.task_id }, query: { stage: "annotate" } },
      });
      const { work, annotations, others } = data!;
      const mine = work?.state ?? others.find((o) => o.assignment_id === tile.task.work_id)?.state;
      if (mine === "submitted") return "done"; // the answer of the server got lost on its way
      const open = !!work && ["active", "assigned", "returned"].includes(work.state);
      return {
        ...tile,
        error: open ? reason : LOST,
        lost: !open,
        version: work?.version ?? tile.version,
        basedOn: work ? work.based_on : tile.basedOn,
        saved: open ? byId(annotations) : tile.saved,
      };
    } catch (error) {
      const gone = error instanceof ApiError && error.status === 404;
      return { ...tile, error: gone ? LOST : reason, lost: gone };
    }
  }

  /** Takes finished tasks back to the front of the page, to change them. */
  async takeBack(tiles: Tile[]): Promise<unknown[]> {
    const failed: unknown[] = [];
    const found = await Promise.all(
      tiles.map(async (tile): Promise<Tile[]> => {
        try {
          const { data } = await http.POST("/tasks/{task_id}/take-back", {
            params: { path: { task_id: tile.task.task_id } },
            body: { stage: "annotate" },
          });
          const saved = byId(data!.annotations);
          const checked = new Set(saved.keys());
          const { version, based_on: basedOn } = data!.work!;
          return [{ ...tile, version, basedOn, saved, labels: saved, checked }];
        } catch (error) {
          failed.push(error);
          return [];
        }
      }),
    );
    this.putBack(found.flat());
    return failed;
  }

  /** Takes a task off the page that somebody else has now. */
  dismiss(id: string): void {
    const tile = this.state.tiles.find((t) => t.task.task_id === id);
    if (!tile?.lost) return;
    void journalOf(tile).write(new Map());
    this.store.setState({ tiles: this.state.tiles.filter((t) => t !== tile) });
    this.place();
  }

  // --- Leaving -----------------------------------------------------------------------------

  /** Saves answers that were not submitted, and gives the other tasks back. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.activity.stop();
    await this.giveBack([...this.state.tiles, ...this.spare]);
  }

  private async giveBack(tiles: Tile[]): Promise<void> {
    await Promise.all(
      tiles.map(async (tile) => {
        const params = { path: { task_id: tile.task.task_id } };
        const changes = changesOf(tile);
        try {
          if (tile.lost) return;
          if (changes.size) {
            await http.PUT("/tasks/{task_id}/annotations", {
              params,
              body: {
                stage: "annotate",
                base_version: tile.version,
                based_on: tile.basedOn,
                active_ms: 0,
                ...written(changes),
              },
              keepalive: true,
            });
            await journalOf(tile).write(new Map());
          } else if (tile.task.state === "active" && tile.version === 0) {
            const body = { stage: "annotate" } as const;
            await http.POST("/tasks/{task_id}/release", { params, body, keepalive: true });
          }
        } catch {
          // Answers stay in the journal, and a reservation ends by itself.
        }
      }),
    );
  }
}

/** Changes the way the server takes them. */
function written(changes: Changes) {
  const upserts = [];
  const deletes = [];
  for (const [id, label] of changes) {
    if (!label) deletes.push(id);
    else {
      const { edited: _, ...rest } = label;
      upserts.push(rest as unknown as { data: Record<string, unknown> } & typeof rest);
    }
  }
  return { upserts, deletes };
}

/** Why the server did not finish a task; null when it did. */
function failureOf(result: Schemas["AnswerResult"] | undefined): string | null {
  if (!result) return "The server did not say what happened to this one";
  return result.error ?? result.problems?.[0]?.message ?? null;
}
