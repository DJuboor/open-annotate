/** What most of the people who labeled an item answered, which is what a review of them starts with. */
import type { Schemas } from "@/api/client";
import { authorsIn } from "../authors";
import type { Payloads, Question, Workspace } from "../types";

type LabelSet = Schemas["LabelSet"];

export interface Vote {
  value: string | boolean | number;
  count: number;
}

export interface Votes {
  /** How many people answered. One person can choose several options. */
  people: number;
  /** The most frequent first. */
  given: Vote[];
}

/** Questions whose answers can be counted. */
export const isCounted = (question: Pick<Question, "type">): boolean =>
  ["select", "multiselect", "boolean", "rating"].includes(question.type);

/** Returns how often each answer was given, or null unless several people answered. */
export function votesOn(sets: LabelSet[], question: Question, target?: string): Votes | null {
  if (!isCounted(question)) return null;
  const given = new Map<Vote["value"], Vote>();
  let people = 0;
  for (const set of sets) {
    if (set.stage !== "annotate") continue;
    const answer = set.annotations.find(
      (a) =>
        a.kind === "answer" &&
        a.class_id === question.id &&
        ((a.data as Payloads["answer"]).target ?? undefined) === target,
    )?.data as Payloads["answer"] | undefined;
    const values = [answer?.value ?? []].flat() as Vote["value"][];
    if (!values.length) continue;
    people += 1;
    for (const value of values) {
      given.set(value, { value, count: (given.get(value)?.count ?? 0) + 1 });
    }
  }
  if (people < 2) return null;
  return { people, given: [...given.values()].sort((a, b) => b.count - a.count) };
}

/**
 * The answer that more people gave than any other, or null when there is none. Of several choices
 * it is each that more than half of the people made, or else those that most of them share.
 */
export function mostSaid(question: Question, votes: Votes): unknown {
  const [first, second] = votes.given;
  if (!first || first.count < 2) return null;
  if (question.type !== "multiselect") return first.count === second?.count ? null : first.value;
  const enough = first.count * 2 > votes.people ? votes.people / 2 : first.count - 1;
  const chosen = votes.given.filter((v) => v.count > enough).map((v) => v.value);
  const options = (question.options ?? []).filter((o) => chosen.includes(o.id));
  // One that stands alone and another one cannot both be right.
  if (options.length > 1 && options.some((o) => o.alone)) return null;
  return options.map((o) => o.id);
}

/** What several people answered to one question, where the answers can be counted. */
interface Counted {
  question: Question;
  target?: string;
  given: Payloads["answer"][];
  /** The same text for answers that say the same. */
  same: (value: unknown) => string;
  /** null where nobody has a majority. */
  most: unknown;
}

const answersTo = ({ id }: Question, labels: Workspace["annotations"]) =>
  labels
    .filter((a) => a.kind === "answer" && a.class_id === id)
    .map((a) => a.data as Payloads["answer"]);

const answerTo = ({ question, target }: Counted, labels: Workspace["annotations"]) =>
  answersTo(question, labels).find((a) => (a.target ?? undefined) === target);

function* countedAnswers(authors: LabelSet[], questions: Question[] = []): Generator<Counted> {
  for (const question of questions) {
    const all = authors.flatMap((s) => answersTo(question, s.annotations));
    for (const target of new Set(all.map((a) => a.target ?? undefined))) {
      const given = all.filter((a) => (a.target ?? undefined) === target);
      const about = { question, given, ...(target && { target }) };
      if (question.type === "preference") {
        // Which one is better counts, not by how much.
        const same = (value: unknown) => String(Math.sign(Number(value)));
        if (given.length < 2) continue;
        const [first, second] = ["-1", "0", "1"]
          .map((side) => given.filter((a) => same(a.value) === side))
          .sort((a, b) => b.length - a.length);
        const most = first!.length > second!.length ? first![0]!.value : null;
        yield { ...about, same, most };
      } else {
        const votes = votesOn(authors, question, target);
        const same = (value: unknown) => JSON.stringify([value].flat().sort());
        if (votes) yield { ...about, same, most: mostSaid(question, votes) };
      }
    }
  }
}

export interface Start {
  question: string;
  target?: string;
  /** null where nobody has a majority. The reviewer answers that. */
  value: unknown;
  note?: string;
}

/** Whether nobody has decided anything yet in a review of the work of several people. */
export function isFreshReview({ others, work }: Workspace): boolean {
  if (work?.stage !== "review" || work.version || authorsIn(others).length < 2) return false;
  return !wasAccepted({ others });
}

/** Whether an earlier review decided about the labels. */
export const wasAccepted = ({ others }: Pick<Workspace, "others">): boolean =>
  others.some((s) => s.stage === "review" && s.state === "submitted");

/**
 * Where such a review starts differently from the labels it was given, which are those of one of
 * them: with what most of them answered, and nothing where that is tied.
 */
export function startOf(workspace: Workspace): Start[] {
  const { others, annotations, label_schema: schema } = workspace;
  if (!isFreshReview(workspace)) return [];
  const authors = authorsIn(others);
  return [...countedAnswers(authors, schema.questions)].flatMap((counted) => {
    const { question, target, given, same, most } = counted;
    const now = answerTo(counted, annotations);
    if (most === null ? !now : now && same(now.value) === same(most)) return [];
    const by = given.find((a) => most !== null && same(a.value) === same(most) && a.note);
    const about = { ...(target && { target }), ...(by?.note && { note: by.note }) };
    return [{ question: question.id, value: most, ...about }];
  });
}

/** Those who answered otherwise than most people. Nobody, where that says nothing about anybody. */
export function unlikeMost({ others, label_schema: schema }: Workspace): LabelSet[] {
  const authors = authorsIn(others);
  const decided = [...countedAnswers(authors, schema.questions)].filter((c) => c.most !== null);
  const found = authors.filter((s) =>
    decided.some((counted) => {
      const theirs = answerTo(counted, s.annotations);
      return !theirs || counted.same(theirs.value) !== counted.same(counted.most);
    }),
  );
  return found.length < authors.length ? found : [];
}
