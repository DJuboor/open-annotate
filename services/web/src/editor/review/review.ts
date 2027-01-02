/**
 * A review of what several people labeled, as a walk through what they said differently. One
 * question is on the screen at a time, with what each of them said about it. What most of them
 * said is in the labels from the start, and where as many said something else a reviewer has to
 * decide. A decision goes on to the next question, and a step back opens it again.
 */
import { createStore } from "zustand/vanilla";
import { whoMade } from "../authors";
import { asShown, partsOf, readContent } from "../chat/content";
import { type Start, wasAccepted } from "../panels/votes";
import { key } from "../required";
import type { EditorSession, EditorState } from "../session";
import { partsOfTurns } from "../talk/parts";
import type { Label, Labels, Workspace } from "../types";
import { type Dispute, UNSAID, Versions } from "./versions";

export interface ReviewState {
  /** The question on the screen, or null while nothing but the labels is. */
  open: string | null;
  /** Somebody changes what it is about by hand, with all that the editor has for that. */
  editing: boolean;
  /** Which version the labels have, by question. See Versions.now. */
  now: ReadonlyMap<string, number | null>;
  /** What was decided: the version that the labels had then. */
  settled: ReadonlyMap<string, number | null>;
  /** The version that somebody points at. */
  pointed: number | null;
  /** The labels were accepted once, so that an answer to everything is in them. */
  wasAccepted: boolean;
}

/**
 * open: as many said one thing as another, and nobody has decided. most: the labels have what most
 * of them said, or what an earlier review accepted. settled: the reviewer has decided.
 */
export type Standing = "open" | "most" | "settled";

export function standingOf(
  { id, said }: Dispute,
  { now, settled, wasAccepted }: ReviewState,
): Standing {
  const version = now.get(id);
  if (settled.has(id) && settled.get(id) === version) return "settled";
  if (wasAccepted && version !== UNSAID) return "most";
  return version === 0 && hasMost(said) ? "most" : "open";
}

const hasMost = ([first, second]: Dispute["said"]): boolean =>
  first!.by.length > (second?.by.length ?? 0);

/** Those that come up with the labels as they are now. */
export const askedOf = (disputes: readonly Dispute[], { now }: ReviewState): Dispute[] =>
  disputes.filter((d) => now.get(d.id) !== null);

/** The key of the answer that people gave differently, or "" for everything else. */
export const answerOf = ({ about, class_id, target }: Dispute): string =>
  about === "answer" ? key(class_id!, target) : "";

/** Puts what people answered differently about a chat in the order in which the page asks it. */
function asAsked(disputes: readonly Dispute[], workspace: Workspace): readonly Dispute[] {
  const { item, turns, response_order, label_schema } = workspace;
  if (item.modality !== "chat") return disputes;
  const content = readContent(item.content);
  const questions = label_schema.questions ?? [];
  const parts = turns
    ? partsOfTurns(turns, questions, content.rubric)
    : partsOf(content, asShown(content.responses, response_order), questions);
  const keys = parts.flatMap((part) => part.questions.map((asked) => asked.key));
  return disputes.toSorted((a, b) => keys.indexOf(answerOf(a)) - keys.indexOf(answerOf(b)));
}

/** What has to be in sight to decide about a question. */
export interface Sight {
  /** Everybody's labels for it, and the ones that are here. */
  labels: readonly Label[];
  /** A stretch of a recording, in milliseconds. */
  range: readonly [number, number] | null;
}

export class Review {
  readonly store;
  readonly disputes: readonly Dispute[];
  readonly versions: Versions;
  readonly people;
  /** What is selected, or the labels, change because of this and not because of somebody. */
  private isMoving = false;

  constructor(
    readonly session: EditorSession,
    disputes: readonly Dispute[],
  ) {
    const { labels, workspace } = session.state;
    this.disputes = asAsked(disputes, workspace);
    this.versions = new Versions(workspace, session.shown);
    this.people = whoMade(workspace.others);
    this.store = createStore<ReviewState>()(() => ({
      open: null,
      editing: false,
      now: this.read(labels),
      settled: new Map(kept().find(([id]) => id === workspace.work?.id)?.[1]),
      pointed: null,
      wasAccepted: wasAccepted(workspace),
    }));
    session.onClose.add(session.store.subscribe(this.follow));
  }

  get state(): ReviewState {
    return this.store.getState();
  }

  /** Where the question stands on the screen. What it is about is shown above it. */
  bar: HTMLElement | null = null;

  /** The question on the screen. */
  get dispute(): Dispute | undefined {
    return this.disputes.find((d) => d.id === this.state.open);
  }

  /** What only the reviewer can decide, and has not yet. */
  get undecided(): Dispute[] {
    return askedOf(this.disputes, this.state).filter((d) => standingOf(d, this.state) === "open");
  }

  private set(part: Partial<ReviewState>): void {
    this.store.setState(part);
  }

  private read(labels: Labels): ReviewState["now"] {
    return new Map(this.disputes.map((d) => [d.id, this.versions.now(d, labels)]));
  }

  // --- Following what people do --------------------------------------------------------------

  /** Who said something, in a few letters. */
  namesOf(by: readonly string[]): string {
    return by.map((id) => this.people.get(id)?.short ?? "").join(", ");
  }

  private readonly follow = (state: EditorState, before: EditorState): void => {
    if (state.labels !== before.labels) this.compare(state.labels);
    // What follows from the labels may have selected something else already.
    if (state.selected !== before.selected && !this.isMoving)
      this.turnTo(this.session.state.selected);
  };

  /**
   * What somebody changes by hand is decided. A step back leads to what it opens again, and stays
   * with what is changed by hand.
   */
  private compare(labels: Labels): void {
    const before = this.state.now;
    const now = this.read(labels);
    const changed = this.disputes.filter(
      ({ id }) => now.get(id) !== null && before.get(id) !== null && now.get(id) !== before.get(id),
    );
    this.set({ now });
    if (this.isMoving) return;
    const { replaying, goingOn } = this.session;
    const { dispute } = this;
    if (replaying && changed[0]) {
      const isByHand = this.state.editing && changed.includes(dispute!);
      return isByHand ? this.show() : this.go(changed[0].id);
    }
    const decided = changed.filter((d) => now.get(d.id) !== UNSAID);
    if (!replaying && !goingOn) this.settle(decided);
    const question = dispute && decided.includes(dispute) && this.versions.question(dispute);
    // One choice is the whole answer to these.
    const isDone = question && ONE_CHOICE.includes(question.type) && !question.explain;
    if (isDone || (dispute && now.get(dispute.id) === null)) return this.goOn();
    this.show();
  }

  /** Somebody who selects something else is done with the question. */
  private turnTo(selected: ReadonlySet<string>): void {
    const { dispute } = this;
    if (!dispute || (dispute.about === "order" && this.state.editing)) return;
    const own = new Set(this.own(dispute).map((l) => l.id));
    if (selected.size ? [...selected].every((id) => own.has(id)) : !own.size) return;
    if (!selected.size && this.state.editing) this.go(dispute.id);
    else this.close();
  }

  // --- Going through the questions -------------------------------------------------------------

  /** Opens a question, or with null closes the one that is open. */
  go(id: string | null): void {
    const { session } = this;
    this.close();
    this.isMoving = true;
    session.stopLink();
    session.compare(null);
    this.set({ open: id });
    const { dispute } = this;
    session.select(dispute ? this.own(dispute).map((l) => l.id) : []);
    if (dispute?.about === "answer") this.turnToQuestion(dispute);
    this.isMoving = false;
    this.show();
  }

  private close(): void {
    if (this.state.editing) this.session.store.setState({ answering: false });
    this.set({ open: null, editing: false, pointed: null });
    this.show();
  }

  private turnToQuestion(dispute: Dispute): void {
    this.session.store.setState({ stepped: { key: answerOf(dispute) } });
  }

  /** Shows what people said, when somebody comes to an answer that they gave differently. */
  comeTo(answer: string): void {
    const found = askedOf(this.disputes, this.state).find((d) => answerOf(d) === answer);
    if (found && found.id !== this.state.open) this.go(found.id);
  }

  next(by: 1 | -1 = 1): void {
    const all = askedOf(this.disputes, this.state);
    const at = all.findIndex((d) => d.id === this.state.open);
    this.go(all.at((at + by) % all.length)?.id ?? null);
  }

  /** Goes to the next question that is not settled. After the last one all of them are. */
  goOn(): void {
    const { disputes, state } = this;
    const at = disputes.findIndex((d) => d.id === state.open);
    const asked = new Set(askedOf(disputes, state));
    const left = [...disputes.slice(at + 1), ...disputes.slice(0, at + 1)].filter(
      (d) => asked.has(d) && standingOf(d, state) !== "settled",
    );
    this.go(left[0]?.id ?? null);
  }

  /** Lets somebody change by hand what the question is about. */
  edit(): void {
    const { dispute } = this;
    if (!dispute) return;
    this.set({ editing: true });
    if (dispute.about !== "answer") return;
    this.session.store.setState({ answering: true });
    this.turnToQuestion(dispute);
  }

  /** Somebody is done with changing it. Where nobody answered yet, that decides nothing. */
  done(): void {
    const { dispute } = this;
    if (!dispute) return;
    if (this.state.now.get(dispute.id) === UNSAID) this.go(dispute.id);
    else this.take(-1);
  }

  // --- Deciding ------------------------------------------------------------------------------

  /** Begins with what most of them said. Nobody has decided anything by that. */
  begin(answers: Start[]): void {
    this.isMoving = true;
    this.session.startWith(answers, () => {
      for (const dispute of this.disputes)
        if (hasMost(dispute.said) && this.versions.now(dispute, this.session.state.labels))
          this.change(dispute, 0);
    });
    this.isMoving = false;
  }

  private change(dispute: Dispute, index: number): void {
    const { labels } = this.session.state;
    const voice = dispute.said[index]!;
    this.session.change((draft) => this.versions.take(dispute, voice, labels, draft));
  }

  /** Decides for a version, or with -1 for what the labels have, and goes on. */
  take(index: number): void {
    const { dispute, session } = this;
    if (!dispute || session.state.readOnly) return;
    this.isMoving = true;
    if (index >= 0 && this.state.now.get(dispute.id) !== index) this.change(dispute, index);
    // Where a block comes says nothing about whether it is right.
    if (dispute.about !== "order") session.confirm(this.own(dispute).map((l) => l.id));
    this.isMoving = false;
    this.settle([dispute]);
    this.goOn();
  }

  private settle(disputes: readonly Dispute[]): void {
    if (!disputes.length) return;
    const settled = new Map(this.state.settled);
    for (const { id } of disputes) settled.set(id, this.state.now.get(id) ?? null);
    this.set({ settled });
    const { work } = this.session.state.workspace;
    if (!work) return;
    const others = kept().filter(([id]) => id !== work.id);
    localStorage.setItem(KEY, JSON.stringify([[work.id, [...settled]], ...others].slice(0, MOST)));
  }

  /** Everything that is left stays as it is. */
  settleAll(): void {
    this.settle(askedOf(this.disputes, this.state));
    this.go(null);
  }

  // --- What is seen of it ----------------------------------------------------------------------

  /** The labels here that a question is about. */
  own(dispute: Dispute): Label[] {
    const { labels: ids, joins, about } = dispute;
    const { labels } = this.session.state;
    if (about === "order")
      return [...this.versions.steps(dispute, labels).keys()].map((id) => labels.get(id)!);
    return (joins.length ? joins : [ids]).flatMap((some) => this.versions.here(some, labels));
  }

  /** What a relation goes from, and to, as it is here or as somebody marked it. */
  endsOf({ joins }: Dispute): (Label | undefined)[] {
    const { versions } = this;
    return joins.map(
      (some) =>
        versions.here(some, this.session.state.labels)[0] ??
        Object.keys(some).flatMap((who) => versions.theirs(some, who))[0],
    );
  }

  get sight(): Sight {
    return this.dispute ? this.sightOf(this.dispute) : { labels: [], range: null };
  }

  sightOf(dispute: Dispute): Sight {
    const { labels: ids, joins, time_ms, about } = dispute;
    const theirs = about === "order" ? [] : joins.length ? joins : [ids];
    const all = theirs.flatMap((some) =>
      Object.keys(some).flatMap((who) => this.versions.theirs(some, who)),
    );
    const labels = [...this.own(dispute), ...all];
    const parts = labels.flatMap((l) => (l.kind === "segment" ? l.data : []));
    const [first] = parts;
    if (time_ms || !first) return { labels, range: time_ms };
    // That people put a moment a little earlier or later makes no stretch of it.
    const areMoments = parts.every((p) => p.end_ms <= p.start_ms);
    const some = areMoments ? [first] : parts;
    const range = [
      Math.min(...some.map((p) => p.start_ms)),
      Math.max(...some.map((p) => p.end_ms)),
    ] as const;
    return { labels, range };
  }

  /** Lays what somebody points at over the labels, or else every version that they do not have. */
  point(index: number | null): void {
    this.set({ pointed: index });
    this.show();
  }

  private show(): void {
    const { dispute, versions, session } = this;
    const { now, pointed, open } = this.state;
    const version = now.get(open ?? "");
    const ghosts: Label[] = [];
    const tags = new Map<string, string>();
    const names = new Set<string>();
    dispute?.said.forEach((voice, i) => {
      const isHere = i === version;
      const isPlace = dispute.about === "place";
      const isMissing = dispute.about === "there" && voice.value !== null && !isHere;
      if (!isPlace && !isMissing) return;
      const name = this.namesOf(voice.by);
      if (isHere) for (const { id } of this.own(dispute)) tags.set(id, name);
      else if (pointed === null || pointed === i || isMissing)
        for (const label of versions.versionOf(dispute, voice)) {
          names.add(name);
          const id = `${i}/${label.id}`; // the labels that the review started from have their ids here
          ghosts.push({
            ...label,
            id,
            class_id: isMissing ? voice.value : label.class_id,
          } as Label);
          if (isPlace) tags.set(id, name);
        }
    });
    if (dispute?.about === "order")
      for (const [id, numbers] of versions.steps(dispute, session.state.labels)) {
        const said = numbers.map((n, i) => `${this.namesOf(dispute.said[i]!.by)} ${n ?? "–"}`);
        tags.set(id, said.join(" · "));
      }
    if (version === -1 && dispute?.about === "place")
      for (const { id } of this.own(dispute)) tags.set(id, session.state.readOnly ? "Final" : "Yours"); // biome-ignore format: one line
    session.store.setState({ ghosts, ghostsOf: [...names].join(", "), tags });
  }
}

const ONE_CHOICE = ["select", "boolean", "rating", "preference"];

const KEY = "oa.reviews";
const MOST = 50; // the last ones
/** What was decided in the reviews that this browser had open, by the work of the reviewer. */
type Kept = [workId: string, settled: [disputeId: string, version: number | null][]];
const kept = (): Kept[] => JSON.parse(localStorage.getItem(KEY) ?? "[]") as Kept[];
