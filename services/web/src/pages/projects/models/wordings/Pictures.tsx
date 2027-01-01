/** The pictures side by side with what each wording finds in them, or one of them large. */
import { ChevronLeft, ChevronRight, CircleCheck, Minimize2 } from "lucide-react";
import { type CSSProperties, useEffect, useRef } from "react";
import { cn } from "@/lib/cn";
import { count, percent, plural } from "@/lib/format";
import { IconButton, ItemName } from "@/ui";
import type { Alone } from "./Classes";
import type { Wanted } from "./draft";
import { type Hit, type Picture, type Results, sureEnough } from "./results";
import { type Box, compare } from "./score";

interface Mark {
  box: Box;
  color: string;
  name: string;
  confidence: number;
}
interface Drawn {
  marks: Mark[];
  /** What people marked and no wording finds. */
  missed: Box[];
  isAsked: boolean;
}

/** What to draw in a picture: everything, or what one class or wording finds alone. */
function drawn(picture: Picture, classes: Wanted[], results: Results, alone: Alone | null): Drawn {
  const marks: Mark[] = [];
  const missed: Box[] = [];
  let isAsked = true;
  for (const [n, c] of classes.entries()) {
    if (alone && alone.id !== c.id) continue;
    const seen = results.seen.get(picture.task_id)![n]!;
    const word = alone?.word ?? null;
    const finds: Hit[] = word === null ? seen.all : (seen.words[word] ?? []);
    const sure = sureEnough(finds, results.classes[n]!.limit);
    isAsked &&= word === null ? seen.isFresh.every(Boolean) : !!seen.isFresh[word];
    for (const f of sure) {
      const { text, color } = c.words[f.word]!;
      marks.push({ box: f.box, color, name: text, confidence: f.confidence });
    }
    if (picture.is_finished && isAsked) {
      const marked = picture.marked.filter((m) => m.class_id === c.id);
      missed.push(...compare(sure, marked, false).missed);
    }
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
      {missed.map(([x, y, width, height]) => (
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

const said = (picture: Picture, { marks, isAsked }: Drawn): string =>
  `${picture.item_key}: ${isAsked || marks.length ? `${plural(marks.length, "find")}` : "not asked yet"}`;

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
      <figcaption className="mb-2.5 flex items-center gap-1 text-small">
        <IconButton
          icon={ChevronLeft}
          label="Previous picture"
          keys="arrowleft"
          disabled={at === 0}
          onClick={() => onMove(-1)}
        />
        <IconButton
          icon={ChevronRight}
          label="Next picture"
          keys="arrowright"
          disabled={at === pictures.length - 1}
          onClick={() => onMove(1)}
        />
        <span className="num ml-1 shrink-0 text-ink-3">
          {at + 1} of {pictures.length}
        </span>
        <span className="ml-3 min-w-0 flex-1 truncate">
          <ItemName name={picture.item_key} />
        </span>
        <span className="num mx-3 shrink-0 text-ink-3 max-sm:hidden">
          {plural(what.marks.length, "find")}
          {picture.is_finished && `, ${count(what.missed.length)} missed`}
        </span>
        <IconButton icon={Minimize2} label="All pictures" keys="escape" onClick={onClose} />
      </figcaption>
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
            <span className="truncate">{name}</span> {percent(confidence)}
          </span>
        ))}
      </div>
    </figure>
  );
}
