/**
 * Where somebody is in a chat item, and where a key takes them. One question is in focus at a
 * time, wherever on the page it stands. Answers themselves live in the session.
 */
import { createStore } from "zustand/vanilla";
import { comparisons, steps } from "@/lib/labels";
import { type Choice, choicesOf, valueOfKey } from "../panels/answerKeys";
import { toggled } from "../panels/fields";
import {
  type Answers,
  answersIn,
  goneOptions,
  isAsked,
  isLast,
  isSuggested,
  unfinished,
} from "../required";
import type { EditorSession } from "../session";
import type { Labels, Question } from "../types";
import { type Asked, isAgainst, type Part, turned } from "./content";

export interface Focus {
  part: string;
  question: string | null;
  /** Changes with every move, so the page can bring the place into view. */
  move: number;
  /** The field that gets the caret: that of the answer, or that of its reason. */
  write: "value" | "note" | null;
  /** Somebody went to the part to read it from its start, and not only to answer. */
  isToRead: boolean;
  /** The text that was read last, which stays while a question about all of them has the keys. */
  text: string;
  /**
   * The last one of each kind: what is asked about it shows, and where only one text fits, it does.
   * A turn of a conversation that somebody holds is a message.
   */
  message: string;
  document: string;
  response: string;
  /** The documents cover the responses, where only one of them fits. */
  documents: boolean;
  /** The move after which nothing was left to ask, the last time that was so. */
  done: number;
  /** Somebody writes a message, so the keys are for that and not for the questions. */
  isWriting: boolean;
}

const isTurn = (part: Part): boolean => part.id.startsWith("turns/");
const turnOf = (part: string): string => part.split("/", 2).join("/");

/** What comes into view with a part. */
const inView = (part: string): Partial<Focus> => {
  const [kind] = part.split("/", 1);
  if (kind === "messages") return { text: part, message: part, documents: false };
  if (kind === "responses") return { text: part, response: part, documents: false };
  if (kind === "context") return { text: part, document: part, documents: true };
  if (kind !== "turns") return {};
  const turn = turnOf(part);
  return { text: turn, message: turn, ...(part !== turn && { response: part }) };
};

const cache = new WeakMap<Labels, Answers>();
/** All answers by question and target, worked out once for every state of the labels. */
export function answersOf(labels: Labels): Answers {
  let answers = cache.get(labels);
  if (!answers) {
    answers = answersIn(labels);
    cache.set(labels, answers);
  }
  return answers;
}

const isEmpty = (value: unknown): boolean =>
  value == null || value === "" || (Array.isArray(value) && !value.length);
export const isWritten = (question: Question): boolean =>
  question.type === "text" || question.type === "number";

/** Whether an answer can be pressed, so that it shows itself who chose it. */
export const isPressed = ({ type, options }: Question): boolean =>
  ["boolean", "rating", "preference"].includes(type) ||
  (["select", "multiselect"].includes(type) && (options?.length ?? 0) <= MOST);
/** More options than this are found by typing. */
const MOST = 20;

/** Whether a question still wants something: an answer, or the reason for it. */
export function isOpen({ key, question }: Asked, answers: Answers): boolean {
  const answer = answers.get(key);
  if (goneOptions(question, answer?.value).length) return true;
  if (question.type === "rubric" && unfinished(question, answer?.value)) return true;
  return isEmpty(answer?.value) || (!!question.explain && !answer?.note);
}
/** Whether somebody has to do something about it: to answer it, or to complete an answer. */
const isDue = (asked: Asked, answers: Answers): boolean =>
  isOpen(asked, answers) && (!!asked.question.required || !isEmpty(answers.get(asked.key)?.value));

export interface Flag {
  asked: Asked;
  value: unknown;
}
/** The first answer about a part for which something is true. */
function answerWhere(part: Part, answers: Answers, wanted: (f: Flag) => boolean): Flag | null {
  for (const asked of part.questions) {
    const value = answers.get(asked.key)?.value;
    const counts = !isEmpty(value) && isAsked(asked.question, answers, asked.target);
    if (counts && wanted({ asked, value })) return { asked, value };
  }
  return null;
}

/**
 * The reason to look at a part again: the lowest grade, no, another than the first option, or
 * whatever ends the question.
 */
export const flagOf = (part: Part, answers: Answers): Flag | null =>
  answerWhere(part, answers, ({ asked, value }) => {
    const { question } = asked;
    if (isLast(question, value)) return true;
    if (question.type === "select") return value !== question.options?.[0]?.id;
    if (question.type === "rating") return value === steps(question)[0];
    return question.type === "boolean" && value === isAgainst(asked);
  });

/** What somebody chose among several things about a part, such as the failures in a step. */
export const noteOf = (part: Part, answers: Answers): Flag | null =>
  answerWhere(
    part,
    answers,
    ({ asked, value }) =>
      asked.question.type === "multiselect" &&
      !asked.question.options?.some((o) => o.alone && (value as string[]).includes(o.id)),
  );

/** A question, and the part of the chat that it is about. */
interface Place {
  part: Part;
  asked: Asked;
}

/** An answer about a part, as the session takes it. */
const saying = ({ question, target }: Asked, value: unknown) => ({
  question: question.id,
  target: target!,
  value,
});

/** An answer that one press gives to every step that has none. */
export interface Usual extends Choice {
  question: Question;
  targets: string[];
  /** No step has an answer yet. */
  isAll: boolean;
}

export class Flow {
  readonly store;
  /** Somebody marks words, so the next open question may be the one they left. */
  away = false;
  /**
   * Somebody writes the next message once a turn is judged. What is asked about the whole
   * conversation waits then, and so does what they may say but do not have to.
   */
  talks = false;
  /**
   * The responses stand next to each other, and a yes-or-no question about them is one row: each of
   * them has a mark to press, and the keys belong to the row.
   */
  ticks = false;
  private readonly places: ReadonlyMap<Part, number>;
  /** The questions that an answer can end, such as the first mistake of a solution. */
  private readonly ending: Question[];
  private ended?: { answers: Answers; places: ReadonlyMap<Question, number> };

  constructor(
    readonly session: EditorSession,
    readonly parts: Part[],
    /** The parts that J and K stop at. */
    private readonly stops: Part[],
    /** The letters of the responses that preferences compare. */
    private readonly compared: [string, string] | null = null,
  ) {
    this.places = new Map(parts.map((p, i) => [p, i]));
    this.ending =
      parts
        .find((p) => p.id.startsWith("messages/") && p.questions.length)
        ?.questions.map((a) => a.question)
        .filter((q) => q.stop_after?.length) ?? [];
    // A conversation is read from its start, also when only its end needs an answer.
    const first =
      (!this.answers.size &&
        stops.find((p) => p.id.startsWith("messages/") && p.questions.length)) ||
      (parts.find((p) => this.asks(p).some((a) => this.due(a))) ??
        parts.find((p) => p.questions.length) ??
        stops[0]);
    const opening = (kind: string): string => {
      const own = parts.filter((p) => p.id.startsWith(kind));
      return (
        ((own.includes(first!) && first) || own.find((p) => p.questions.length) || own[0])?.id ?? ""
      );
    };
    const message = opening("messages/") || turnOf(opening("turns/"));
    const response = opening("responses/");
    this.store = createStore<Focus>()(() => ({
      part: first?.id ?? "",
      question: (first && this.firstIn(first)) ?? null,
      move: 0,
      write: null,
      isToRead: false,
      text: response || message,
      message,
      document: opening("context/"),
      response,
      ...inView(first?.id ?? ""),
      documents: false,
      done: 0,
      isWriting: false,
    }));
  }

  get answers(): Answers {
    return answersOf(this.session.state.labels);
  }
  private due = (asked: Asked): boolean => isDue(asked, this.answers);
  private isLeft = (asked: Asked): boolean => isOpen(asked, this.answers) || this.suggested(asked);
  suggested = ({ key }: Asked): boolean =>
    isSuggested(this.answers.get(key), this.session.state.labels);

  private place(part: Part): number {
    return this.places.get(part) ?? 0;
  }

  /** The places where an answer ended a question, worked out once for every state of the answers. */
  private ends(): ReadonlyMap<Question, number> {
    const { answers } = this;
    if (this.ended?.answers !== answers) {
      const places = this.ending.flatMap((question): [Question, number][] => {
        const at = this.parts.findIndex((p) =>
          isLast(question, answers.get(`${question.id}@${p.id}`)?.value),
        );
        return at < 0 ? [] : [[question, at]];
      });
      this.ended = { answers, places: new Map(places) };
    }
    return this.ended.places;
  }
  /** The part after whose answer this one needs none, while there is one. */
  endBefore(part: Part): Part | undefined {
    if (!part.id.startsWith("messages/")) return undefined;
    const at = Math.min(...part.questions.map((a) => this.ends().get(a.question) ?? Infinity));
    return at < this.place(part) ? this.parts[at] : undefined;
  }

  /** The questions of a part that apply now. */
  asks(part: Part): Asked[] {
    return part.questions.filter(
      ({ question, target }) =>
        (this.ends().get(question) ?? Infinity) >= this.place(part) &&
        isAsked(question, this.answers, target),
    );
  }

  get part(): Part | undefined {
    return this.parts.find((p) => p.id === this.store.getState().part);
  }
  /** The question in focus. Its place is taken by the first one when it does not apply anymore. */
  get asked(): Asked | undefined {
    const asks = this.part ? this.asks(this.part) : [];
    return asks.find((a) => a.key === this.store.getState().question) ?? asks[0];
  }

  private firstIn(part: Part): string | null {
    const asks = this.asks(part);
    return (asks.find((a) => this.due(a)) ?? asks[0])?.key ?? null;
  }

  private set(focus: Partial<Focus>): void {
    this.away = false;
    const move = this.store.getState().move + 1;
    const usual = { write: null, isToRead: false, ...inView(focus.part ?? "") };
    this.store.setState({ ...usual, ...focus, move });
  }

  /** The field of a question that waits for words: that of the answer, or of the reason for it. */
  private fieldOf({ key, question }: Asked): Focus["write"] {
    const answer = this.answers.get(key);
    if (question.explain && answer && !answer.note) return "note";
    return isWritten(question) ? "value" : null;
  }

  /** Somebody clicked there: it is in view already. */
  touch(part: string, question?: string): void {
    const now = this.store.getState();
    if (question ? now.question === question : now.part === part) return;
    const found = this.start(part);
    if (!found) return;
    this.store.setState({
      part: found.id,
      question: question ?? this.firstIn(found),
      write: null,
      ...inView(found.id),
    });
  }

  /**
   * Somebody clicked into a response or a document to read it, or shows it where another one stood.
   * The keys stay with their question, unless something about this text has to be answered.
   */
  read(part: string): void {
    const found = this.parts.find((p) => p.id === part);
    const isNeeded = (a: Asked) => a.question.required && isOpen(a, this.answers);
    if (found && this.asks(found).some(isNeeded)) this.touch(part);
    this.store.setState(inView(part));
  }
  /** Somebody begins or ends writing a message. What is asked is about the last turn then. */
  write(isWriting: boolean): void {
    const last = this.stops.at(-1);
    if (isWriting && last && this.store.getState().message !== last.id) this.look(last.id);
    this.store.setState({ isWriting });
  }
  showDocuments(documents: boolean): void {
    this.store.setState({ documents });
  }

  /**
   * Somebody scrolled to a message or a document. What is asked about it shows, and has the keys
   * when one of its kind had them.
   */
  look(part: string): void {
    const [kind] = part.split("/", 1);
    if (this.store.getState().part.startsWith(`${kind}/`)) this.touch(part);
    else this.store.setState(inView(part));
  }

  /** The part that shows a target. A result stands with the message that called the tool. */
  partWith(target: string): Part | undefined {
    const at = (id: string) => Number(id.slice("messages/".length));
    return (
      this.parts.find((p) => p.id === target) ??
      (target.startsWith("messages/")
        ? this.parts.findLast((p) => p.id.startsWith("messages/") && at(p.id) < at(target))
        : undefined)
    );
  }

  /** Where the questions about a target begin. Those about a turn may be about its answers. */
  private start(target: string): Part | undefined {
    const own = this.parts.filter((p) => p.id === target || p.id.startsWith(`${target}/`));
    return (
      own.find((p) => this.asks(p).some(this.due)) ??
      own.find((p) => p.questions.length) ??
      own[0] ??
      this.partWith(target)
    );
  }

  goTo(target: string): void {
    const found = this.start(target);
    const isToRead = found?.id === target;
    if (found) this.set({ part: found.id, question: this.firstIn(found), isToRead });
  }

  /** The next or previous text: a message, a document or a response. */
  step(by: 1 | -1): void {
    const { part, text } = this.store.getState();
    const now = part === "item" || part.startsWith("turns/") ? text : part;
    const at = this.place(this.parts.find((p) => p.id === now)!);
    const next =
      by > 0
        ? this.stops.find((p) => this.place(p) > at)
        : this.stops.findLast((p) => this.place(p) < at);
    if (next) this.goTo(next.id);
  }

  /** Everything that is asked. The marks of a row follow each other. */
  private all(): Place[] {
    const rows = new Map<string, Place[]>();
    for (const part of this.parts) {
      for (const asked of this.asks(part)) {
        const row = this.rowKey(asked);
        rows.set(row, [...(rows.get(row) ?? []), { part, asked }]);
      }
    }
    return [...rows.values()].flat();
  }
  /** The same for all marks of a row. Every other question has its own. */
  private rowKey(asked: Asked): string {
    return this.isTicked(asked) ? asked.key.replace(/(responses\/)[^/]+/, "$1*") : asked.key;
  }
  /** In a row of marks, the one about the response that somebody reads, if it will do as well. */
  private near(at: Place, all: Place[], wanted: (x: Place) => boolean = () => true): Place {
    const { part, response } = this.store.getState();
    const row = all.filter((x) => this.rowKey(x.asked) === this.rowKey(at.asked));
    return row.find((x) => [part, response].includes(x.part.id) && wanted(x)) ?? at;
  }
  private placeIn(all: Place[]): number {
    const { asked, part } = this;
    if (asked) return all.findIndex((x) => x.asked.key === asked.key);
    // On a part without questions: between the ones before and after it.
    const order = this.parts.indexOf(part!);
    const after = all.findIndex(
      (x) => this.parts.findIndex((p) => p.questions.includes(x.asked)) > order,
    );
    return (after < 0 ? all.length : after) - 0.5;
  }

  /** The question after or before this one, across all parts. */
  neighbor(by: 1 | -1): Place | undefined {
    const all = this.all();
    const at = this.placeIn(all);
    const here = this.asked && this.rowKey(this.asked);
    const others = by > 0 ? all.slice(Math.floor(at) + 1) : all.slice(0, Math.ceil(at)).reverse();
    const next = others.find((x) => this.rowKey(x.asked) !== here);
    return next && this.near(next, all);
  }

  /** To the question after or before this one, with the caret in its field unless only to look. */
  tab(by: 1 | -1, writes = true): void {
    const next = this.neighbor(by);
    if (next) {
      const write = writes && isWritten(next.asked.question) ? "value" : null;
      this.set({ part: next.part.id, question: next.asked.key, write });
    }
  }

  /** Goes to one question, with the caret where it wants words. False when it is not asked now. */
  goToQuestion(key: string, writes = true): boolean {
    const found = this.all().find((x) => x.asked.key === key);
    if (!found) return false;
    const write = writes ? this.fieldOf(found.asked) : null;
    this.set({ part: found.part.id, question: key, write });
    return true;
  }

  /** The next question for which something is true, from the start again after the last one. */
  private find(wanted: (asked: Asked, part: Part) => boolean, writes = false): boolean {
    const all = this.all();
    const at = Math.floor(this.placeIn(all));
    const here = this.asked && this.rowKey(this.asked);
    const isWanted = (x: Place) => wanted(x.asked, x.part);
    const round = [...all.slice(at + 1), ...all.slice(0, at + 1)].filter(isWanted);
    const found = round.find((x) => this.rowKey(x.asked) !== here) ?? round[0];
    if (!found) return false;
    const { part, asked } = this.near(found, all, isWanted);
    this.set({ part: part.id, question: asked.key, write: writes ? this.fieldOf(asked) : null });
    return true;
  }

  /** The next thing that has to be filled in, or else that may be. */
  nextOpen(): boolean {
    if (this.away && this.asked && this.due(this.asked)) {
      this.show();
      return true;
    }
    return this.find(this.due, true) || this.find((a) => isOpen(a, this.answers), true);
  }
  /** The next part that somebody found something wrong with. */
  nextFlagged(): boolean {
    return this.find((asked, part) => {
      const found = flagOf(part, this.answers) ?? noteOf(part, this.answers);
      return part.id !== "item" && found?.asked.key === asked.key;
    });
  }

  /** Puts the caret into the field of a question. */
  edit(asked: Asked | undefined = this.asked): void {
    const part = this.parts.find((p) => p.questions.some((a) => a.key === asked?.key));
    if (part) this.set({ part: part.id, question: asked!.key, write: "value" });
  }

  /** Whether a question is a row of marks. One that wants reasons has a place for each of them. */
  isTicked({ question, target }: Asked): boolean {
    const isAboutOne = !!target?.includes("responses/");
    return this.ticks && isAboutOne && question.type === "boolean" && !question.explain;
  }
  /** The marks in the row of a question: the same about each of the responses. */
  rowOf(asked: Asked | undefined): Asked[] {
    if (!asked || !this.isTicked(asked)) return [];
    const row = this.rowKey(asked);
    return this.all().flatMap((x) => (this.rowKey(x.asked) === row ? [x.asked] : []));
  }
  /** Says yes about one response, or no once that was said. The others of its row may follow. */
  tick(asked: Asked): void {
    const isYes = this.answers.get(asked.key)?.value === true;
    // As everywhere, pressing what a model suggested says that it is right.
    const value = this.suggested(asked) ? null : !isYes;
    this.session.answer(asked.question.id, value, asked.target);
  }
  /** Says the same about all responses of a row that nobody has judged yet, and goes on. */
  tickRow(row: Asked[], value: unknown): void {
    const left = row.filter(this.isLeft);
    this.session.answerAll((left.length ? left : row).map((a) => saying(a, value)));
    this.advance();
  }
  /** The marks that somebody left who has pressed others of them. */
  unticked(marks: Asked[]): Asked[] {
    const isSaid = (a: Asked) => this.answers.has(a.key) && !this.suggested(a);
    return marks.some(isSaid)
      ? marks.filter((a) => a.question.required && !this.answers.has(a.key))
      : [];
  }
  /** Says no to everything that is left, for those who press only what is true. */
  noToRest(marks: Asked[]): void {
    this.session.answerAll(this.unticked(marks).map((a) => saying(a, false)));
    this.advance();
  }

  /**
   * Says that what a model suggested here is right, and goes on. In a row of marks, whoever has
   * pressed one says no to those that are left.
   */
  agree(): void {
    const { asked } = this;
    const row = this.rowOf(asked);
    const right = row.filter(this.suggested).map((a) => saying(a, this.answers.get(a.key)!.value));
    const answers = [...right, ...this.unticked(row).map((a) => saying(a, false))];
    if (answers.length) this.session.answerAll(answers);
    else if (asked && !row.length && this.suggested(asked))
      this.session.answer(asked.question.id, null, asked.target);
    this.advance(true);
  }

  /** What a model suggested for the question that has the keys, or in its row of marks. */
  get suggestion(): Asked | undefined {
    const { asked } = this;
    const row = this.rowOf(asked);
    const all = row.length || !asked ? row : [asked];
    // In a rubric people keep each criterion.
    return all.find((a) => a.question.type !== "rubric" && this.suggested(a));
  }

  /** Brings the question in focus back into view. */
  show(): void {
    this.set({});
  }

  /**
   * Whether going on stops there: at what has to be answered, at what this answer opened, and at
   * what a model suggested. Whoever is at a question that nobody has to answer wants to say more,
   * so the others of its kind follow.
   */
  private isNext(x: Place, after: Asked): boolean {
    if (this.due(x.asked) || this.suggested(x.asked)) return true;
    const isOpened = x.part === this.part && x.asked.question.show_if?.field === after.question.id;
    return isOpened || (!after.question.required && !this.isException(x));
  }
  /** Nobody has to say no to what is an exception, such as "I cannot judge this step". */
  private isException({ part, asked }: Place): boolean {
    const isOptional = ({ question }: Asked) => question.type === "boolean" && !question.required;
    return isOptional(asked) && !this.answers.has(asked.key) && !this.asks(part).every(isOptional);
  }

  /**
   * Goes on after an answer: to its reason, to a question about the same part that it opened, or
   * to the next one on the page that has to be answered or that only a model has answered. After
   * the last one it goes back to the first that still has to be answered, but not to a turn of a
   * conversation that has gone on since. Once nothing has to be answered, whoever asks for more
   * comes to what may be.
   */
  advance(asksForMore = false): void {
    const { asked, part } = this;
    if (!asked) return;
    if (this.fieldOf(asked) === "note") return this.set({ write: "note" });
    const all = this.all();
    const here = this.rowKey(asked);
    const open = (x: Place) =>
      this.rowKey(x.asked) !== here && this.isLeft(x.asked) && !(this.talks && comesLater(x));
    const left = (x: Place) => open(x) && this.isNext(x, asked);
    const comesLater = (x: Place) =>
      (isTurn(part!) && x.part.id === "item") ||
      (x.asked.question.type === "text" && !x.asked.question.required);
    const newest = this.parts.findLast(isTurn);
    const isGone = ({ id }: Part) =>
      newest && ![turnOf(part!.id), turnOf(newest.id)].includes(turnOf(id));
    const next =
      all.find(
        (x) => x.part === part && x.asked.question.show_if?.field === asked.question.id && left(x),
      ) ??
      all.slice(this.placeIn(all) + 1).find(left) ??
      all.find(
        (x) =>
          left(x) &&
          (this.due(x.asked) || this.suggested(x.asked)) &&
          !(isTurn(x.part) && isGone(x.part)),
      ) ??
      (asksForMore ? all.slice(this.placeIn(all) + 1).find(open) : undefined);
    if (!next) return this.set({ done: this.store.getState().move + 1 });
    const to = this.near(next, all, open);
    this.set({ part: to.part.id, question: to.asked.key, write: this.fieldOf(to.asked) });
  }

  /** Answers a question. When one choice is all it takes, the next question gets the focus. */
  answer(asked: Asked, value: unknown): void {
    const before = this.answers.get(asked.key);
    // Pressing what a model suggested says that it is right. Pressing an own answer takes it away.
    const agrees = value === null && this.suggested(asked);
    this.session.answer(asked.question.id, value, asked.target);
    // More of several may follow, but nothing goes together with an answer such as "No harm".
    const isMore =
      asked.question.type === "multiselect" &&
      !asked.question.options?.some((o) => o.alone && (value as string[] | null)?.includes(o.id));
    if (isWritten(asked.question) || isMore) return;
    if (isEmpty(value) && !agrees) return;
    const part = this.parts.find((p) => p.questions.includes(asked));
    this.store.setState({ part: part!.id, question: asked.key });
    // The reason for another answer is mostly another one.
    if (this.answers.get(asked.key)?.note && !agrees && before?.value !== value)
      return this.set({ write: "note" });
    this.advance();
  }

  /**
   * What most steps get as the answer to their first question, which is yes or the first option,
   * with the steps that have no answer yet. Nothing where each of them wants a reason of its own.
   */
  usual(): Usual | null {
    const asked = this.parts
      .filter((p) => p.id.startsWith("messages/"))
      .flatMap((p) => this.asks(p).slice(0, 1));
    const question = asked[0]?.question;
    if (!question?.required || question.explain) return null;
    if (question.type !== "boolean" && question.type !== "select") return null;
    const choice = choicesOf(question)[0];
    const targets = asked.filter((a) => !this.answers.has(a.key)).map((a) => a.target!);
    if (!choice || targets.length < 2) return null;
    return { ...choice, question, targets, isAll: targets.length === asked.length };
  }
  /** Gives all steps without an answer the usual one, and goes on with what is asked after them. */
  answerRest(): void {
    const usual = this.usual();
    if (!usual) return;
    const { question, value, targets } = usual;
    this.session.answerAll(targets.map((target) => ({ question: question.id, target, value })));
    const last = this.parts.findLast((p) => targets.includes(p.id))!;
    this.store.setState({ part: last.id, question: `${question.id}@${last.id}` });
    this.advance();
  }

  /** Answers the question in focus with a key. */
  press(key: string): void {
    const { asked, compared } = this;
    const row = this.rowOf(asked);
    if (row.length) {
      const value = valueOfKey(asked!.question, key);
      if (value !== undefined) this.tickRow(row, value);
      return;
    }
    const step = asked && comparisons(asked.question)[Number(key) - 1];
    // A list on the sheet has a key for its first ten, however long it is.
    const listed = asked && isPressed(asked.question) && asked.question.options;
    const option = listed ? listed[(Number(key) + 9) % 10]?.id : undefined;
    const value =
      asked?.question.type === "preference"
        ? compared && step !== undefined
          ? turned(step, compared)
          : undefined
        : asked && (option ?? valueOfKey(asked.question, key));
    if (!asked || value === undefined) return;
    if (asked.question.type !== "multiselect") return this.answer(asked, value);
    this.answer(
      asked,
      toggled(asked.question.options, this.answers.get(asked.key)?.value, String(value)),
    );
  }
}
