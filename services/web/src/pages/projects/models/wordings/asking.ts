/**
 * Asks a model about one picture or text after another, and keeps what it found. One wording of each class
 * is asked at a time, next to the first ones of the others, as a run does it: what else a model is
 * asked for changes how sure it is.
 */
import { http } from "@/api/client";
import { messageOf } from "@/ui";
import type { Find } from "./score";
import { boxOf } from "./spans";

/** More would only wait in front of the model. */
const AT_ONCE = 3;
/** A model that somebody has to load first may miss the first answers, so each gets a second try. */
const TRIES = 2;
/** So many failures after each other are no accident. */
const GIVE_UP = 6;

interface Answer {
  finds: Find[][]; // for each name of the round
  unknown: number[];
}

const keyOf = (round: string[]): string => JSON.stringify(round);

export class Asking {
  private answers = new Map<string, Map<string, Answer>>();
  /** What a wording found last, also next to others than now. */
  private last = new Map<string, Find[]>();
  private failed = new Map<string, number>(); // how often
  private running = new Set<string>();
  private inARow = 0;
  private rounds: string[][] = [];
  private pictures: string[] = [];
  private classIds: string[] = [];
  private listeners = new Set<() => void>();
  /** Counts up with every change, for React. */
  version = 0;
  problem: string | null = null;

  constructor(private modelId: string) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /**
   * Asks for what is not known yet of these rounds, and forgets about others.
   * @param classIds The classes that the names of a round stand for.
   */
  want(rounds: string[][], pictures: string[], classIds: string[]): void {
    this.rounds = rounds;
    this.classIds = classIds;
    this.pictures = pictures;
    this.pump();
  }

  again(): void {
    this.failed.clear();
    this.inARow = 0;
    this.problem = null;
    this.changed();
    this.pump();
  }

  /** What the nth name of a round found in a picture. It is null while nobody has asked. */
  found(round: string[], n: number, picture: string): Find[] | null {
    return this.answers.get(keyOf(round))?.get(picture)?.finds[n] ?? null;
  }

  before(name: string, picture: string): Find[] {
    return this.last.get(`${picture} ${name}`) ?? [];
  }

  isUnknown(round: string[], n: number): boolean {
    const [answer] = this.answers.get(keyOf(round))?.values() ?? [];
    return !!answer?.unknown.includes(n);
  }

  /** Pictures without an answer that nobody asks for any more. */
  get failures(): number {
    const enough = this.inARow >= GIVE_UP ? 1 : TRIES;
    const given = [...this.failed].filter(([, tries]) => tries >= enough);
    return new Set(given.map(([id]) => id.split(" ", 1)[0])).size;
  }

  private next(): { round: string[]; picture: string; id: string } | null {
    if (this.inARow >= GIVE_UP) return null;
    for (let tried = 0; tried < TRIES; tried++)
      for (const picture of this.pictures)
        for (const round of this.rounds) {
          const key = keyOf(round);
          const id = `${picture} ${key}`;
          if (this.running.has(id) || (this.failed.get(id) ?? 0) !== tried) continue;
          if (!this.answers.get(key)?.has(picture)) return { round, picture, id };
        }
    return null;
  }

  private pump(): void {
    while (this.running.size < AT_ONCE) {
      const job = this.next();
      if (!job) return;
      this.running.add(job.id);
      void this.ask(job.round, job.picture, job.id);
    }
  }

  private async ask(round: string[], picture: string, id: string): Promise<void> {
    try {
      const { data } = await http.POST("/tasks/{task_id}/words", {
        params: { path: { task_id: picture } },
        body: { model_connection_id: this.modelId, words: round, class_ids: this.classIds },
      });
      const finds: Find[][] = round.map(() => []);
      for (const { n, box, span, confidence } of data!.found)
        finds[n]?.push({ box: span ? boxOf(span) : box!, confidence });
      const key = keyOf(round);
      const known = this.answers.get(key) ?? new Map<string, Answer>();
      this.answers.set(key, known.set(picture, { finds, unknown: data!.unknown }));
      for (const [n, name] of round.entries()) this.last.set(`${picture} ${name}`, finds[n]!);
      this.failed.delete(id);
      this.inARow = 0;
    } catch (error) {
      this.failed.set(id, (this.failed.get(id) ?? 0) + 1);
      this.inARow++;
      this.problem = messageOf(error);
    }
    this.running.delete(id);
    this.changed();
    this.pump();
  }

  private changed(): void {
    this.version++;
    for (const listener of this.listeners) listener();
  }
}

const open = new Map<string, Asking>();

/** What a model was asked in this project, also before somebody went to another page. */
export function askingOf(projectId: string, modelId: string): Asking {
  const key = `${projectId} ${modelId}`;
  const known = open.get(key) ?? new Asking(modelId);
  open.set(key, known);
  return known;
}

/** The names for each round: the nth wording of each class, or the first one of those that have no more. */
export const roundsOf = (classes: { words: { text: string }[] }[]): string[][] =>
  Array.from({ length: Math.max(0, ...classes.map((c) => c.words.length)) }, (_, n) =>
    classes.map((c) => (c.words[n] ?? c.words[0]!).text),
  );
