/**
 * What several people said differently about a task, and the labels under review. The server finds
 * where people differ, see disputes.py. This says which of their versions the labels have now, and
 * changes the labels to another one.
 */
import type { Schemas } from "@/api/client";
import { paint, segmentsIn, shared } from "../audio/segments";
import { chainsOf, linksOf } from "../order";
import { type Answers, answerIn, answersIn, isAsked, isShown } from "../required";
import { joining, linkOf, sameLinks, thingsIn } from "../same";
import type { Draft } from "../session";
import {
  type Attribute,
  isTrack,
  type Label,
  type Labels,
  newId,
  type Payloads,
  type Question,
  type Workspace,
} from "../types";
import { partsOf } from "../video/tracks";

export type Dispute = Schemas["DisputeOut"];

/** Instead of a version: people answered differently, and the labels here have no answer yet. */
export const UNSAID = -2;
export type Voice = Schemas["VoiceOut"];
/** Labels that are one thing, by whose they are. */
type Ids = Readonly<Record<string, readonly string[]>>;
type Read = Pick<Labels, "get">;
type Answer = Extract<Label, { kind: "answer" }>;

/** The same text for what says the same: no box is ticked where nothing was said, for example. */
export function plain(
  field: Pick<Attribute | Question, "type"> | undefined,
  value: unknown,
): string {
  if (field?.type === "boolean") return String(!!value);
  if (value == null || value === "" || (Array.isArray(value) && !value.length)) return "";
  if (field?.type === "preference") return String(Math.sign(Number(value))); // not by how much
  if (field?.type === "multiselect") return JSON.stringify([value].flat().sort());
  return typeof value === "string" ? value.trim() : JSON.stringify(value);
}

const written = new WeakMap<object, string>();
/** The place of a label as text, to compare it: not what is said there. */
function placeIn({ kind, data }: Label): string {
  let text = written.get(data);
  if (text === undefined) {
    const { text: _, ...place } = data as Payloads["segment"];
    text = JSON.stringify(place, (_, v) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
        : v,
    );
    written.set(data, text);
  }
  return `${kind} ${text}`;
}

const FEW = 8; // numbers that can be read at once

export const wordsOf = (labels: readonly Label[]): string =>
  labels
    .map((l) => (l.kind === "segment" && l.data.text?.trim()) || "")
    .filter(Boolean)
    .join(" ");

export class Versions {
  /** Everybody's labels, by the id of their work. */
  private readonly sets: ReadonlyMap<string, Labels>;
  /** Whose labels the review started from. They keep their ids in it. */
  private readonly base: string | null;

  /** @param shown Whose labels somebody chose to look at. */
  constructor(
    private readonly workspace: Workspace,
    shown: string | null,
  ) {
    this.sets = new Map(
      workspace.others.map((set) => [
        set.assignment_id,
        new Map((set.annotations as Label[]).map((l) => [l.id, l])),
      ]),
    );
    const { work, annotations, others } = workspace;
    // Who looks at what somebody else decided is not told what that started from.
    const isIn = new Set(annotations.map((a) => a.id));
    // Who began from the same suggestions shares some of their ids, and only one person has all.
    const sharedBy = (o: (typeof others)[number]) =>
      o.annotations.filter((a) => isIn.has(a.id)).length;
    const [like] = others
      .filter((o) => o.stage === "annotate" && sharedBy(o))
      .sort((a, b) => sharedBy(b) - sharedBy(a));
    this.base = shown ?? work?.based_on ?? workspace.shown ?? like?.assignment_id ?? null;
  }

  private get schema() {
    return this.workspace.label_schema;
  }

  /**
   * What a label of theirs is called here. People who began from the same suggestions have labels
   * with the same ids, which need not be the same thing any more.
   */
  private idOf(who: string, id: string): string {
    if (who === this.base) return id;
    const [mine, other] = [id, who].map((text) => BigInt(`0x${text.slice(24)}`)) as [
      bigint,
      bigint,
    ];
    return id.slice(0, 24) + (mine ^ other).toString(16).padStart(12, "0");
  }

  /** The labels here that are this thing. */
  here(ids: Ids, labels: Read): Label[] {
    const all = Object.entries(ids).flatMap(([who, some]) => some.map((id) => this.idOf(who, id)));
    const found = [...new Set(all)].flatMap((id) => labels.get(id) ?? []);
    return found.sort((a, b) => startOf(a) - startOf(b));
  }

  /** What one of them has for it. */
  theirs(ids: Ids, who: string): Label[] {
    return (ids[who] ?? []).flatMap((id) => this.sets.get(who)?.get(id) ?? []);
  }

  /** Whose version is taken, of those who said the same. */
  private oneOf({ by }: Voice): string {
    return by.find((who) => who === this.base) ?? by[0]!;
  }

  /** What one of these has for it, as they drew or wrote it. */
  versionOf(dispute: Dispute, voice: Voice): Label[] {
    return this.theirs(dispute.labels, this.oneOf(voice));
  }

  attribute(dispute: Dispute): Attribute | undefined {
    const owner = this.schema.classes?.find((c) => c.id === dispute.class_id);
    return owner?.attributes?.find((a) => a.id === dispute.name);
  }

  question(dispute: Dispute): Question | undefined {
    return this.schema.questions?.find((q) => q.id === dispute.class_id);
  }

  // --- What the labels say now ---------------------------------------------------------------

  /**
   * Which version the labels have: its place in `said`, -1 for one that nobody said, or UNSAID as
   * long as there is no answer. null where the question does not come up, such as what is written on
   * a thing that is not there.
   */
  now(dispute: Dispute, labels: Labels): number | null {
    const { about, said, labels: ids, class_id, name, joins, time_ms } = dispute;
    const mine = this.here(ids, labels);
    const [one, more] = mine;
    const saidBy = (is: (who: string) => boolean) => said.findIndex((v) => v.by.some(is));
    const saying = (value: unknown) => said.findIndex((v) => v.value === value);
    switch (about) {
      case "there":
        return said.findIndex((v) => (v.value !== null) === !!one);
      case "class":
        if (!one) return null;
        return mine.every((l) => l.class_id === one.class_id) ? saying(one.class_id) : -1;
      case "attribute": {
        const asked = this.attribute(dispute);
        if (!one || one.class_id !== class_id || !asked) return null;
        if (!isShown(asked.show_if, (id) => one.attributes[id])) return null;
        const value = (l: Label | undefined) => plain(asked, l?.attributes[name!]);
        const at = saidBy((who) => value(this.theirs(ids, who)[0]) === value(one));
        return at < 0 && one.attributes[name!] == null ? UNSAID : at;
      }
      case "words":
        return one ? saidBy((who) => wordsOf(this.theirs(ids, who)) === wordsOf(mine)) : null;
      case "place": {
        if (!one || more) return null;
        const read = name === "when" ? this.timesIn : placeIn;
        return saidBy((who) => this.theirs(ids, who).some((l) => read(l) === read(one)));
      }
      case "relation": {
        const [[a], [b]] = [this.here(joins[0]!, labels), this.here(joins[1]!, labels)];
        if (!a || !b) return null;
        const names = this.between(labels, a.id, b.id);
        const at = said.findIndex((v) => names.has(v.value as string));
        return at >= 0 ? at : saying(null);
      }
      case "order": {
        const places = this.placesIn(ids, (who, id) => this.idOf(who, id));
        const isHere = new Set([...labels.keys()].flatMap((id) => places.get(id) ?? []));
        const read = (all: Labels, of: ReadonlyMap<string, number>) =>
          JSON.stringify(
            this.chains(all, class_id!)
              .map((chain) => chain.flatMap((id) => of.get(id) ?? []).filter((i) => isHere.has(i)))
              .filter((chain) => chain.length > 1)
              .sort(([a], [b]) => a! - b!),
          );
        const order = read(labels, places);
        return saidBy((who) => {
          const theirs = new Map(ids[who]?.map((id, i) => [id, i]));
          return read(this.sets.get(who) ?? new Map(), theirs) === order;
        });
      }
      case "part": {
        const [start, end] = time_ms!;
        const there = this.parts(labels).filter((s) => shared(s, { start, end }) > 0);
        const isWhole =
          there.length === 1 && there[0]!.start <= start + 1 && there[0]!.end >= end - 1;
        if (there.length && !isWhole) return -1;
        return saying(there[0]?.label.class_id ?? null);
      }
      case "answer": {
        const asked = this.question(dispute);
        const answers = answersIn(labels);
        const target = dispute.target ?? undefined;
        if (!asked || !isAsked(asked, answers, target)) return null;
        const value = (all: Answers) => {
          const given = answerIn(all, asked.id, target)?.value;
          return given == null ? "" : plain(asked, given); // no answer is no "no"
        };
        const at = saidBy((who) => value(this.answers(who)) === value(answers));
        return at < 0 && !value(answers) ? UNSAID : at;
      }
    }
  }

  /** What the labels say about it, like the value of a voice. null for nothing, or for a place. */
  value(dispute: Dispute, labels: Labels): unknown {
    const { about, labels: ids, class_id, name, joins, time_ms, target } = dispute;
    const mine = this.here(ids, labels);
    switch (about) {
      case "there":
        return mine[0] ? class_id : null;
      case "class":
        return mine[0]?.class_id ?? null;
      case "attribute":
        return mine[0]?.attributes[name!] ?? null;
      case "words":
        return wordsOf(mine) || null;
      case "relation": {
        const [[a], [b]] = [this.here(joins[0]!, labels), this.here(joins[1]!, labels)];
        return (a && b && [...this.between(labels, a.id, b.id)][0]) ?? null;
      }
      case "part": {
        const [start, end] = time_ms!;
        const there = this.parts(labels).filter((s) => shared(s, { start, end }) > 0);
        return there.length === 1 ? there[0]!.label.class_id : null;
      }
      case "answer":
        return answerIn(answersIn(labels), class_id!, target ?? undefined)?.value ?? null;
      default:
        return null;
    }
  }

  /** When a track is in view, as text to compare it. */
  private timesIn = ({ data }: Label): string => {
    const parts = isTrack(data) ? partsOf(data, (this.workspace.item.frame_count ?? 1) - 1) : [];
    return parts.flatMap(({ hidden, from, to }) => (hidden ? [] : `${from}–${to}`)).join();
  };

  private answers(who: string): Answers {
    return answersIn(this.sets.get(who) ?? new Map());
  }

  /** The relations that join two labels, or other mentions of the same two things. */
  private between(labels: Labels, a: string, b: string): ReadonlySet<string> {
    const things = thingsIn(labels, this.schema);
    const is = (one: string, end: string) => one === end || !!things.get(one)?.ids.includes(end);
    const same = this.schema.relations?.filter((r) => r.means === "same") ?? [];
    return new Set([
      ...(things.get(a)?.ids.includes(b) ? same.map((r) => r.id) : []),
      ...[...labels.values()].flatMap((l) =>
        l.kind === "relation" && is(a, l.data.source) && is(b, l.data.target) ? l.class_id : [],
      ),
    ]);
  }

  private chains(labels: Labels, order: string): string[][] {
    return chainsOf(linksOf(labels.values(), order));
  }

  /** Which thing each label of an order is. Everybody has the same things in the same places. */
  private placesIn(ids: Ids, called: (who: string, id: string) => string): Map<string, number> {
    return new Map(
      Object.entries(ids).flatMap(([who, all]) =>
        all.map((id, i) => [called(who, id), i] as const),
      ),
    );
  }

  /** What is labeled in equal parts. */
  private parts(labels: Labels) {
    const all = this.schema.classes?.filter((c) => c.part_ms ?? this.schema.part_ms) ?? [];
    const inParts = new Set(all.map((c) => c.id));
    return segmentsIn(labels.values()).filter((s) => inParts.has(s.label.class_id));
  }

  // --- Changing them to what somebody said -----------------------------------------------------

  take(dispute: Dispute, voice: Voice, labels: Labels, draft: Draft): void {
    const { about, labels: ids, class_id, joins, time_ms } = dispute;
    const mine = this.here(ids, labels);
    const [one] = mine;
    const who = this.oneOf(voice);
    const theirs = this.theirs(ids, who);
    const [their] = theirs;
    switch (about) {
      case "there":
        if (voice.value === null) for (const { id } of mine) draft.remove(id);
        else if (!one) this.add(dispute, voice, labels, draft);
        return;
      case "class":
        for (const label of mine)
          draft.put(this.as(voice.value as string, label, mine.length === 1 ? their : undefined));
        return;
      case "attribute":
        if (one) draft.put({ ...one, attributes: this.withValue(dispute, one, their) } as Label);
        return;
      case "words":
        // The turns stay where others point to them, and are cut as whoever wrote this cut them.
        theirs.forEach((label, i) => {
          if (label.kind !== "segment" || !one) return;
          const at = mine[i];
          const data =
            mine.length === 1 && theirs.length === 1 ? (one.data as typeof label.data) : label.data;
          draft.put({
            ...(at ?? label),
            ...{ id: at?.id ?? this.idOf(who, label.id), class_id: one.class_id, kind: "segment" },
            data: { ...data, text: label.data.text },
          } as Label);
        });
        for (const { id } of mine.slice(theirs.length)) draft.remove(id);
        return;
      case "place":
        if (one && their) draft.put(movedTo(one, their));
        return;
      case "relation": {
        const [a, b] = [this.here(joins[0]!, labels), this.here(joins[1]!, labels)];
        const isSame = this.schema.relations?.some((r) => r.id === class_id && r.means === "same");
        if (isSame) this.same(a, b, voice.value !== null, labels, draft);
        else if (a[0] && b[0]) this.link(dispute, voice, a[0].id, b[0].id, labels, draft);
        return;
      }
      case "order":
        this.order(dispute, who, labels, draft);
        return;
      case "part": {
        const [start, end] = time_ms!;
        paint(draft, this.parts(labels), { start, end }, voice.value as string | null);
        return;
      }
      case "answer":
        this.answer(dispute, who, labels, draft);
        return;
    }
    about satisfies never;
  }

  /** A label of theirs as one of these. Whoever takes it says that it is right. */
  private brought(who: string, label: Label): Label {
    const edited = label.edited || label.source !== "human";
    return { ...label, id: this.idOf(who, label.id), edited };
  }

  /** Puts a thing in that was missing, with what it was joined to where it comes from. */
  private add(dispute: Dispute, voice: Voice, labels: Labels, draft: Draft): void {
    const kind = voice.value as string;
    const called = (one: string) => this.theirs(dispute.labels, one)[0]?.class_id === kind;
    const who = voice.by.find(called) ?? this.oneOf(voice);
    for (const label of this.theirs(dispute.labels, who))
      draft.put(this.as(kind, this.brought(who, label)));
    const joined = new Set<string>();
    for (const { by, class_id, source, target } of dispute.links) {
      const means = this.schema.relations?.find((r) => r.id === class_id)?.means;
      const [[a], [b]] = [this.here(source, draft), this.here(target, draft)];
      // One link is enough to say that a thing is the same as all the others.
      if (!by.includes(who) || !a || !b || (means === "same" && joined.has(class_id))) continue;
      joined.add(class_id);
      if (means === "order") insert(draft, labels, class_id, a.id, b.id);
      else draft.put(linkOf(class_id, a.id, b.id));
    }
  }

  /** A label with this class. What belongs to the class comes from a label that has it. */
  private as(classId: string, label: Label, from?: Label): Label {
    const owner = this.schema.classes?.find((c) => c.id === classId);
    const known = new Set(owner?.attributes?.map((a) => a.id));
    const attributes = Object.fromEntries(
      Object.entries({ ...label.attributes, ...from?.attributes }).filter(([id]) => known.has(id)),
    );
    const fits = !from || (owner?.kinds as string[] | undefined)?.includes(label.kind);
    const shape = fits ? {} : { kind: from.kind, data: from.data };
    return { ...label, ...shape, class_id: classId, attributes } as Label;
  }

  /** One value from a label of theirs, and what is asked only because of it. */
  private withValue({ class_id, name }: Dispute, mine: Label, from: Label | undefined) {
    const values: Record<string, unknown> = {
      ...mine.attributes,
      [name!]: from?.attributes[name!],
    };
    for (const { id, show_if } of this.schema.classes?.find((c) => c.id === class_id)?.attributes ??
      [])
      if (show_if && values[id] == null && isShown(show_if, (field) => values[field]))
        values[id] = from?.attributes[id];
    return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
  }

  /** Makes two groups of mentions one thing, or two. */
  private same(a: Label[], b: Label[], isOne: boolean, labels: Labels, draft: Draft): void {
    if (!a[0] || !b[0]) return;
    if (isOne) {
      for (const link of joining(labels, this.schema, [a[0].id, b[0].id]) ?? []) draft.put(link);
      return;
    }
    const all = thingsIn(labels, this.schema).get(a[0].id)?.ids ?? [];
    const [out, left] = [b.map((l) => l.id), new Map(labels)];
    for (const link of sameLinks(labels, this.schema)) {
      const ends = [link.data.source, link.data.target];
      if (!ends.some((id) => all.includes(id))) continue;
      if (ends.every((id) => out.includes(id)) || !ends.some((id) => out.includes(id))) continue;
      draft.remove(link.id);
      left.delete(link.id);
    }
    // What hung together only by the links that are gone still does.
    for (const group of [all.filter((id) => !out.includes(id)), out])
      for (const link of joining(left, this.schema, group) ?? []) draft.put(link);
  }

  /** Joins two labels with the relation that somebody chose, or with none. */
  private link(
    { said }: Dispute,
    { value }: Voice,
    source: string,
    target: string,
    labels: Labels,
    draft: Draft,
  ): void {
    const things = thingsIn(labels, this.schema);
    const is = (one: string, end: string) => one === end || !!things.get(one)?.ids.includes(end);
    const questioned = new Set(said.map((v) => v.value));
    for (const l of labels.values())
      if (l.kind === "relation" && l.class_id !== value && questioned.has(l.class_id))
        if (is(source, l.data.source) && is(target, l.data.target)) draft.remove(l.id);
    if (value && !this.between(labels, source, target).has(value as string))
      draft.put(linkOf(value as string, source, target));
  }

  /** Puts things into the order that somebody gave them. What they do not have stays in its place. */
  private order(
    { labels: ids, class_id }: Dispute,
    who: string,
    labels: Labels,
    draft: Draft,
  ): void {
    const places = this.placesIn(ids, (one, id) => this.idOf(one, id));
    const called = new Map([...places].filter(([id]) => labels.has(id)).map(([id, i]) => [i, id]));
    const chains = this.chains(this.sets.get(who) ?? new Map(), class_id!).map((chain) =>
      chain.flatMap((id) => called.get(ids[who]?.indexOf(id) ?? -1) ?? []),
    );
    for (const chain of this.chains(labels, class_id!))
      chain.forEach((id, i) => {
        if (places.has(id)) return;
        const before = chain[i - 1];
        const into = before && chains.find((c) => c.includes(before));
        if (into) into.splice(into.indexOf(before) + 1, 0, id);
        else chains[0]?.unshift(id);
      });
    const wanted = new Map(chains.flatMap((c) => c.slice(1).map((id, i) => [c[i]!, id] as const)));
    for (const { id, data } of linksOf(labels.values(), class_id!))
      if (wanted.get(data.source) === data.target) wanted.delete(data.source);
      else draft.remove(id);
    for (const [before, after] of wanted) draft.put(linkOf(class_id!, before, after));
  }

  /**
   * The labels that have another number in some version of an order, with the number that each
   * version gives them. Of many only those that also come after another label: the rest only moved
   * up or down because of these.
   */
  steps(dispute: Dispute, labels: Labels): Map<string, (number | undefined)[]> {
    const versions = dispute.said.map((voice) => {
      const then = new Map(labels);
      const draft = {
        get: (id: string) => then.get(id),
        put: (label: Label) => void then.set(label.id, label),
        remove: (id: string) => void then.delete(id),
      };
      this.take(dispute, voice, labels, draft);
      const chains = this.chains(then, dispute.class_id!);
      return new Map(
        chains.flatMap((c) => c.map((id, i) => [id, { step: i + 1, after: c[i - 1] }] as const)),
      );
    });
    const differIn = (what: "step" | "after") => (id: string) =>
      new Set(versions.map((version) => version.get(id)?.[what])).size > 1;
    const all = [...labels.keys()].filter(differIn("step"));
    const shown = all.length > FEW ? all.filter(differIn("after")) : all;
    return new Map(shown.map((id) => [id, versions.map((version) => version.get(id)?.step)]));
  }

  /** Gives an answer of theirs, and the ones to what is asked only because of it. */
  private answer(dispute: Dispute, who: string, labels: Labels, draft: Draft): void {
    const [theirs, mine] = [this.answers(who), new Map(answersIn(labels))];
    const give = ({ id: question }: Question, target: string | undefined) => {
      const data = answerIn(theirs, question, target);
      const there = [...labels.values()].find(
        (l): l is Answer =>
          l.kind === "answer" && l.class_id === question && (l.data.target ?? undefined) === target,
      );
      const key = target ? `${question}@${target}` : question;
      if (!data) {
        mine.delete(key);
        if (there) draft.remove(there.id);
        return;
      }
      mine.set(key, data);
      const made = { source: "human", confidence: null, edited: false, attributes: {} } as const;
      draft.put({
        ...(there ?? { ...made, id: newId() }),
        class_id: question,
        kind: "answer",
        data,
      });
    };
    const target = dispute.target ?? undefined;
    const asked = this.question(dispute);
    if (!asked) return;
    give(asked, target);
    for (const question of this.schema.questions ?? [])
      if (question.show_if?.field === asked.id && !answerIn(mine, question.id, target))
        if (isAsked(question, mine, target) && answerIn(theirs, question.id, target))
          give(question, target);
  }
}

const startOf = (label: Label): number => (label.kind === "segment" ? label.data.start_ms : 0);

/** A label at the place of another one. What is said there stays. */
function movedTo(label: Label, { kind, data }: Label): Label {
  const words = label.kind === "segment" ? { text: label.data.text } : {};
  return { ...label, kind, data: { ...data, ...words } } as Label;
}

/** Puts one label behind another where one of them is new, and what was between them after it. */
function insert(draft: Draft, labels: Labels, type: string, before: string, after: string): void {
  const links = linksOf(labels.values(), type);
  const isNew = (id: string) => !links.some(({ data }) => data.source === id || data.target === id);
  const [next, last] = [
    links.find((l) => l.data.source === before),
    links.find((l) => l.data.target === after),
  ];
  if (isNew(after) && next) {
    draft.remove(next.id);
    draft.put(linkOf(type, after, next.data.target));
  } else if (isNew(before) && last) {
    draft.remove(last.id);
    draft.put(linkOf(type, last.data.source, before));
  } else if (next || last) return;
  draft.put(linkOf(type, before, after));
}
