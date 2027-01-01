/** Whether models understand words that somebody typed for them as a sentence, in one line. */
import type { Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { useCan } from "./me";

const LEAST = 3; // words, as SENTENCE_WORDS on the server

export const isSentence = (words: string): boolean => words.trim().split(/\s+/).length >= LEAST;

/** "falcon-perception" → "Falcon Perception" */
const titled = (model: string): string =>
  model.replace(/(^|-)(\w)/g, (_, dash, first) => (dash && " ") + first.toUpperCase());

/**
 * What reads sentences in a model server that finds things by name. null is for a detector without
 * it, and undefined where nobody asks such a server.
 */
export type SentenceModel = string | null | undefined;

export function sentenceModelOf(models: readonly Schemas["ModelOut"][]): SentenceModel {
  const able = models
    .filter((m) => m.kind === "http")
    .flatMap((m) => m.capabilities)
    .filter((c) => c.task === "detect" && c.modalities.includes("image") && !c.classes?.length);
  return able.length ? (able.find((c) => c.sentences)?.sentences ?? null) : undefined;
}

const show = (line: HTMLElement | null): void => line?.scrollIntoView({ block: "nearest" });

/** For those who can do it. People who only label cannot start anything. */
function HowToAdd() {
  return (
    useCan("integrations.manage") && (
      <>
        <code className="whitespace-nowrap font-mono">just up --models --phrases</code> adds a model
        that reads sentences.
      </>
    )
  );
}

export function ReadAs({
  words,
  by,
  isTyped = false,
  className,
}: {
  words: string[];
  by: SentenceModel;
  /** Somebody types them now, so the line comes into view when it appears. */
  isTyped?: boolean;
  className?: string;
}) {
  if (by === undefined || !words.some(isSentence)) return null;
  return (
    <p
      ref={isTyped ? show : undefined}
      className={cn("text-pretty text-ink-3 text-small", className)}
    >
      {by ? (
        `Read as a sentence by ${titled(by)}`
      ) : (
        <>
          This detector looks for the words and not for the sentence. <HowToAdd />
        </>
      )}
    </p>
  );
}
