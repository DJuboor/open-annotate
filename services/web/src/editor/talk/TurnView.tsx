/**
 * One turn: what the person wrote, and what the models answered. In the last turn the answers stand
 * next to each other. Of an earlier one only what the conversation went on with shows, and the
 * letters above it show the other answers in its place.
 */
import { PenLine, RotateCcw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useStore } from "zustand";
import { cn } from "@/lib/cn";
import { count } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { Button, Notice, TextButton, Tooltip, toastError } from "@/ui";
import { Different, Reading } from "../chat/Body";
import { HEAD } from "../chat/Comparison";
import { letter } from "../chat/content";
import { useChat, useFocus, useReveal } from "../chat/context";
import { difference } from "../chat/diff";
import { useStaysInView } from "../chat/page";
import { useEditor } from "../context";
import { answered, goesOnWith, isWriting } from "../turns";
import type { Turn } from "../types";
import { drawable } from "./arriving";
import { BetterField } from "./BetterAnswer";
import type { Talk } from "./talk";

type Answer = Turn["responses"][number];
/** An answer of a model, or the better one that a person wrote in its place. */
interface Version {
  id: string;
  name: string;
  response?: Answer;
}

export const COLUMN = "mx-auto w-full max-w-[47rem] px-5";
/** Pixels that an answer needs beside another one. */
const LEAST = 290;
export const isNarrow = (width: number, answers: number): boolean => width < answers * LEAST;

export function TurnView({
  talk,
  turn,
  number,
  isLast,
  isNumbered,
  talking,
  judged,
  narrow,
  isSwitched,
}: {
  talk: Talk;
  turn: Turn;
  number: number;
  isLast: boolean;
  /** There are several, and the sheet says which one its questions are about. */
  isNumbered: boolean;
  /** This person holds the conversation. Otherwise they read it. */
  talking: boolean;
  /** Everything about it that has to be answered is. */
  judged: boolean;
  /** Only one answer fits. */
  narrow: boolean;
  /** The bar below the text has the letters, so only that of the answer that shows stands here. */
  isSwitched: boolean;
}) {
  const { flow } = useChat();
  const schema = useEditor((s) => s.workspace.label_schema);
  const labels = useEditor((s) => s.labels);
  const readOnly = useEditor((s) => s.readOnly);
  const rewriting = useStore(talk.store, (s) => (isLast ? s.rewriting : null));
  const offline = useStore(talk.store, (s) => s.offline && isLast);

  const id = `turns/${number}`;
  const given = answered(turn);
  const on = isWriting(turn) ? undefined : goesOnWith(schema, turn, number, labels);
  const isAt = useFocus((f) => f.message === id);
  const ref = useReveal<HTMLElement>(isAt);
  const read = useFocus((f) => (isLast ? f.response : ""));
  // Somebody clicked its letter on the sheet.
  const wanted = useFocus((f) =>
    f.isToRead && f.part.startsWith(`${id}/responses/`) ? f.part.split("/")[3] : undefined,
  );

  const choose = (chosen: string) => void talk.choose(chosen).catch(toastError);
  const canChoose = talking && isLast && !isWriting(turn) && !turn.rewritten && rewriting === null;
  const mustChoose = canChoose && judged && given.length > 1 && !on;
  useShortcuts(
    given.map((r, i) => ({ keys: String(i + 1), run: () => choose(r.id) })),
    mustChoose,
    true,
  );

  const many = turn.responses.length > 1;
  const versions = turn.responses.map(
    (response, i): Version => ({
      id: response.id,
      name: many ? letter(i) : "Model's answer",
      response,
    }),
  );
  const better: Version[] =
    turn.rewritten && rewriting === null ? [{ id: "better", name: "Better answer" }] : [];
  const chosen = better[0]?.id ?? on;
  const shared = {
    ...{ talk, turn, on, chosen, rewriting, mustChoose },
    isHere: isAt,
    canAsk: talking && isLast,
    onChoose: canChoose && (on || mustChoose) ? choose : undefined,
  };
  const first = versions.find((v) => `${id}/responses/${v.id}` === read) ?? versions[0]!;
  return (
    <section
      ref={ref}
      data-turn={number}
      data-part={id}
      data-asked
      aria-label={`Message ${number + 1}`}
      aria-current={(isNumbered && isAt) || undefined}
      onClickCapture={() => !isAt && flow.look(id)}
      className="pt-7"
    >
      {turn.message !== null && (
        <div className={cn(COLUMN, "flex items-start justify-end gap-3")}>
          {isNumbered && (
            <span
              aria-hidden
              className={cn(
                "num mt-2.5 grid h-5.5 min-w-7 place-items-center rounded-[7px] px-1 text-caption transition-colors",
                isAt ? "bg-ink font-[640] text-canvas" : "text-ink-3",
              )}
            >
              {number + 1}
            </span>
          )}
          <div className="min-w-0 max-w-[88%] rounded-lg rounded-tr-xs bg-ground px-4 py-2.5">
            <Reading text={turn.message} />
          </div>
        </div>
      )}
      {offline && (
        <p className={cn(COLUMN, "mt-3 text-warn")} role="status">
          No connection. It goes on by itself as soon as the server answers.
        </p>
      )}
      {/* Who judges what somebody else said compares the answers to every message. */}
      {(isLast || !talking) && many && !narrow ? (
        <div data-turn-answers className="mt-5 grid auto-cols-fr grid-flow-col divide-x border-t">
          {versions.map((v) => (
            <Place
              key={v.id}
              {...shared}
              versions={v.id === on ? [v, ...better] : [v]}
              usual={(v.id === on && chosen) || v.id}
              className="px-5"
            />
          ))}
        </div>
      ) : (
        <div data-turn-answers data-columns={isLast || undefined} className={cn(COLUMN, "mt-2")}>
          <Place
            {...shared}
            versions={[...versions, ...better]}
            usual={wanted ?? chosen ?? first.id}
            isSwitched={isSwitched}
            // Until one is chosen, the sheet and the bar of a phone know which one is read.
            onShow={chosen ? undefined : (shown) => flow.read(`${id}/responses/${shown}`)}
          />
        </div>
      )}
      {readOnly && !on && !isWriting(turn) && (
        <p className={cn(COLUMN, "text-ink-3")}>Nobody has chosen an answer here.</p>
      )}
    </section>
  );
}

/** Where an answer stands. When there are several for one place, their letters change which. */
function Place({
  talk,
  turn,
  versions,
  usual,
  onShow,
  on,
  chosen,
  rewriting,
  isHere,
  isSwitched,
  canAsk,
  mustChoose,
  onChoose,
  className,
}: {
  talk: Talk;
  turn: Turn;
  versions: Version[];
  /** Which one shows until somebody wants another. */
  usual: string;
  onShow?: (version: string) => void;
  /** The answer of a model with which the conversation goes on, once that is known. */
  on?: string;
  /** The same, or what a person wrote in its place. */
  chosen?: string;
  /** The better answer that is being written. */
  rewriting: string | null;
  /** The questions on the sheet are about this turn. */
  isHere: boolean;
  isSwitched?: boolean;
  canAsk: boolean;
  /** No question says which answer it goes on with. */
  mustChoose: boolean;
  onChoose?: (response: string) => void;
  className?: string;
}) {
  const [picked, setPicked] = useState<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another one was chosen, so that shows
  useEffect(() => setPicked(null), [usual, rewriting === null]);
  const shown = versions.find((v) => v.id === (picked ?? usual)) ?? versions[0]!;
  const { response } = shown;
  const many = turn.responses.length > 1;
  const isNamed = many || versions.length > 1;
  const isChosen = shown.id === chosen;
  const show = (version: string) => {
    setPicked(version);
    onShow?.(version);
  };
  useShortcuts(
    versions.flatMap((v) =>
      v.response && many
        ? {
            keys: v.name.toLowerCase(),
            label: `Show answer ${v.name}, and with the same key the chosen one again`,
            group: "Conversation",
            run: () => show(v === shown ? usual : v.id),
          }
        : [],
    ),
    isHere && versions.length > 1,
  );
  const body = useStaysInView(HEAD);
  return (
    <article
      aria-label={!isNamed ? "Answer" : many && response ? `Answer ${shown.name}` : shown.name}
      className={cn("min-w-0", className)}
    >
      {(isNamed || response?.model) && (
        <header
          className="sticky top-0 z-10 flex items-center gap-2.5 bg-canvas"
          style={{ height: HEAD }}
        >
          {isNamed && (
            <div className="flex shrink-0 gap-1">
              {(isSwitched ? [shown] : versions).map((v) => (
                <Chip
                  key={v.id}
                  version={v}
                  isChosen={v.id === chosen}
                  isShown={v === shown}
                  hasLetters={many}
                  onShow={versions.length > 1 && !isSwitched ? () => show(v.id) : undefined}
                />
              ))}
            </div>
          )}
          {canAsk && isChosen && many && (
            <span className="truncate text-caption text-ink-2">It goes on with this one</span>
          )}
          {canAsk && response?.state === "done" && isWriting(turn) && (
            <span className="truncate text-caption text-ink-3">Complete</span>
          )}
          {onChoose && response?.state === "done" && response.id !== on && (
            <Choose isNeeded={mustChoose} onClick={() => onChoose(response.id)} />
          )}
          {response && <FromModel response={response} />}
        </header>
      )}
      <div ref={body} className={cn("sticky pb-8", !isNamed && !response?.model && "pt-3")}>
        <div className="max-w-[72ch]">
          {rewriting !== null && response?.id === on ? (
            <BetterField talk={talk} text={rewriting} />
          ) : response ? (
            <AnswerBody {...{ talk, response, canAsk }} />
          ) : (
            <Rewritten
              text={turn.rewritten!}
              before={turn.responses.find((r) => r.id === on)?.content ?? ""}
              fresh={canAsk}
            />
          )}
        </div>
      </div>
    </article>
  );
}

/** The name of an answer. It is a button where it stands for an answer that can be shown. */
function Chip({
  version: { name, response },
  isChosen,
  isShown,
  hasLetters,
  onShow,
}: {
  version: Version;
  isChosen: boolean;
  isShown: boolean;
  /** There are several answers, so each goes by its letter. */
  hasLetters: boolean;
  onShow?: () => void;
}) {
  const look = cn(
    "grid h-7 min-w-7 place-items-center rounded-[8px] px-1.5 font-[640] outline-offset-2 transition-colors pointer-coarse:h-9 pointer-coarse:min-w-10",
    isChosen
      ? "bg-accent text-on-accent"
      : cn("bg-pressed", response?.state === "failed" ? "text-warn" : "text-ink"),
  );
  const title = isChosen ? "The conversation goes on with this one" : undefined;
  if (!onShow)
    return (
      <span className={look} title={title}>
        {name}
      </span>
    );
  return (
    <button
      type="button"
      aria-pressed={isShown}
      aria-label={hasLetters && response ? `Show answer ${name}` : `Show: ${name}`}
      title={title}
      // Whoever looks at another answer goes on writing where they were.
      onMouseDown={(e) => e.preventDefault()}
      onClick={onShow}
      className={cn(
        look,
        !isChosen && "hover:bg-line-2",
        isShown && !isChosen && "shadow-[0_0_0_2px_var(--canvas),0_0_0_3.5px_var(--ink)]",
      )}
    >
      {hasLetters && !response ? <PenLine className="size-3.5" aria-hidden /> : name}
    </button>
  );
}

const Choose = ({ isNeeded, onClick }: { isNeeded: boolean; onClick: () => void }) =>
  isNeeded ? (
    <Button size="xs" onClick={onClick}>
      Go on with this one
    </Button>
  ) : (
    <TextButton className="truncate text-caption pointer-coarse:py-3" onClick={onClick}>
      Go on with this one
    </TextButton>
  );

/** Which model it was, for those who may know. */
function FromModel({ response }: { response: Answer }) {
  const { model, version, tokens, ms } = response;
  if (!model) return null;
  const more = [tokens && `${count(tokens)} tokens`, ms && `${(ms / 1000).toFixed(1)} s`].filter(
    Boolean,
  );
  return (
    <span className="min-w-0 truncate text-caption text-ink-3" title={version ?? undefined}>
      <span className="font-[560] text-ink-2">{model}</span>
      {more.length > 0 && ` · ${more.join(" · ")}`}
    </span>
  );
}

function AnswerBody({ talk, response, canAsk }: { talk: Talk; response: Answer; canAsk: boolean }) {
  const thinks = useStore(talk.store, (s) => s.thinking.has(response.id));
  const { state, content, problem, cut, error } = response;
  const text = state === "writing" ? drawable(content) : content;
  return (
    <div className="min-w-0" aria-busy={state === "writing"}>
      {text && <Reading text={text} />}
      {state === "writing" && (
        <p className={cn("flex h-6 items-center gap-2 text-ink-3", text && "mt-1")} role="status">
          <span aria-hidden className="size-2 animate-pulse rounded-full bg-accent" />
          {!text && <span className="text-small">{thinks ? "Thinking" : "Waiting for words"}</span>}
          {text && <span className="sr-only">Still writing</span>}
        </p>
      )}
      {state === "failed" && (
        <Notice
          tone="warn"
          className={cn(text && "mt-4")}
          title={problem ?? "This model did not answer"}
          action={
            canAsk && (
              <Tooltip content="Ask the same again" keys="r">
                <Button size="sm" icon={RotateCcw} onClick={() => void talk.again(response.id)}>
                  Ask again
                </Button>
              </Tooltip>
            )
          }
        >
          {error}
        </Notice>
      )}
      {state === "done" && cut && (
        <p className="mt-3 text-caption text-ink-3">
          It ends here because it reached the greatest length.
        </p>
      )}
    </div>
  );
}

/** The better answer of the person, with the words marked that the model did not say. */
function Rewritten({ text, before, fresh }: { text: string; before: string; fresh: boolean }) {
  const [marked, setMarked] = useState(fresh);
  const ranges = useMemo(() => difference(before, text)[1], [before, text]);
  return (
    <>
      <div className="mb-1.5 flex items-center gap-3 text-caption">
        <span className="flex items-center gap-1.5 font-[560] text-ink-2">
          <PenLine className="size-3.5" aria-hidden /> Rewritten by a person
        </span>
        {ranges.length > 0 && (
          <TextButton
            aria-pressed={marked}
            className="text-caption pointer-coarse:py-3"
            onClick={() => setMarked(!marked)}
          >
            {marked ? "Hide what changed" : "Show what changed"}
          </TextButton>
        )}
      </div>
      {marked && ranges.length > 0 ? (
        <Different text={text} ranges={ranges} />
      ) : (
        <Reading text={text} />
      )}
    </>
  );
}
