/**
 * One opened task: its labels, undo, and saving.
 *
 * Nothing people do may be lost, so a change goes three ways at once: into the state that the
 * screen shows, into a journal in the browser, and, a moment later, to the server. The save
 * state on screen is always the truth. When another window saved in between, the session loads
 * the newest labels, puts its own changes on top, and saves again.
 *
 * Editors change labels only through `change` and the shorthands below it. One call is one step
 * to undo. While something is being dragged, draw it yourself and call `change` at the end.
 */
import { createStore } from "zustand/vanilla";
import { ApiError, http, isAway } from "@/api/client";
import { Activity } from "./activity";
import { whoMade } from "./authors";
import { type Changes, type Finish, Journal } from "./journal";
import type { Start } from "./panels/votes";
import { hasClass, key, missing, outdated } from "./required";
import type { Review } from "./review/review";
import { bridges, closing, joining, type Link, sameLinks, thingsIn } from "./same";
import { contentOf } from "./turns";
import {
  isSuggestion,
  isTrack,
  type Keyframe,
  type Kind,
  type Label,
  type LabelProblem,
  type Labels,
  newId,
  type RelationType,
  type Stage,
  type Submitted,
  type Track,
  type Turn,
  type Workspace,
} from "./types";

export type SaveState =
  | "saved"
  | "unsaved" // will be saved in a moment
  | "saving"
  | "offline" // the server cannot be reached; tries again by itself
  | "refused" // the server does not accept something; see saveError
  | "lost"; // the task belongs to somebody else now

export interface EditorState {
  workspace: Workspace;
  labels: Labels;
  /** Nothing can be changed: somebody is only looking, or the work is finished. */
  readOnly: boolean;
  selected: ReadonlySet<string>;
  hovered: string | null;
  /** The class that new labels get. Among several for words there is none before somebody chose. */
  activeClass: string | null;
  /** The heading somebody opened in the list of classes; null is the one of the active class. */
  openGroup: string | null;
  /** A tool that makes labels is active, so choosing a class is meant for the next one. */
  drawing: boolean;
  /** Labels are gone through one by one, and digits set their attributes. See OneByOne.tsx. */
  oneByOne: boolean;
  /** The digits answer the questions beside the classes, and do not choose a class. */
  answering: boolean;
  /** Ids of labels and of classes that are not drawn. */
  hidden: ReadonlySet<string>;
  /** What one person marked and a reviewer has not looked at yet, or null without such a review. */
  unchecked: ReadonlySet<string> | null;
  /** The label that gets linked to the next one somebody selects. */
  linking: string | null;
  /** What selecting labels does, see LinkMode. null is nothing but selecting them. */
  linkMode: LinkMode | null;
  /** Two labels that several relations could join, or none. People choose, see Relations.tsx. */
  asking: { source: string; target: string } | null;
  /** Whose labels are seen on top of the current ones: the id of an assignment. */
  comparing: string | null;
  /** What is drawn on top of them: these, or what people said otherwise, see review/review.ts. */
  ghosts: readonly Label[];
  /** Whose they are, in words. */
  ghostsOf: string;
  /** What stands at a label or a ghost in place of its class. */
  tags: ReadonlyMap<string, string>;
  canUndo: boolean;
  canRedo: boolean;
  save: SaveState;
  saveError: ApiError | null;
  /** What the server did not accept. See useProblems for everything that is left to fix. */
  problems: LabelProblem[];
  /** Somebody tried to submit, so from now on what is missing is marked. */
  attempted: boolean;
  /** Goes up whenever submitting shows what is missing, so the screen can go there. */
  reminded: number;
  /** The answer that a step back or forward has just changed. The keys go to its question. */
  stepped: { key: string } | null;
  /** Another window changed this task at the same time. What both did is here now. */
  joined: boolean;
}

/**
 * once: the next label is linked to the one that is selected. pairs: two labels at a time, one pair
 * after the other. same: every label is another mention of the same thing.
 */
export type LinkMode = "once" | "pairs" | "same";

/** What `change` hands out to read and write labels. */
export interface Draft {
  get(id: string): Label | undefined;
  /** A suggestion that a person changes counts as checked, but not when a model goes on with it. */
  put(label: Label, byModel?: boolean): void;
  remove(id: string): void;
}

export type Step = Map<string, { before: Label | null; after: Label | null }>;
type NewLabel = Pick<Label, "class_id" | "kind" | "data"> &
  Partial<Pick<Label, "attributes" | "source" | "confidence" | "id">>;

const QUIET = 800; // saves this long after the last change ...
const LATEST = 4_000; // ... but no later than this after the first
const AT_ONCE = 10_000; // labels in one request. A day of an ECG has ten times as many beats
const MERGE = 1_200; // changes of the same kind this close together are one step to undo
const HEARTBEAT = 60_000;
const SEEN = 1_200; // who has a task open for so long has started it
const KEEP_RESERVED = 4 * 60_000;
const LOOKED = 10_000; // where somebody looked is saved this long after, unless a label comes first
const RETRY = [2_000, 4_000, 8_000, 15_000, 30_000];
const MOST_STEPS = 500;
const UUID = /[0-9a-f]{8}-[0-9a-f-]{27}/i;

const by = (labels: Iterable<Label>): Map<string, Label> =>
  new Map(Array.from(labels, (l) => [l.id, l]));

const LONG = 12; // keyframes, from which on a track is saved in parts

/**
 * What changed in a long track, by comparing the keyframes that are other objects than before.
 * Null when the whole label has to be sent.
 */
function trackChange(
  before: Label | undefined,
  now: Label,
): { keyframes: Keyframe[]; gone: number[] } | null {
  if (!before || !isTrack(before.data) || !isTrack(now.data)) return null;
  if (before.class_id !== now.class_id || before.kind !== now.kind) return null;
  if (before.source !== now.source || now.data.keyframes.length < LONG) return null;
  const old = new Map(before.data.keyframes.map((k) => [k.frame, k]));
  const keyframes = now.data.keyframes.filter((k) => {
    const was = old.get(k.frame);
    old.delete(k.frame);
    return was !== k && !(was?.hidden && k.hidden && was.shape === k.shape);
  });
  return { keyframes, gone: [...old.keys()] };
}

export class EditorSession {
  readonly store;
  readonly stage: Stage;
  readonly activity = new Activity();
  /**
   * Told when somebody chooses a class for new labels, to get a fitting tool ready. `isGiven`
   * when the selected labels got it as well.
   */
  onPickClass: ((classId: string, isGiven?: boolean) => void) | null = null;
  /** Whether what is selected can get a class. An editor can have two sorts of labels. */
  suits: (classId: string) => boolean = () => true;
  /** While something is being drawn, undo takes back its last point. True when it did. */
  beforeUndo: (() => boolean) | null = null;
  /**
   * Lets a tool keep what is almost a label before the task is finished, or ask about something.
   * With problems nothing is submitted.
   */
  beforeSubmit: (() => Promise<LabelProblem[] | undefined> | undefined) | null = null;
  /** Returns what is on the screen: the file with its labels, as large as it is seen now. */
  picture: (() => Promise<Blob>) | null = null;
  /** Leads a reviewer through what several people said differently. */
  review: Review | null = null;
  /** Hears of every step that somebody makes, and not of steps back and forward. */
  onStep: ((step: Step) => void) | null = null;
  /** Labels change because somebody takes a step back or forward, and nothing follows from that. */
  replaying = false;
  /** Labels change because of `goOn`, and nobody did anything. */
  goingOn = false;
  /** The next task follows at once, so the screen stays as it is until that one is there. */
  goesOn = false;

  private version: number;
  /** What the labels started from, because newer suggestions can come while they are open. */
  private basedOn: string | null;
  /** The labels as the server has them in this version. */
  private saved: Map<string, Label>;
  private readonly journal: Journal | null;
  /** Changes the server does not have, including those on their way to it. */
  private readonly pending: Changes = new Map();
  /** Labels the server refused. They stay on screen and are sent again once changed. */
  private readonly refused = new Map<string, Label>();
  private undoSteps: Step[] = [];
  private redoSteps: Step[] = [];
  private lastMerge: { key: string; at: number } | null = null;
  /** Labels made since something was selected. */
  private readonly added = new Set<string>();
  /** Selected, but nobody asked for it: see isDone. */
  private done: ReadonlySet<string> = new Set();
  /** What was just drawn when somebody put the tool down, to correct it. */
  private corrected: ReadonlySet<string> | null = null;
  /** Labels lie on top of each other in this order, also after deleting and undoing. */
  private readonly ranks = new Map<string, number>();

  /** Where somebody looked closely, when the server does not know it yet. */
  private looked: string | null = null;
  private flushing: Promise<boolean> | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private firstChange = 0;
  private failures = 0;
  private lastSave = Date.now();
  private readonly heartbeat: ReturnType<typeof setInterval>;
  private readonly seen: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  /** Sent, accepted or skipped: nothing changes anymore, whatever the screen still shows. */
  private finished = false;
  /** Finished without a connection. It is kept in the journal until the server knows. */
  private kept: Finish | null = null;
  /** Called when the task is left, to take away what was said about it. */
  readonly onClose = new Set<() => void>();

  /**
   * @param shown Whose finished labels the workspace has, when somebody chose them to look at.
   * @param trial Nothing is saved and there is no task behind it: for trying a label schema.
   */
  constructor(
    workspace: Workspace,
    readonly shown: string | null = null,
    readonly trial = false,
  ) {
    const { work, label_schema: schema } = workspace;
    this.stage = work?.stage ?? "annotate";
    this.version = work?.version ?? 0;
    this.basedOn = work?.based_on ?? null;
    this.saved = by(workspace.annotations as Label[]);
    this.journal = work ? new Journal(work.id, workspace.task.id, this.stage) : null;
    const readOnly = !trial && !isOpen(work);
    // People select words without a look at the class, which would be wrong most of the time.
    const [first, second] = schema.classes?.filter((c) => c.kinds.length) ?? [];
    const waits = second && first?.kinds.includes("span");
    this.store = createStore<EditorState>()(() => ({
      workspace,
      labels: this.ordered(by(workspace.annotations as Label[])),
      readOnly,
      selected: new Set(),
      hovered: null,
      activeClass: (!waits && first?.id) || null,
      openGroup: null,
      drawing: false,
      oneByOne: false,
      answering: false,
      hidden: new Set(),
      unchecked: null,
      linking: null,
      linkMode: null,
      asking: null,
      comparing: null,
      ghosts: [],
      ghostsOf: "",
      tags: new Map(),
      canUndo: false,
      canRedo: false,
      save: "saved",
      saveError: null,
      problems: [],
      attempted: false,
      reminded: 0,
      stepped: null,
      joined: false,
    }));
    this.heartbeat = setInterval(this.stayReserved, HEARTBEAT);
    if (!readOnly && !trial) {
      // The server cannot know, because this task may have been taken while the one before was open.
      if (!work?.version && !work?.active_ms)
        this.seen = setTimeout(() => this.version || this.sendTime(), SEEN);
      open.add(this);
      window.addEventListener("online", this.retryNow);
      window.addEventListener("focus", this.retryNow);
      window.addEventListener("beforeunload", this.warn);
      document.addEventListener("visibilitychange", this.leaving);
    }
  }

  get state(): EditorState {
    return this.store.getState();
  }

  private set(part: Partial<EditorState>): void {
    this.store.setState(part);
  }

  private ordered(labels: Labels): Labels {
    for (const id of labels.keys()) if (!this.ranks.has(id)) this.ranks.set(id, this.ranks.size);
    return new Map([...labels].sort(([a], [b]) => this.ranks.get(a)! - this.ranks.get(b)!));
  }

  /** Puts changes back that never reached the server. Returns how many there were. */
  async restore(): Promise<number> {
    if (this.state.readOnly || !this.journal) return 0;
    const { changes: kept } = await this.journal.read();
    const labels = new Map(this.state.labels);
    let restored = 0;
    for (const [id, label] of kept) {
      const now = labels.get(id);
      const same = label ? isSame(now, label) && now!.edited >= label.edited : !now;
      if (same || this.pending.has(id)) continue;
      if (label) labels.set(id, label);
      else labels.delete(id);
      this.pending.set(id, label);
      restored += 1;
    }
    if (restored) {
      this.show(this.ordered(labels));
      this.changed();
    } else if (kept.size && !this.pending.size) {
      this.write();
    }
    return restored;
  }

  // --- Changing labels -----------------------------------------------------------------------

  /**
   * Changes labels in one step.
   *
   * @param merge Changes in quick succession with the same key become one step to undo, such as
   *   typing in a field or nudging a box with the arrow keys.
   */
  change(edit: (draft: Draft) => void, merge?: string): void {
    if (this.state.readOnly || this.finished) return;
    const labels = new Map(this.state.labels);
    const step: Step = new Map();
    let reorder = false;
    const note = (id: string, after: Label | null) => {
      const before = step.has(id) ? step.get(id)!.before : (this.state.labels.get(id) ?? null);
      if (before || after) step.set(id, { before, after });
      else step.delete(id); // it came and went within this step
    };
    const put = (label: Label, byModel = false) => {
      const before = labels.get(label.id);
      const edited =
        label.edited ||
        (!byModel && label.source !== "human" && !!before && isChecked(before, label));
      const full = edited === label.edited ? label : { ...label, edited };
      if (!before) {
        reorder ||= this.ranks.has(label.id);
        if (!reorder) this.ranks.set(label.id, this.ranks.size);
      }
      labels.set(label.id, full);
      note(label.id, full);
    };
    edit({
      get: (id) => labels.get(id),
      put,
      remove: (id) => {
        if (!labels.delete(id)) return;
        note(id, null);
        // The other mentions of a thing still belong together, and an order has no gap.
        const schema = this.state.workspace.label_schema;
        for (const link of [...bridges(labels, schema, id), ...closing(labels, schema, id)])
          put(link);
        // A relation without one of its ends means nothing.
        for (const other of [...labels.values()]) {
          if (other.kind === "relation" && (other.data.source === id || other.data.target === id)) {
            labels.delete(other.id);
            note(other.id, null);
          }
        }
      },
    });
    if (step.size === 0) return;

    const now = Date.now();
    const previous = this.undoSteps.at(-1);
    if (merge && previous && this.lastMerge?.key === merge && now - this.lastMerge.at < MERGE) {
      for (const [id, { before, after }] of step) {
        previous.set(id, { before: previous.has(id) ? previous.get(id)!.before : before, after });
      }
    } else {
      this.undoSteps.push(step);
      if (this.undoSteps.length > MOST_STEPS) this.undoSteps.shift();
    }
    this.lastMerge = merge ? { key: merge, at: now } : null;
    this.redoSteps = [];
    this.show(reorder ? this.ordered(labels) : labels);
    for (const [id, { after }] of step) this.pending.set(id, after);
    this.changed();
    this.onStep?.(step);
  }

  /**
   * Goes on with what the last step of each label began, such as following an object. It is no step
   * of its own: a step back takes it away with that one, and a step forward brings it again.
   */
  goOn(labels: Iterable<Label>): void {
    if (this.state.readOnly || this.finished) return;
    const all = new Map(this.state.labels);
    for (const label of labels) {
      const { id } = label;
      const done = this.undoSteps.findLast((step) => step.has(id))?.get(id);
      if (done) done.after = label;
      const undone = this.redoSteps.findLast((step) => step.has(id))?.get(id);
      if (undone) undone.before = label;
      all.set(id, label);
      this.pending.set(id, label);
    }
    this.goingOn = true;
    this.show(all);
    this.goingOn = false;
    this.changed();
  }

  /** What follows from the last change by itself, such as slices around a corrected one. */
  amend(change: () => void): void {
    const undone = this.undoSteps.length;
    change();
    const [before, step] = this.undoSteps.slice(-2);
    if (!before || !step || this.undoSteps.length !== undone + 1) return;
    this.undoSteps.pop();
    for (const [id, { before: was, after }] of step)
      before.set(id, { before: before.has(id) ? before.get(id)!.before : was, after });
  }

  /** Adds a label and returns its id. */
  add(label: NewLabel, merge?: string): string {
    const id = label.id ?? newId();
    const full = { attributes: {}, source: "human", confidence: null, edited: false, ...label, id };
    this.change((draft) => draft.put(full as Label), merge);
    this.added.add(id);
    return id;
  }

  /** Replaces parts of a label. */
  update(
    id: string,
    part: Partial<Pick<Label, "class_id" | "data" | "attributes" | "kind">>,
    merge?: string,
  ): void {
    this.change((draft) => {
      const label = draft.get(id);
      if (label) draft.put({ ...label, ...part } as Label);
    }, merge);
  }

  /** Somebody reviews what one person marked: each label with a place waits for a look. */
  lookThrough(): void {
    const marked = [...this.state.labels.values()].filter(hasClass);
    if (marked.length) this.set({ unchecked: new Set(marked.map((l) => l.id)) });
  }

  /** Whether somebody still has to say that a label is right: a suggestion, or one in review. */
  isToCheck(label: Label): boolean {
    return isSuggestion(label) || !!this.state.unchecked?.has(label.id);
  }

  /** Marks labels as right the way they are, so they no longer count as "to check". */
  confirm(ids: Iterable<string>): void {
    const right = new Set(ids);
    this.change((draft) => {
      for (const id of right) {
        const label = draft.get(id);
        if (label && isSuggestion(label)) draft.put({ ...label, edited: true });
      }
    });
    const { unchecked } = this.state;
    if (unchecked) this.set({ unchecked: new Set([...unchecked].filter((id) => !right.has(id))) });
  }

  /** Who suggested a label, when that is known: a model, an assistant or a file. */
  suggestedBy(id: string | undefined): string | null {
    const { suggested_by: name, annotations } = this.state.workspace;
    // Another model can have been asked since the task was opened.
    return (annotations.some((a) => a.id === id && a.source === "model") && name) || null;
  }

  /** Deletes labels, and the relations that point to them. */
  remove(ids: Iterable<string>): void {
    this.change((draft) => {
      for (const id of [...ids]) draft.remove(id);
    });
  }

  /** The answer to a question about the whole item, or about a part of it such as "responses/a". */
  answerTo(question: string, target?: string): LabelAnswer | undefined {
    for (const label of this.state.labels.values()) {
      if (
        label.kind === "answer" &&
        label.class_id === question &&
        (label.data.target ?? undefined) === target
      ) {
        return label;
      }
    }
  }

  /**
   * Answers a question. An empty value takes the answer away. null is an answer that was chosen
   * already and now chosen again: that takes it away too, but it confirms what a model suggested.
   * @param merge As in `change`. An answer in words has one of its own.
   */
  answer(question: string, value: unknown, target?: string, merge?: string): void {
    merge ??= typeof value === "string" ? `answer:${question}:${target}` : undefined;
    const existing = this.answerTo(question, target);
    const isOpen = existing && isSuggestion(existing);
    const again = value === null || JSON.stringify(value) === JSON.stringify(existing?.data.value);
    if (isOpen && again) this.confirm([existing.id]);
    else if (value == null || value === "" || (Array.isArray(value) && !value.length)) {
      if (existing) this.remove([existing.id]);
    } else if (existing) {
      // A model's reason does not explain another answer than its own. Where nobody is asked for
      // a reason, there is only that of a model.
      const { note, ...data } = existing.data;
      const kept = isOpen || !note || !this.asksWhy(question) ? data : { ...data, note };
      this.update(existing.id, { data: { ...kept, value } }, merge);
    } else {
      this.add(
        { class_id: question, kind: "answer", data: { value, ...(target && { target }) } },
        merge,
      );
    }
  }

  /** Gives several answers about parts, as one step to undo. What a model said is right then. */
  answerAll(answers: { question: string; target: string; value: unknown }[]): void {
    this.change((draft) => {
      for (const { question, target, value } of answers) {
        const given = this.answerTo(question, target);
        if (given) {
          const data = given.data.value === value ? given.data : { value, target };
          draft.put({ ...given, data, edited: given.source !== "human" });
          continue;
        }
        const id = newId();
        this.added.add(id);
        draft.put({
          id,
          class_id: question,
          kind: "answer",
          data: { value, target },
          attributes: {},
          source: "human",
          confidence: null,
          edited: false,
        } as Label);
      }
    });
  }

  private asksWhy(question: string): boolean {
    const { questions } = this.state.workspace.label_schema;
    return !!questions?.find((q) => q.id === question)?.explain;
  }

  /** The reason for an answer. */
  explain(question: string, note: string, target?: string): void {
    const existing = this.answerTo(question, target);
    if (!existing) return;
    const { note: _, ...data } = existing.data;
    this.update(
      existing.id,
      { data: note ? { ...data, note } : data },
      `note:${question}:${target}`,
    );
  }

  /** Begins with these answers, and with more that nobody has decided yet: there is no step back. */
  startWith(answers: Start[], more?: () => void): void {
    for (const { question, value, target, note } of answers) {
      const existing = this.answerTo(question, target);
      if (existing) this.remove([existing.id]);
      if (value === null) continue;
      this.answer(question, value, target);
      if (note) this.explain(question, note, target);
    }
    more?.();
    this.undoSteps = [];
    this.lastMerge = null;
    this.set({ canUndo: false, selected: new Set() });
  }

  setComments(comments: Workspace["comments"]): void {
    this.set({ workspace: { ...this.state.workspace, comments } });
  }

  /** The conversation went on, or changed, on the server. See talk/talk.ts. */
  setTurns(turns: Turn[]): void {
    this.set({ workspace: { ...this.state.workspace, turns } });
  }

  /** Forgets labels that the server has deleted by itself, so that no step back brings them again. */
  forget(isGone: (label: Label) => boolean): void {
    const labels = new Map(this.state.labels);
    for (const [id, label] of labels) if (isGone(label)) labels.delete(id);
    const drop = (entries: Map<string, unknown>) => {
      for (const id of [...entries.keys()]) {
        const label = this.state.labels.get(id) ?? this.saved.get(id);
        if (label && isGone(label)) entries.delete(id);
      }
    };
    for (const step of [...this.undoSteps, ...this.redoSteps])
      for (const [id, { before, after }] of step)
        if ([before, after].some((l) => l && isGone(l))) step.delete(id);
    this.undoSteps = this.undoSteps.filter((s) => s.size);
    this.redoSteps = this.redoSteps.filter((s) => s.size);
    for (const entries of [this.pending, this.refused, this.saved]) drop(entries);
    this.write();
    this.show(labels);
  }

  undo(): void {
    if (this.beforeUndo?.()) return;
    this.replay(this.undoSteps, this.redoSteps, "before");
  }

  redo(): void {
    this.replay(this.redoSteps, this.undoSteps, "after");
  }

  private replay(from: Step[], to: Step[], side: "before" | "after"): void {
    const step = this.state.readOnly || this.finished ? undefined : from.pop();
    if (!step) return;
    this.replaying = true;
    to.push(step);
    this.lastMerge = null;
    const labels = new Map(this.state.labels);
    let reorder = false;
    for (const [id, change] of step) {
      const label = change[side];
      reorder ||= label !== null && !labels.has(id);
      if (label) labels.set(id, label);
      else labels.delete(id);
      this.pending.set(id, label);
    }
    this.show(reorder ? this.ordered(labels) : labels);
    this.replaying = false;
    const answer = [...step.values()].map((c) => c.before ?? c.after).find(isAnswer);
    if (answer) this.set({ stepped: { key: key(answer.class_id, answer.data.target) } });
    this.changed();
  }

  /** Shows labels, and forgets selections of labels that are gone. */
  private show(labels: Labels): void {
    const { selected, hovered } = this.state;
    const kept = [...selected].filter((id) => labels.has(id));
    this.set({
      labels,
      selected: kept.length === selected.size ? selected : new Set(kept),
      hovered: hovered && labels.has(hovered) ? hovered : null,
      canUndo: this.undoSteps.length > 0,
      canRedo: this.redoSteps.length > 0,
    });
  }

  /** The name of a class, or of what the label schema had once: see FormerPart in tasks.py. */
  nameOf(id: string): string {
    const { label_schema: schema, former_parts: former } = this.state.workspace;
    return [...(schema.classes ?? []), ...former].find((x) => x.id === id)?.name ?? id;
  }

  // --- What is on screen ---------------------------------------------------------------------

  select(given: Iterable<string>, mode: "replace" | "toggle" | "add" = "replace"): void {
    const ids = [...given]; // some can be read only once
    // Whatever makes a label selects it first. After that, people do.
    this.done = new Set(ids.filter((id) => this.added.has(id)));
    this.added.clear();
    const next = new Set(mode === "replace" ? [] : this.state.selected);
    for (const id of ids) {
      if (mode === "toggle" && next.has(id)) next.delete(id);
      else next.add(id);
    }
    const { linking, linkMode } = this.state;
    const [target, more] = ids.filter((id) => id !== linking);
    if (linkMode && target && !more) return this.selectToLink(target, mode === "toggle");
    // Going to the label that is being linked goes on with it.
    if (linking && !target && ids.length) return this.set({ selected: new Set([linking]) });
    this.set({
      selected: next,
      linking: linkMode === "same" ? linking : null,
      linkMode: linkMode === "once" ? null : linkMode,
    });
  }

  /** Somebody takes a tool that makes labels into the hand, or puts it down. */
  setDrawing(drawing: boolean): void {
    const { selected } = this.state;
    const isLast = selected.size > 0 && [...selected].every((id) => this.isDone(id));
    this.corrected = !drawing && isLast ? selected : null;
    if (drawing) this.done = new Set(selected);
    this.set({ drawing });
  }

  /**
   * Whether a label is done as far as people are concerned, although it is still selected: it was
   * just made, or they corrected it and then took a tool to make the next one.
   */
  isDone(id: string): boolean {
    return this.state.drawing && this.done.has(id);
  }

  /** @param more Another label will be linked to the same one after this. */
  private selectToLink(id: string, more: boolean): void {
    const { linking, linkMode } = this.state;
    if (!linking) return this.set({ selected: new Set([id]), linking: id });
    if (linkMode === "same") {
      this.set({ selected: new Set([id]) });
      this.join([linking, id]);
      return;
    }
    const goesOn = linkMode === "pairs";
    this.set({
      selected: new Set([linking, id]),
      linking: goesOn && more ? linking : null,
      linkMode: goesOn ? linkMode : null,
    });
    this.link(linking, id);
  }

  /**
   * Links the two selected labels, or the selected one with whatever is selected next. With
   * nothing selected, or asked again, pair after pair is linked until stopLink.
   */
  startLink(): void {
    if (this.state.readOnly) return;
    const { linkMode, linking } = this.state;
    const [source, target, more] = this.state.selected;
    if (linkMode === "pairs" || more) this.stopLink();
    else if (linkMode === "once") this.set({ linkMode: "pairs" });
    else if (source && target) this.link(source, target);
    else this.set({ linkMode: source ? "once" : "pairs", linking: source ?? linking });
  }

  /**
   * Says that the selected labels are the same thing. With fewer than two, every label that is
   * selected from now on is, until stopLink; asked again, another thing begins.
   */
  startSame(): void {
    const { readOnly, selected, linkMode } = this.state;
    if (readOnly) return;
    if (linkMode === "same") this.set({ linking: null, selected: new Set() });
    else if (selected.size > 1) this.join([...selected]);
    else this.set({ linkMode: "same", linking: [...selected][0] ?? null });
  }

  stopLink(): void {
    this.set({ linking: null, linkMode: null, asking: null });
  }

  /** The relations that may join two labels, in this direction. */
  relationsBetween(source: string, target: string): RelationType[] {
    const { labels, workspace } = this.state;
    const [from, to] = [labels.get(source), labels.get(target)];
    if (!from || !to || source === target) return [];
    return (workspace.label_schema.relations ?? []).filter(
      (r) =>
        r.means !== "order" &&
        (!r.source?.length || r.source.includes(from.class_id)) &&
        (!r.target?.length || r.target.includes(to.class_id)),
    );
  }

  /**
   * Links two labels, also the other way round when only that fits. When several relations do,
   * or none, nothing is linked yet: the screen asks which one, or says so.
   */
  link(source: string, target: string): string | null {
    const all = [
      ...this.relationsBetween(source, target).map((type) => ({ type, source, target })),
      ...this.relationsBetween(target, source).map((type) => ({
        type,
        source: target,
        target: source,
      })),
    ];
    const links = all.filter((l) => l.type.means !== "same");
    const [first] = links;
    if (!first && all.length) this.join([source, target]);
    else if (first && links.every((l) => l.type === first.type))
      return this.linkAs(first.type.id, first.source, first.target);
    else this.set({ asking: { source, target } });
    return null;
  }

  /** The links from one label to another, or between other mentions of the same two things. */
  linksBetween(source: string, target: string): Link[] {
    const { labels, workspace } = this.state;
    const things = thingsIn(labels, workspace.label_schema);
    const is = (a: string, b: string) => a === b || !!things.get(a)?.ids.includes(b);
    return [...labels.values()].filter(
      (l): l is Link =>
        l.kind === "relation" && is(source, l.data.source) && is(target, l.data.target),
    );
  }

  /** Links two labels with this relation, unless they are already. */
  linkAs(type: string, source: string, target: string): string {
    this.set({ asking: null });
    const there = this.linksBetween(source, target).find((l) => l.class_id === type);
    if (there) return there.id;
    return this.add({ class_id: type, kind: "relation", data: { source, target } });
  }

  /** Makes labels one thing, together with whatever each of them was the same as before. */
  join(ids: readonly string[], merge?: string): boolean {
    const links = joining(this.state.labels, this.state.workspace.label_schema, ids);
    if (links?.length)
      this.change((draft) => {
        for (const link of links) draft.put(link);
      }, merge);
    return links !== null;
  }

  /** Takes a label out of the thing it is a mention of. */
  leave(id: string): void {
    const { labels, workspace } = this.state;
    const mine = sameLinks(labels, workspace.label_schema, id);
    this.change((draft) => {
      for (const link of bridges(labels, workspace.label_schema, id)) draft.put(link);
      for (const link of mine) draft.remove(link.id);
    });
  }

  hover(id: string | null): void {
    if (this.state.hovered !== id) this.set({ hovered: id });
  }

  /**
   * Chooses the class for new labels. Selected labels get it too, unless none of them can have
   * it, or they are done: then it is for the next label. So it is for a mask as long as there is
   * a tool in hand, which would only go on with it. A label whose class is gone always gets it.
   * Who put the tool down to correct the last label goes on drawing after that.
   */
  pickClass(classId: string): void {
    this.set({ activeClass: classId, openGroup: null });
    const { selected, drawing, labels, workspace } = this.state;
    const kinds = workspace.label_schema.classes?.find((c) => c.id === classId)?.kinds ?? [];
    const fits =
      this.suits(classId) && [...selected].some((id) => kinds.includes(labels.get(id)!.kind));
    const old = this.outdated().some((id) => selected.has(id));
    const isForNext =
      drawing && [...selected].every((id) => this.isDone(id) || labels.get(id)!.kind === "mask");
    if (!fits || (isForNext && !old)) return this.onPickClass?.(classId);
    this.reclass(selected, classId);
    if (drawing || selected === this.corrected) this.onPickClass?.(classId, true);
    // After trying to submit, people correct one after the other.
    const [next] = this.outdated();
    if (old && next && this.state.attempted) this.select([next]);
  }

  /** The labels whose class is gone. */
  private outdated(): string[] {
    const { labels, workspace } = this.state;
    const drawn = [...labels.values()].filter(hasClass);
    return outdated(workspace.label_schema, drawn).map((p) => p.annotation_id!);
  }

  /** Shows the classes below a heading, and only those. An empty id folds them all. */
  openGroup(headingId: string): void {
    this.set({ openGroup: headingId });
  }

  /** Gives labels another class, as far as it allows their kind. Attributes it knows stay. */
  reclass(ids: Iterable<string>, classId: string): void {
    const found = this.state.workspace.label_schema.classes?.find((c) => c.id === classId);
    if (!found) return;
    const kinds: readonly Kind[] = found.kinds;
    const known = new Set(found.attributes?.map((a) => a.id));
    this.change((draft) => {
      for (const id of ids) {
        const label = draft.get(id);
        if (!label || label.class_id === classId || !kinds.includes(label.kind)) continue;
        const attributes = Object.fromEntries(
          Object.entries(label.attributes).filter(([k]) => known.has(k)),
        );
        draft.put({ ...label, class_id: classId, attributes } as Label);
      }
    });
  }

  /**
   * Makes one label of several. It is the first one with another shape: it keeps its attributes,
   * gets those that only the others have, and takes over their relations.
   */
  merge(ids: readonly string[], shape: Pick<Label, "kind" | "data">): void {
    const [id, ...others] = ids;
    this.change((draft) => {
      const label = id && draft.get(id);
      if (!label) return;
      const attributes = {};
      for (const one of ids.toReversed()) Object.assign(attributes, draft.get(one)?.attributes);
      draft.put({ ...label, ...shape, attributes } as Label);
      const gone = new Set(others);
      const links = [...this.state.labels.values()].filter((l) => l.kind === "relation");
      const key = (l: Label, d: { source: string; target: string }) =>
        `${l.class_id} ${d.source} ${d.target}`;
      const known = new Set(links.map((l) => key(l, l.data)));
      for (const link of links) {
        const { source, target } = link.data;
        if (!gone.has(source) && !gone.has(target)) continue;
        const to = (end: string) => (gone.has(end) ? id : end);
        const data = { ...link.data, source: to(source), target: to(target) };
        if (data.source === data.target || known.has(key(link, data))) continue;
        known.add(key(link, data));
        draft.put({ ...link, data });
      }
      for (const other of others) draft.remove(other);
    });
    if (id) this.select([id]);
  }

  hide(ids: Iterable<string>): void {
    this.set({ hidden: new Set([...this.state.hidden, ...ids]) });
  }

  /** Hides or shows a label, or all labels of a class. */
  toggleHidden(id: string): void {
    const hidden = new Set(this.state.hidden);
    if (!hidden.delete(id)) hidden.add(id);
    this.set({ hidden });
  }

  /** Shows the labels of somebody else on top, to compare. */
  compare(assignmentId: string | null): void {
    const { others } = this.state.workspace;
    const set = others.find((o) => o.assignment_id === assignmentId);
    const ghosts = (set?.annotations ?? []) as Label[];
    const ghostsOf = whoMade(others).get(assignmentId ?? "")?.name ?? "";
    this.set({ comparing: assignmentId, ghosts, ghostsOf });
  }

  // --- Saving --------------------------------------------------------------------------------

  private changed(): void {
    if (this.trial) return this.pending.clear();
    for (const id of this.pending.keys()) this.refused.delete(id);
    if (this.state.problems.length) {
      this.set({
        problems: this.state.problems.filter((p) => this.refused.has(p.annotation_id ?? "")),
      });
    }
    this.write();
    if (this.state.save !== "saving" && this.state.save !== "offline") {
      this.set({ save: "unsaved", saveError: null });
    }
    const now = Date.now();
    if (!this.timer) this.firstChange = now;
    if (this.state.save !== "offline") {
      this.schedule(Math.max(0, Math.min(QUIET, this.firstChange + LATEST - now)));
    }
  }

  /** Keeps which parts of a very large picture somebody looked at closely, see image/seen.ts. */
  look(seen: string): void {
    if (this.trial || this.finished || this.state.readOnly) return;
    this.looked = seen;
    if (!this.timer && this.state.save !== "offline") {
      this.firstChange = Date.now();
      this.schedule(LOOKED);
    }
  }

  /** Whether the server does not have everything yet. */
  get hasUnsaved(): boolean {
    return this.pending.size > 0 || this.refused.size > 0;
  }

  private unsaved(): Changes {
    return new Map<string, Label | null>([...this.refused, ...this.pending]);
  }

  private write(): void {
    void this.journal?.write(this.unsaved(), this.kept);
  }

  private schedule(delay: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, delay);
  }

  /**
   * Saves everything now. Returns whether the server has it all.
   *
   * @param time Also without changes, because the server should know that somebody is here.
   */
  flush(time = false): Promise<boolean> {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.flushing ??= this.saveAll(time).finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async saveAll(anyway: boolean): Promise<boolean> {
    if (this.state.readOnly || this.kept) return true;
    let conflicts = 0;
    for (let first = anyway || !!this.looked; first || this.pending.size > 0; first = false) {
      const batch = new Map([...this.pending].slice(0, AT_ONCE));
      if (batch.size) this.set({ save: "saving" });
      const time = this.activity.take();
      const { looked } = this;
      try {
        const { data } = await http.PUT("/tasks/{task_id}/annotations", {
          ...this.request(batch, time),
          keepalive: document.visibilityState === "hidden" && batch.size < 40,
        });
        this.version = data!.version;
        this.settle(batch, looked);
      } catch (error) {
        this.activity.give(time);
        if (!batch.size) continue; // the time goes along with the next changes
        if (isConflict(error) && conflicts++ < 5) {
          if (await this.rebase()) continue;
          return false;
        }
        if (this.setAsideRefused(error)) continue;
        this.fail(error);
        return false;
      }
    }
    this.set({ save: this.refused.size ? "refused" : "saved" });
    return this.refused.size === 0;
  }

  private request(changes: Changes, time: number) {
    const upserts = [];
    const tracks = [];
    const deletes = [];
    for (const [id, label] of changes) {
      if (!label) {
        deletes.push(id);
        continue;
      }
      const part = trackChange(this.saved.get(id), label);
      if (part) {
        const known = this.withKnownAttributes({
          ...label,
          data: { ...label.data, keyframes: part.keyframes },
        } as Label);
        const { keyframes } = known.data as Track;
        const { attributes, edited } = known;
        const { end_frame } = label.data as Track;
        const { gone } = part;
        tracks.push({
          ...{ id, gone, end_frame, attributes, edited },
          keyframes: keyframes as unknown as Record<string, unknown>[],
        });
      } else {
        const known = this.withKnownAttributes(label);
        upserts.push(known as unknown as { data: Record<string, unknown> } & typeof label);
      }
    }
    return {
      params: { path: { task_id: this.state.workspace.task.id } },
      body: {
        ...{ stage: this.stage, base_version: this.version, based_on: this.basedOn },
        ...{ upserts, tracks, deletes, active_ms: time },
        ...(this.looked && { seen: this.looked }),
      },
    } as const;
  }

  /** Without attributes that its class had once, because the server refuses them. */
  private withKnownAttributes(label: Label): Label {
    const classes = this.state.workspace.label_schema.classes;
    const known = new Set(
      classes?.find((c) => c.id === label.class_id)?.attributes?.map((a) => a.id),
    );
    const only = (values: Readonly<Record<string, unknown>> | undefined) =>
      Object.fromEntries(Object.entries(values ?? {}).filter(([id]) => known.has(id)));
    const data = isTrack(label.data)
      ? {
          ...label.data,
          keyframes: label.data.keyframes.map((k) => ({ ...k, attributes: only(k.attributes) })),
        }
      : label.data;
    return { ...label, data, attributes: only(label.attributes) } as Label;
  }

  /** The server has these. What changed again while they were on their way stays. */
  private settle(batch: Changes, looked: string | null): void {
    if (this.looked === looked) this.looked = null;
    for (const [id, label] of batch) {
      if (this.pending.get(id) === label) this.pending.delete(id);
      if (label) this.saved.set(id, label);
      else this.saved.delete(id);
    }
    this.lastSave = Date.now();
    this.failures = 0;
    this.write();
  }

  /** Another window saved: start from what it left and put the changes from here on top. */
  private async rebase(): Promise<boolean> {
    try {
      const { data } = await http.GET("/tasks/{task_id}", {
        params: { path: { task_id: this.state.workspace.task.id }, query: { stage: this.stage } },
      });
      if (!isOpen(data?.work)) {
        const state = data?.work?.state;
        const code =
          state === "submitted" || state === "skipped" ? `already_${state}` : "not_yours";
        this.lose(new ApiError(409, code, "This task is no longer yours to change"));
        return false;
      }
      this.saved = by(data!.annotations as Label[]);
      const labels = new Map(this.saved);
      this.ranks.clear(); // from now on in the order of the server, and new labels on top
      for (const id of labels.keys()) this.ranks.set(id, this.ranks.size);
      for (const [id, label] of this.unsaved()) {
        if (label) labels.set(id, label);
        else labels.delete(id);
      }
      this.version = data!.work!.version;
      this.basedOn = data!.work!.based_on;
      this.show(this.ordered(labels));
      this.set({ joined: true });
      return true;
    } catch (error) {
      this.fail(error);
      return false;
    }
  }

  /** One label the server refuses must not keep all others from being saved. */
  private setAsideRefused(error: unknown): boolean {
    if (!(error instanceof ApiError) || error.code !== "bad_label") return false;
    const id = UUID.exec(error.message)?.[0];
    const label = id && this.pending.get(id);
    if (!id || !label) return false;
    this.pending.delete(id);
    this.refused.set(id, label);
    const message = `This could not be saved: ${error.message.replace(/^Label [^:]+: /, "")}`;
    this.set({
      saveError: error,
      problems: [
        ...this.state.problems.filter((p) => p.annotation_id !== id),
        { annotation_id: id, field: "", message },
      ],
    });
    return true;
  }

  private fail(error: unknown): void {
    const problem = error instanceof ApiError ? error : new ApiError(0, "error", String(error));
    if (problem.status === 0 || problem.status >= 500 || problem.status === 429) {
      this.set({ save: "offline", saveError: problem });
      const wait = RETRY[Math.min(this.failures++, RETRY.length - 1)]!;
      if (!this.closed) this.schedule(wait);
    } else if (problem.status === 401) {
      // Signing in again, in another tab, is enough to go on.
      this.set({ save: "offline", saveError: problem });
    } else if (problem.status === 422) {
      this.set({ save: "refused", saveError: problem });
    } else {
      this.lose(problem);
    }
  }

  private lose(problem: ApiError): void {
    this.set({ save: "lost", saveError: problem, readOnly: true });
  }

  private readonly retryNow = (): void => {
    if (this.state.save === "offline") void this.flush();
  };

  /** Leaving the tab may be the last chance to save. */
  private readonly leaving = (): void => {
    const isDone = !this.pending.size && !this.looked;
    if (document.visibilityState === "hidden" && !isDone) void this.flush();
  };

  private readonly warn = (event: BeforeUnloadEvent): void => {
    if (this.pending.size) event.preventDefault();
  };

  /** Reading for a long time without changing anything must not cost somebody their task. */
  private readonly stayReserved = (): void => {
    if (Date.now() - this.lastSave >= KEEP_RESERVED) this.sendTime();
  };

  /** In turn with everything else that is sent, because requests can overtake each other. */
  private sendTime(): void {
    if (!this.trial && !this.finished) void this.flush(true);
  }

  // --- Finishing -----------------------------------------------------------------------------

  /**
   * Finishes the task: submits labels, or accepts them when reviewing.
   *
   * @param by Whose work it is. With it, the work is also finished without a connection. Then it
   *   waits, and later.ts sends it.
   * @returns What is missing, when something is. Nothing was submitted then.
   */
  async submit(by?: string): Promise<Submitted & { waits?: boolean }> {
    const found = await this.beforeSubmit?.();
    const { workspace, labels, readOnly } = this.state;
    if (found?.length) return { state: workspace.task.state, problems: found };
    if (readOnly) throw new ApiError(409, "not_yours", "This task is not open to you anymore");
    this.set({ attempted: true });
    const problems = [
      ...this.state.problems,
      ...missing(workspace.label_schema, contentOf(workspace), labels),
    ];
    if (problems.length) {
      this.kept = null;
      this.set({ reminded: this.state.reminded + 1 });
      return { state: workspace.task.state, problems };
    }
    await this.flushing;
    // Nothing is saved beside it, which would be refused because the work is done by then.
    clearTimeout(this.timer);
    this.timer = undefined;
    const sending = this.send();
    this.flushing = sending
      .then(
        () => true,
        () => false,
      )
      .finally(() => {
        this.flushing = null;
      });
    // Keys that are pressed from now on are meant for the next task.
    this.finished = true;
    try {
      const sent = await sending;
      if (sent.problems.length) {
        this.finished = false;
        this.set({ problems: sent.problems, save: "saved" });
      } else this.finish();
      return sent;
    } catch (error) {
      if (by && isAway(error) && (await this.keepFinished(by)))
        return { state: workspace.task.state, problems: [], waits: true };
      this.finished = false;
      this.kept = null;
      if (error instanceof ApiError && error.status === 409 && !isConflict(error)) this.lose(error);
      else if (this.pending.size) this.schedule(QUIET);
      throw error;
    }
  }

  /** The browser remembers that this is finished. False where it cannot, as in private windows. */
  private async keepFinished(by: string): Promise<boolean> {
    const { key: name } = this.state.workspace.item;
    this.kept = { by, name, active_ms: this.activity.take() };
    this.write();
    if (!(await this.journal?.read())?.finish) return false;
    window.removeEventListener("beforeunload", this.warn);
    this.finish();
    return true;
  }

  /** Finishes what keepFinished kept, in a session of its own. */
  async finishLater(kept: Finish): Promise<Submitted & { waits?: boolean }> {
    this.kept = kept; // nothing that is written to the journal on the way may forget it
    this.activity.give(kept.active_ms);
    await this.restore();
    return this.submit(kept.by);
  }

  /** Forgets that this is finished, before it was sent. False when nothing waits any more. */
  async recall(): Promise<boolean> {
    const entry = await this.journal?.read();
    if (!entry?.finish) return false;
    await this.journal!.write(entry.changes);
    return true;
  }

  /** The task as the server has it, for opening it again without asking. */
  get asSaved(): Workspace {
    const { workspace } = this.state;
    return {
      ...workspace,
      work: workspace.work && { ...workspace.work, version: this.version },
      annotations: [...this.saved.values()] as unknown as Workspace["annotations"],
    };
  }

  /** Keeps the changes made here for when the work is opened again, because it starts anew. */
  async keepChanges(): Promise<void> {
    const ids = this.undoSteps.flatMap((step) => [...step.keys()]);
    await this.journal?.write(new Map(ids.map((id) => [id, this.state.labels.get(id) ?? null])));
  }

  /** Sends that the work is done, together with what is not saved yet. */
  private async send(): Promise<Submitted> {
    if (this.pending.size > AT_ONCE) await this.flush();
    for (let attempt = 0; ; attempt++) {
      const batch = new Map(this.pending);
      const time = this.activity.take();
      const { looked } = this;
      try {
        const options = this.request(batch, time);
        const { data } =
          this.stage === "review"
            ? await http.POST("/tasks/{task_id}/accept", options)
            : await http.POST("/tasks/{task_id}/submit", options);
        this.kept = null;
        this.settle(batch, looked);
        if (data!.version != null) this.version = data!.version;
        return data!;
      } catch (error) {
        this.activity.give(time);
        if (isConflict(error) && attempt < 3 && (await this.rebase())) continue;
        throw error;
      }
    }
  }

  /** Sends work back to the people who made it. */
  async sendBack(comment: string, assignmentIds: string[] = []): Promise<Submitted> {
    return this.handOver(() =>
      http.POST("/tasks/{task_id}/return", {
        params: { path: { task_id: this.state.workspace.task.id } },
        body: { comment, assignment_ids: assignmentIds },
      }),
    );
  }

  /** Sets the task aside. */
  async skip(reason: string): Promise<Submitted> {
    return this.handOver(() =>
      http.POST("/tasks/{task_id}/skip", {
        params: { path: { task_id: this.state.workspace.task.id } },
        body: { stage: this.stage, reason },
      }),
    );
  }

  /** Saves, then sends the task away. Beside that, saving would be refused: it is gone by then. */
  private async handOver(send: () => Promise<{ data?: Submitted }>): Promise<Submitted> {
    await this.flush();
    this.finished = true;
    try {
      const { data } = await send();
      this.finish();
      return data!;
    } catch (error) {
      this.finished = false;
      throw error;
    }
  }

  private finish(): void {
    this.finished = true;
    this.set({ readOnly: !this.goesOn, problems: [], attempted: false, save: "saved" });
  }

  /**
   * Saves what is left and stops. Returns false when the server could not be reached; the labels
   * are then kept in the browser, and sendLeftBehind saves them later.
   */
  async close(): Promise<boolean> {
    if (this.closed) return true;
    this.closed = true;
    for (const act of this.onClose) act();
    open.delete(this);
    clearInterval(this.heartbeat);
    clearTimeout(this.seen);
    window.removeEventListener("online", this.retryNow);
    window.removeEventListener("focus", this.retryNow);
    document.removeEventListener("visibilitychange", this.leaving);
    this.activity.stop();
    const saved = await this.flush();
    clearTimeout(this.timer);
    window.removeEventListener("beforeunload", this.warn);
    return saved;
  }
}

/** Those on the screen. They save their own work. */
const open = new Set<EditorSession>();
export const isOpenHere = (taskId: string): boolean =>
  [...open].some((session) => session.state.workspace.task.id === taskId);

type LabelAnswer = Extract<Label, { kind: "answer" }>;
const isAnswer = (label: Label | null): label is LabelAnswer => label?.kind === "answer";

const isConflict = (error: unknown): boolean =>
  error instanceof ApiError && error.code === "version_conflict";

const isOpen = (work: Workspace["work"] | undefined): boolean =>
  !!work && ["active", "assigned", "returned"].includes(work.state);

/**
 * Whether changing what a model said was a check of it. Saying whose voice it heard is not, because
 * that is said for all of them at once. The server judges the same, see _write in work.py.
 */
function isChecked(before: Label, now: Label): boolean {
  const { class_id, data } = before;
  const wasVoice = !class_id || ("voice" in data && data.voice != null);
  return !isSame(wasVoice ? ({ ...before, class_id: now.class_id } as Label) : before, now);
}

/** Whether two versions of a label say the same. */
function isSame(a: Label | undefined, b: Label): boolean {
  if (!a) return false;
  if (a === b || (a.data === b.data && a.attributes === b.attributes && a.class_id === b.class_id))
    return true;
  const said = (l: Label) => sorted([l.class_id, l.kind, l.data, l.attributes]);
  return said(a) === said(b);
}

/** JSON with the keys of objects in order, so equal values give equal text. */
function sorted(value: unknown): string {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v,
  );
}
