/** The pictures side by side with what each wording finds in them, or one of them large. */
import { ChevronLeft, ChevronRight, CircleCheck, Minimize2 } from "lucide-react";
import { type CSSProperties, useEffect, useRef } from "react";
import { cn } from "@/lib/cn";
import { count, percent, plural } from "@/lib/format";
import { IconButton, ItemName } from "@/ui";
import type { Alone } from "./Classes";
import type { Wanted } from "./draft";
import type { Hit, Picture, Results, ToTry } from "./results";
import { type Box, compare, FOR_BOXES, sureEnough } from "./score";

export interface Mark {
  box: Box;
  color: string;
  name: string;
  confidence: number | null;
  model: string | null;
  /** People finished the item and did not mark this. */
  isWrong: boolean;
}
export interface Drawn {
  marks: Mark[];
  /** What people marked and no wording finds. */
  missed: Pick<Mark, "box" | "color" | "name">[];
  isAsked: boolean;
}

/** What to draw in an item: everything, or what one class or wording finds alone. */
export function drawn(
  item: ToTry,
  classes: Wanted[],
  results: Results,
  alone: Alone | null,
  rules = FOR_BOXES,
): Drawn {
  const marks: Mark[] = [];
  const missed: Drawn["missed"] = [];
  let isAsked = true;
  for (const [n, c] of classes.entries()) {
    if (alone && alone.id !== c.id) continue;
    const seen = results.seen.get(item.task_id)![n]!;
    const word = alone?.word ?? null;
    const finds: Hit[] = word === null ? seen.all : (seen.words[word] ?? []);
    const sure = sureEnough(finds, results.classes[n]!.limit);
    isAsked &&= word === null ? seen.isFresh.every(Boolean) : !!seen.isFresh[word];
    const marked = item.marked.filter((m) => m.class_id === c.id);
    const judged =
      item.is_finished && isAsked
        ? compare(sure, marked, item.unsure.includes(c.id), rules)
        : { missed: [], astray: [] as Hit[] };
    for (const f of sure) {
      const { text, color } = c.words[f.word]!;
      const isWrong = judged.astray.includes(f);
      marks.push({ ...f, color, name: text, model: f.model ?? null, isWrong });
    }
    missed.push(...judged.missed.map((box) => ({ box, color: c.color, name: c.name })));
  }
  return { marks, missed, isAsked };
}

function Marks({ picture, drawn: { marks, missed } }: { picture: Picture; drawn: Drawn }) {
  return (
    <svg
      aria-hidden="true"
      viewBox={`0 0 ${picture.width} ${picture.height}`}
      preserveAspectRatio="none"
      className="absolute inset-0 size-full [&_rect]:[vector-effect:non-scaling-stroke]"
      fill="none"
    >
      {missed.map(({ box: [x, y, width, height] }) => (
        <g key={`missed ${x} ${y} ${width}`}>
          <rect {...{ x, y, width, height }} stroke="#000" strokeOpacity={0.55} strokeWidth={3.5} />
          <rect
            {...{ x, y, width, height }}
            stroke="#fff"
            strokeWidth={1.75}
            strokeDasharray="5 4"
          />
        </g>
      ))}
      {marks.map(({ box: [x, y, width, height], color, name, confidence }) => (
        <g key={`${name} ${color} ${x} ${y} ${width} ${confidence}`}>
          <rect {...{ x, y, width, height }} stroke="#000" strokeOpacity={0.4} strokeWidth={4} />
          <rect {...{ x, y, width, height }} stroke={color} strokeWidth={2.25} />
        </g>
      ))}
    </svg>
  );
}

export const said = (item: { item_key: string }, { marks, isAsked }: Drawn): string =>
  `${item.item_key}: ${isAsked || marks.length ? `${plural(marks.length, "find")}` : "not asked yet"}`;

/** "llmdet-tiny found 5, falcon-perception 2". Nothing where the model does not say its name. */
function foundBy(marks: Mark[]): string {
  const counts = new Map<string, number>();
  for (const { model } of marks) if (model) counts.set(model, (counts.get(model) ?? 0) + 1);
  return [...counts].map(([model, n], i) => `${model}${i ? "" : " found"} ${count(n)}`).join(", ");
}

interface Props {
  pictures: Picture[];
  classes: Wanted[];
  results: Results;
  alone: Alone | null;
  at: number;
  onOpen: (n: number) => void;
}

export function Pictures({ pictures, classes, results, alone, at, onOpen }: Props) {
  return (
    <ul className="grid grid-cols-1 gap-3 sm:grid-cols-[repeat(auto-fill,minmax(15.5rem,1fr))]">
      {pictures.map((p, n) => {
        const what = drawn(p, classes, results, alone);
        return (
          <li key={p.task_id}>
            <Frame picture={p} isAt={n === at} label={said(p, what)} onOpen={() => onOpen(n)}>
              <Marks picture={p} drawn={what} />
              {!what.isAsked && classes.length > 0 && (
                <span className="absolute top-2 right-2 size-2.5 animate-pulse rounded-full bg-white shadow-pop ring-1 ring-black/40" />
              )}
              {p.is_finished && (
                <CircleCheck
                  aria-hidden
                  className="absolute top-2 left-2 size-5 rounded-full bg-raised p-0.5 text-good shadow-card"
                />
              )}
            </Frame>
          </li>
        );
      })}
    </ul>
  );
}

function Frame({
  picture,
  isAt,
  label,
  onOpen,
  children,
}: {
  picture: Picture;
  isAt: boolean;
  label: string;
  onOpen: () => void;
  children: React.ReactNode;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const wasAt = useRef(isAt);
  useEffect(() => {
    if (isAt && !wasAt.current) button.current?.scrollIntoView({ block: "nearest" });
    wasAt.current = isAt;
  }, [isAt]);
  // On a phone the whole picture shows. Side by side they have one shape, and the picture fits in it.
  const shape = picture.width / picture.height;
  return (
    <button
      ref={button}
      type="button"
      aria-label={label}
      onClick={onOpen}
      className={cn(
        "grid w-full place-items-center overflow-hidden rounded-sm bg-sunken transition-shadow sm:aspect-4/3",
        isAt && "sm:ring-2 sm:ring-accent sm:ring-offset-2 sm:ring-offset-canvas",
      )}
    >
      <span
        className={cn("relative block", shape > 4 / 3 ? "w-full" : "w-full sm:h-full sm:w-auto")}
        style={{ aspectRatio: shape }}
      >
        <img
          src={picture.thumb_url ?? picture.url ?? undefined}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          className="size-full object-fill"
        />
        {children}
      </span>
    </button>
  );
}

const NAMED = 0.07; // of the width of the picture

/** One picture as large as the window allows, in the place of the others. */
export function Large({
  pictures,
  classes,
  results,
  alone,
  at,
  onMove,
  onClose,
}: Omit<Props, "onOpen"> & { onMove: (by: number) => void; onClose: () => void }) {
  const picture = pictures[at]!;
  const what = drawn(picture, classes, results, alone);
  // On small things names would lie over each other, and over the things.
  const named = what.marks.filter((m) => m.box[2] > picture.width * NAMED);
  const fits: CSSProperties = {
    aspectRatio: picture.width / picture.height,
    maxWidth: `calc((100dvh - 13rem) * ${picture.width / picture.height})`,
  };
  return (
    <figure>
      <Bar
        thing="picture"
        name={picture.item_key}
        at={at}
        of={pictures.length}
        said={`${plural(what.marks.length, "find")}${picture.is_finished ? `, ${count(what.missed.length)} missed` : ""}`}
        onMove={onMove}
        onClose={onClose}
      />
      <div className="relative mx-auto w-full overflow-hidden rounded-sm" style={fits}>
        <img
          src={picture.url ?? picture.thumb_url ?? undefined}
          alt={said(picture, what)}
          className="size-full bg-sunken"
        />
        <Marks picture={picture} drawn={what} />
        {named.map(({ box: [x, y], name, color, confidence }) => (
          <span
            key={`${name} ${color} ${x} ${y} ${confidence}`}
            className="num absolute flex max-w-48 items-center gap-1.5 rounded-xs bg-black/75 px-1.5 py-0.5 font-[560] text-micro text-white"
            style={{
              left: `${(x / picture.width) * 100}%`,
              top: `${(y / picture.height) * 100}%`,
            }}
          >
            <span className="size-2 shrink-0 rounded-full" style={{ background: color }} />
            <span className="truncate">{name}</span>
            <span className="shrink-0">
              {confidence === null ? "no score" : percent(confidence)}
            </span>
          </span>
        ))}
      </div>
      <p className="num mt-2 text-ink-3 text-small">{foundBy(what.marks)}</p>
    </figure>
  );
}

/** Above one item in the place of the others: which one it is, and the way to the next. */
export function Bar({
  thing,
  name,
  at,
  of,
  said,
  onMove,
  onClose,
}: {
  thing: string;
  name: string;
  at: number;
  of: number;
  said: string;
  onMove: (by: number) => void;
  onClose: () => void;
}) {
  // Whoever scrolled down the list would begin in the middle of it, or below.
  const bar = useRef<HTMLElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: again for the next one
  useEffect(() => void bar.current?.scrollIntoView({ block: "nearest" }), [at]);
  return (
    <figcaption ref={bar} className="mb-2.5 flex scroll-my-28 items-center gap-1 text-small">
      <IconButton
        icon={ChevronLeft}
        label={`Previous ${thing}`}
        keys="arrowleft"
        disabled={at === 0}
        onClick={() => onMove(-1)}
      />
      <IconButton
        icon={ChevronRight}
        label={`Next ${thing}`}
        keys="arrowright"
        disabled={at === of - 1}
        onClick={() => onMove(1)}
      />
      <span className="num ml-1 shrink-0 text-ink-3">
        {at + 1} of {of}
      </span>
      <span className="ml-3 min-w-0 flex-1 truncate">
        <ItemName name={name} />
      </span>
      <span className="num mx-3 shrink-0 text-ink-3 max-sm:hidden">{said}</span>
      <IconButton icon={Minimize2} label={`All ${thing}s`} keys="escape" onClick={onClose} />
    </figcaption>
  );
}
