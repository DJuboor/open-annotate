/**
 * Settling a spot, as in the product: those without a majority are looked at one by one, and for
 * the others the answer that most people gave is proposed for all at once.
 */
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { count } from "@/lib/format";
import { ANSWERS, type Galaxies, type Spot } from "./galaxies";

export const titleOf = ({ sides: [a, b] }: Spot) => `${ANSWERS[a]!.name} ${ANSWERS[b]!.or}`;

export function Settle({
  galaxies,
  spot,
  number,
  left,
  next,
  onLook,
  onSettle,
  onNext,
  onClose,
}: {
  galaxies: Galaxies;
  spot: Spot;
  number: number;
  /** How many are still pink on the whole map. */
  left: number;
  next: Spot | undefined;
  /** Tells which one somebody looks at. */
  onLook: (n: number | null) => void;
  onSettle: (galaxies: number[]) => void;
  onNext: () => void;
  onClose: () => void;
}) {
  const { members, sides } = spot;
  const [said, setSaid] = useState<ReadonlyMap<number, number>>(
    () =>
      new Map(
        members.flatMap((n) => {
          const most = galaxies.majorityOf(n);
          return most === null ? [] : [[n, most]];
        }),
      ),
  );
  const [clicks, setClicks] = useState(0);
  const [isDone, setDone] = useState(false);
  const torn = members.filter((n) => galaxies.majorityOf(n) === null);
  const clear = members.filter((n) => galaxies.majorityOf(n) !== null);
  const current = torn.find((n) => !said.has(n));
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => panel.current?.focus({ preventScroll: true }), []);
  useEffect(() => {
    onLook(current ?? null);
    return () => onLook(null);
  }, [current, onLook]);
  useEffect(() => {
    // The pictures are there before they are needed.
    for (const n of members) new Image().src = galaxies.large(n).url;
  }, [members, galaxies]);

  const answer = (which: number) => {
    if (current === undefined) return;
    setSaid(new Map(said).set(current, which));
    setClicks(clicks + 1);
    onSettle([current]);
  };
  const settleAll = () => {
    setClicks(clicks + 1);
    setDone(true);
    onSettle(clear);
  };
  const others = ANSWERS.flatMap((_, i) => (sides.includes(i) ? [] : [i]));
  const order = [...sides, ...others];
  const key = (event: KeyboardEvent) => {
    const which = order[Number(event.key) - 1];
    if (event.key === "Escape") onClose();
    else if (which !== undefined && current !== undefined) answer(which);
    else return;
    event.preventDefault();
  };

  return (
    <div
      ref={panel}
      role="dialog"
      aria-label={titleOf(spot)}
      tabIndex={-1}
      onKeyDown={key}
      data-panel
      className="absolute inset-x-3 bottom-3 z-20 animate-rise rounded-lg bg-raised p-4 shadow-pop outline-none sm:right-6 sm:bottom-6 sm:left-auto sm:w-92 sm:p-5"
    >
      <header className="flex items-center gap-3">
        <Ring state={isDone ? "done" : "current"} number={number} />
        <h2 className="min-w-0 flex-1 font-[640] text-heading">{titleOf(spot)}</h2>
        <button
          type="button"
          aria-label="Close"
          onClick={onClose}
          className="-m-2 grid size-11 place-items-center rounded-full text-ink-3 hover:bg-hover hover:text-ink"
        >
          <svg viewBox="0 0 16 16" className="size-4" aria-hidden="true">
            <path d="m3 3 10 10M13 3 3 13" stroke="currentColor" strokeWidth="1.8" />
          </svg>
        </button>
      </header>
      {isDone ? (
        <>
          <p className="mt-3 text-ink-2">
            {members.length} galaxies settled with {clicks === 1 ? "one click" : `${clicks} clicks`}
            . {left} are still pink.
          </p>
          <div className="mt-5 grid gap-2">
            {next && (
              <button type="button" className="button need" onClick={onNext}>
                Next: {titleOf(next)}
              </button>
            )}
            <a href="#install" className="button">
              Do this with your own data
            </a>
          </div>
        </>
      ) : current !== undefined ? (
        <>
          <div className="mt-4 grid grid-cols-[2fr_3fr] gap-3 sm:block">
            <img
              key={current}
              src={galaxies.large(current).url}
              width={320}
              height={320}
              alt={`The galaxy ${galaxies.large(current).name}`}
              className="aspect-square w-full animate-fade rounded-md bg-black"
            />
            <div className="grid content-center gap-2 sm:mt-3">
              <Votes votes={galaxies.votesOn(current)} />
              {sides.map((which, i) => (
                <Choice key={which} answer={which} digit={i + 1} onClick={() => answer(which)} />
              ))}
            </div>
          </div>
          <div className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1 text-ink-3 text-small">
            Or
            {others.map((which) => (
              <button
                key={which}
                type="button"
                onClick={() => answer(which)}
                className="underline decoration-line-2 underline-offset-4 hover:text-ink hover:decoration-current"
              >
                {ANSWERS[which]!.name}
              </button>
            ))}
          </div>
        </>
      ) : (
        <>
          <p className="mt-2 text-ink-2 text-small">
            For the other {clear.length}, one answer got the most votes. Choose a picture to switch
            it to the other answer.
          </p>
          <ul className="mt-3 grid grid-cols-5 gap-1.5">
            {clear.map((n) => {
              const which = said.get(n)!;
              const other = which === sides[0] ? sides[1] : sides[0];
              return (
                <li key={n}>
                  <button
                    type="button"
                    aria-label={`${galaxies.large(n).name}: ${ANSWERS[which]!.name}. Switch to ${ANSWERS[other]!.name}`}
                    title={ANSWERS[which]!.name}
                    onClick={() => {
                      setClicks(clicks + 1);
                      setSaid(new Map(said).set(n, other));
                    }}
                    className="block w-full overflow-hidden rounded-sm bg-black"
                  >
                    <img
                      src={galaxies.large(n).url}
                      width={320}
                      height={320}
                      alt=""
                      className="aspect-square w-full scale-150"
                    />
                    <span
                      className="relative block h-1.5"
                      style={{ background: ANSWERS[which]!.color }}
                    />
                  </button>
                </li>
              );
            })}
          </ul>
          <p className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-ink-2 text-small">
            {sides.map((which) => (
              <Name key={which} answer={which}>
                <span className="num text-ink-3">
                  {clear.filter((n) => said.get(n) === which).length}
                </span>
              </Name>
            ))}
          </p>
          <button type="button" className="button need mt-4 w-full" onClick={settleAll}>
            Settle {count(clear.length)}
          </button>
        </>
      )}
    </div>
  );
}

function Name({ answer, children }: { answer: number; children?: ReactNode }) {
  const { name, color } = ANSWERS[answer]!;
  return (
    <span className="inline-flex items-center gap-2">
      <span aria-hidden className="size-2.5 rounded-[4px]" style={{ background: color }} />
      {name}
      {children}
    </span>
  );
}

function Choice({
  answer,
  digit,
  onClick,
}: {
  answer: number;
  digit: number;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex min-h-12 items-center gap-3 rounded-sm bg-pressed px-3.5 py-2 text-left font-[600] leading-tight transition-[background-color,scale] hover:bg-line-2 active:scale-[0.98]"
    >
      <span className="flex-1">
        <Name answer={answer} />
      </span>
      <kbd className="num rounded-xs bg-pressed px-1.5 font-sans text-ink-3 text-micro pointer-coarse:hidden">
        {digit}
      </kbd>
    </button>
  );
}

/** What volunteers said about a galaxy, the most first. */
export function Votes({ votes }: { votes: number[] }) {
  const said = votes
    .map((count, answer) => ({ count, answer }))
    .filter(({ count }) => count > 0)
    .sort((a, b) => b.count - a.count);
  return (
    <div className="text-caption">
      <div aria-hidden className="flex h-2 gap-0.5">
        {said.map(({ count, answer }) => (
          <span
            key={answer}
            className="rounded-full"
            style={{ flex: count, background: ANSWERS[answer]!.color }}
          />
        ))}
      </div>
      <p className="mt-1.5 flex flex-wrap gap-x-3 text-ink-2">
        {said.map(({ count, answer }) => (
          <span key={answer} className="num whitespace-nowrap">
            {count} {ANSWERS[answer]!.name.toLowerCase()}
          </span>
        ))}
      </p>
    </div>
  );
}

/** The number of a spot. */
export function Ring({ number, state }: { number: number; state: "open" | "current" | "done" }) {
  const look = {
    open: "border-need bg-canvas/80 text-need-ink",
    current: "border-need bg-need text-on-need",
    done: "border-accent bg-canvas/80 text-accent",
  }[state];
  return (
    <span
      className={`num grid size-8 shrink-0 place-items-center rounded-full border-2 font-[640] text-small ${look}`}
    >
      {state === "done" ? (
        <svg viewBox="0 0 16 16" className="size-4" fill="none" aria-hidden="true">
          <path d="m3.5 8.5 3 3 6-7" stroke="currentColor" strokeWidth="2.2" />
        </svg>
      ) : (
        number
      )}
    </span>
  );
}
