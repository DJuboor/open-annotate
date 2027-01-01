/** What the wordings found, put together for the items and for the numbers beside them. */
import { useMemo, useSyncExternalStore } from "react";
import type { Schemas } from "@/api/client";
import type { Modality } from "@/ui";
import { nounOf } from "../../workflow";
import { type Asking, roundsOf } from "./asking";
import type { Wanted } from "./draft";
import {
  type Count,
  compare,
  each,
  type Find,
  isNew,
  type Marked,
  propose,
  type Rules,
  range,
  sum,
  sureEnough,
  USUAL,
  work,
} from "./score";

export type Picture = Schemas["PictureToTry"];
/** What an item is called here: picture, text or chat. */
export const thingOf = (modality: Modality): string =>
  modality === "image" ? "picture" : nounOf(modality);

/** What words are tried on, and what people marked in it. */
export type ToTry = Pick<Picture, "task_id" | "is_finished" | "unsure"> & { marked: Marked[] };
/** A find, and which wording of its class it is from. */
export type Hit = Find & { word: number };

/** From how many finished items on they say which wording is better. */
export const ENOUGH_FINISHED = 10;

interface Seen {
  /** For each wording, what it finds alone. */
  words: Hit[][];
  /** Which of them were asked as a run would ask now, and not only next to others before. */
  isFresh: boolean[];
  /** All of them together, each thing once. */
  all: Hit[];
}

export interface WordNumbers {
  asked: number;
  isUnknown: boolean;
  hasFailed: boolean;
  /** In the items to choose by, when enough are finished. */
  count: Count | null;
  finds: number;
  /** What no other wording of the class finds. Null when there is no other. */
  only: number | null;
}
export interface ClassNumbers {
  limit: number;
  /** The model says how sure it is, so that a limit does something. */
  isScored: boolean;
  proposal: number | null;
  words: WordNumbers[];
  /** In the items that nobody chose by. */
  count: Count | null;
  range: [number, number] | null;
  items: number;
}

export interface Results {
  seen: Map<string, Seen[]>; // by task, for each class
  classes: ClassNumbers[];
  canCompare: boolean;
  choosing: number;
  reporting: number;
  asked: number;
  total: { work: number; range: [number, number] | null } | null;
}

export function useAsked(asking: Asking): number {
  return useSyncExternalStore(asking.subscribe, () => asking.version);
}

export function useResults(
  asking: Asking,
  items: ToTry[],
  classes: Wanted[],
  limits: Record<string, number>,
  rules: Rules,
): Results {
  const version = useAsked(asking);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the version stands for the answers
  const seen = useMemo(() => {
    const rounds = roundsOf(classes);
    return new Map(
      items.map((p) => [
        p.task_id,
        classes.map((c, n): Seen => {
          const answers = c.words.map((_, w) => asking.found(rounds[w]!, n, p.task_id));
          const words = c.words.map(({ text }, word) =>
            (answers[word] ?? asking.before(text, p.task_id)).map((f) => ({ ...f, word })),
          );
          return {
            words,
            isFresh: answers.map((a) => a !== null),
            all: words.length > 1 ? each(words.flat(), rules) : words.flat(),
          };
        }),
      ]),
    );
  }, [asking, version, items, classes, rules]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the version also stands for failures
  return useMemo(() => {
    const finished = items.filter((p) => p.is_finished);
    const canCompare = finished.length >= ENOUGH_FINISHED;
    const [choosing, reporting] = [0, 1].map((half) => finished.filter((_, n) => n % 2 === half));
    const at = (p: ToTry, n: number): Seen => seen.get(p.task_id)![n]!;
    const isAsked = (p: ToTry, n: number): boolean => at(p, n).isFresh.every(Boolean);
    const of = (p: ToTry, c: Wanted) => ({
      marked: p.marked.filter((m) => m.class_id === c.id),
      isUnsure: p.unsure.includes(c.id),
    });
    const rounds = roundsOf(classes);
    const numbers = classes.map((c, n): ClassNumbers & { counts: Map<string, Count> } => {
      // A wording that somebody just typed moves the limit once it is known everywhere.
      const isKnown = c.words.map((_, w) => choosing!.every((p) => at(p, n).isFresh[w]));
      const known = (p: ToTry) =>
        each(
          at(p, n)
            .words.flat()
            .filter((f) => isKnown[f.word]),
          rules,
        );
      const isScored = !items.some((p) => at(p, n).all.some((f) => f.confidence === null));
      const proposal =
        canCompare && isScored && isKnown.some(Boolean)
          ? propose(
              choosing!.map((p) => ({ ...of(p, c), finds: known(p) })),
              rules,
            )
          : null;
      const limit = limits[c.id] ?? proposal ?? USUAL;
      const count = (p: ToTry, finds: Hit[]): Count => {
        const { marked, isUnsure } = of(p, c);
        return compare(sureEnough(finds, limit), marked, isUnsure, rules);
      };
      const words = c.words.map((_, w): WordNumbers => {
        const asked = items.filter((p) => at(p, n).isFresh[w]);
        const judged = choosing!.filter((p) => at(p, n).isFresh[w]);
        const mine = asked.map((p) => sureEnough(at(p, n).words[w]!, limit));
        const others = asked.map((p) =>
          sureEnough(
            at(p, n)
              .words.filter((_, other) => other !== w)
              .flat(),
            limit,
          ),
        );
        return {
          asked: asked.length,
          isUnknown: asking.isUnknown(rounds[w]!, n),
          hasFailed: asking.failures > 0,
          count:
            canCompare && judged.length
              ? sum(judged.map((p) => count(p, at(p, n).words[w]!)))
              : null,
          finds: mine.reduce((all, finds) => all + finds.length, 0),
          only:
            c.words.length > 1
              ? mine.reduce(
                  (all, f, i) => all + f.filter((x) => isNew(x, others[i]!, rules)).length,
                  0,
                )
              : null,
        };
      });
      const reported = reporting!.filter((p) => isAsked(p, n));
      const counts = new Map(reported.map((p) => [p.task_id, count(p, at(p, n).all)]));
      const list = [...counts.values()];
      return {
        ...{ limit, isScored, proposal, words, counts, items: reported.length },
        count: canCompare && list.length ? sum(list) : null,
        range: canCompare && list.length ? range(list) : null,
      };
    });
    const together = reporting!
      .filter((p) => numbers.every((n) => n.counts.has(p.task_id)))
      .map((p) => sum(numbers.map((n) => n.counts.get(p.task_id)!)));
    const isKnown = canCompare && classes.length > 0 && together.length === reporting!.length;
    const left = isKnown ? work(sum(together)) : null;
    return {
      ...{ seen, canCompare, classes: numbers },
      choosing: choosing!.length,
      reporting: reporting!.length,
      asked: items.filter((p) => classes.every((_, n) => isAsked(p, n))).length,
      total: left === null ? null : { work: left, range: range(together) },
    };
  }, [asking, version, seen, items, classes, limits, rules]);
}
