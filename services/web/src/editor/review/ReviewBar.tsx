/**
 * The bar of a review, in place of the one of the editor: one question that people answered
 * differently, and a button for what each of them said. Who pushes one decides, and the next
 * question comes.
 */
import { ChevronLeft, ChevronRight, Pencil } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { cn } from "@/lib/cn";
import { useShortcuts } from "@/lib/shortcuts";
import { Avatar, Button, IconButton, Info, Kbd, Swatch, Tooltip } from "@/ui";
import type { Author } from "../authors";
import { difference, share } from "../chat/diff";
import { useEditor, useSession } from "../context";
import { useSmall } from "../Frame";
import { Accept, Bar } from "../WorkBar";
import { useCounts, useReview } from "./hooks";
import { askedOf, standingOf } from "./review";
import type { Dispute } from "./versions";
import { useWorded, type Version, withoutShared } from "./words";

/** Letters that a button has room for. What is longer gets a line of its own, to be compared. */
const SHORT = 24;
/** So much of two texts differs when they say different things. */
const MOSTLY = 0.8;
/** Without much room, only this gets shorter, and not what is asked: a hair less would cut it. */
const styleOf = ({ name }: { name: string }, isAbove: boolean) =>
  cn("truncate text-ink-2", isAbove && name.length > 7 ? "min-w-12 shrink-[9999]" : "shrink-0");

export function ReviewBar() {
  const review = useSession().review!;
  const open = useReview((s) => s.open);
  const dispute = review.disputes.find((d) => d.id === open);
  return dispute ? <Question key={dispute.id} dispute={dispute} /> : <Overview />;
}

function Question({ dispute }: { dispute: Dispute }) {
  const review = useSession().review!;
  const state = useReview((s) => s);
  const readOnly = useEditor((s) => s.readOnly);
  const small = useSmall();
  const { title, help, thing, to, versions, own, areWritten } = useWorded(review, dispute);
  const asked = askedOf(review.disputes, state);
  const now = state.now.get(dispute.id);
  const standing = standingOf(dispute, state);
  // Where nobody has a majority, a person has to choose, and Enter does not do it for them.
  const chosen = standing === "open" && !readOnly ? null : now;
  const all = [
    ...versions.map((version, i) => ({ ...version, i, by: dispute.said[i]!.by })),
    ...(own ? [{ ...own, i: -1, by: [] as string[] }] : []),
  ];
  const isLong = all.some((v) => (v.text?.length ?? 0) > SHORT);
  // What is asked has to be read. Without room for it beside the buttons, they stand above it.
  const [isTight, setTight] = useState(false);
  const question = useCallback((element: HTMLElement | null) => {
    if (!element) return;
    const measure = () => element.scrollWidth > element.clientWidth && setTight(true);
    measure();
    const watch = new ResizeObserver(measure); // the bar gets narrower when its neighbors grow
    watch.observe(element);
    return () => watch.disconnect();
  }, []);
  const isAbove = isLong || small || isTight;
  const texts = withoutShared(all.map((v) => v.text ?? ""));
  const own_ = review.own(dispute);
  const keyOf = (version: number) => {
    // By hand, digits are written. In an answer to train on, Enter makes a new line.
    const isWritten = state.editing && !!review.versions.question(dispute)?.rewrites;
    if (version === chosen) return isWritten ? undefined : "enter";
    return version < 0 || state.editing ? undefined : String(version + 1);
  };
  const isGone = dispute.about === "there" && !own_.length;

  /** What is there goes, or what is right about it does not matter any more. */
  const remove = () => {
    const nothing = dispute.said.findIndex((v) => v.value === null);
    if (dispute.about === "there" && nothing >= 0) review.take(nothing);
    else review.session.remove(own_.map((l) => l.id));
  };
  const group = "Review";
  useShortcuts(
    [
      { keys: "tab", label: "Next difference", group, run: () => review.next() },
      { keys: "shift+tab", label: "Previous difference", group, run: () => review.next(-1) },
      {
        keys: "escape",
        label: "Show everything",
        group,
        run: () => review.go(state.editing ? dispute.id : null),
      },
      {
        keys: "enter",
        label: readOnly ? undefined : "Keep what is marked",
        group,
        when: () => readOnly || chosen != null,
        run: () => (readOnly ? review.next() : review.take(chosen!)),
      },
    ],
    true,
    true,
  );
  useShortcuts(
    [
      ...dispute.said.map((_, i) => ({
        keys: String(i + 1),
        label: i ? undefined : "Choose what they said: 1 to 9",
        group,
        run: () => review.take(i),
      })),
      {
        keys: "e",
        label: "Change it by hand",
        group,
        when: () => !isGone,
        run: () => review.edit(),
      },
      { keys: ["backspace", "delete"], label: "Remove it", group, when: () => own_.length > 0, run: remove }, // biome-ignore format: one line
    ],
    !readOnly && !state.editing,
    true,
  );

  const buttons = all.map(({ i, by, text, color }, at) => (
    <Choice
      key={i}
      version={{ text: text && texts[at]!, color }}
      by={by.flatMap((id) => review.people.get(id) ?? [])}
      keys={keyOf(i)}
      isChosen={i === chosen}
      isAbove={isAbove}
      other={areWritten ? texts[at ? 0 : 1] : null}
      readOnly={readOnly}
      onPoint={(on) => review.point(on ? i : null)}
      onChoose={() => review.take(i)}
    />
  ));
  return (
    <Bar
      ref={(bar) => {
        review.bar = bar;
      }}
      label="What people said differently"
      className={cn(isAbove && "w-[min(44rem,100%)]")}
      above={
        isAbove && <div className={cn("gap-1", isLong ? "grid" : "flex flex-wrap")}>{buttons}</div>
      }
    >
      <span className="-ml-1.5 mr-1.5 flex shrink-0 items-center">
        <IconButton
          icon={ChevronLeft}
          label="Previous"
          keys="shift+tab"
          size="sm"
          onClick={() => review.next(-1)}
        />
        <Tooltip content="Show everything" keys="escape">
          <Button
            size="sm"
            variant="ghost"
            className="num px-1 font-normal"
            onClick={() => review.go(null)}
          >
            {asked.indexOf(dispute) + 1}/{asked.length}
          </Button>
        </Tooltip>
        <IconButton
          icon={ChevronRight}
          label="Next"
          keys="tab"
          size="sm"
          onClick={() => review.next()}
        />
      </span>
      <span
        ref={question}
        role="status"
        className={cn("mr-2.5 flex min-w-0 items-center gap-1.5", isAbove && "flex-1")}
      >
        {/* Of which class it is, is the question then. */}
        {thing && !(dispute.about === "class" && "color" in thing) && (
          <>
            {thing.color && <Swatch color={thing.color} />}
            <span className={styleOf(thing, isAbove)}>{thing.name}</span>
          </>
        )}
        {title && (
          <b className={cn("font-[620]", isAbove ? "line-clamp-3" : "shrink-0 whitespace-nowrap")}>
            {title}
          </b>
        )}
        {to && (
          <>
            {to.color && <Swatch color={to.color} />}
            <span className={styleOf(to, isAbove)}>{to.name}</span>
          </>
        )}
        <Info>{help}</Info>
      </span>
      {!isAbove && buttons}
      {!readOnly && !isGone && !state.editing && (
        <IconButton
          icon={Pencil}
          label="Change it by hand"
          keys="e"
          size="sm"
          onClick={() => review.edit()}
        />
      )}
    </Bar>
  );
}

/** What some of them said. */
function Choice({
  version: { text, color },
  by,
  keys,
  isChosen,
  isAbove,
  other,
  readOnly,
  onPoint,
  onChoose,
}: {
  version: Version;
  by: Author[];
  keys?: string;
  isChosen: boolean;
  isAbove: boolean;
  /** What somebody else wrote, to mark the words that differ. */
  other?: string | null;
  readOnly: boolean;
  onPoint: (on: boolean) => void;
  onChoose: () => void;
}) {
  // Without words, as of two outlines, only the names tell what people said apart.
  const words = text ?? (by.map((a) => a.short).join(", ") || (readOnly ? "Final" : "Yours"));
  return (
    <Tooltip
      content={by.map((a) => a.name).join(", ") || (readOnly ? "As it is now" : "Changed by hand")}
    >
      <Button
        size="sm"
        variant={isChosen ? "primary" : "secondary"}
        aria-pressed={isChosen}
        aria-disabled={readOnly || undefined}
        onPointerEnter={() => onPoint(true)}
        onPointerLeave={() => onPoint(false)}
        onClick={onChoose}
        className={cn(
          "min-w-0 max-w-72 px-2.5 aria-disabled:pointer-events-auto aria-disabled:cursor-default aria-disabled:opacity-100",
          isAbove && "h-auto min-h-8.5 max-w-none shrink grow justify-start whitespace-normal py-1.5 text-left pointer-coarse:h-auto pointer-coarse:min-h-11", // biome-ignore format: one line
        )}
      >
        {!by.length && !readOnly && <Pencil aria-hidden />}
        {color && <Swatch color={color} />}
        <span className={cn("min-w-0", isAbove ? "line-clamp-3 flex-1 text-pretty" : "truncate")}>
          {other ? <Written text={words} other={other} /> : words}
        </span>
        {text !== null && <Faces of={by} />}
        {keys && !readOnly && (
          <Kbd keys={keys} inverted={isChosen} className="pointer-coarse:hidden" />
        )}
      </Button>
    </Tooltip>
  );
}

/** A text, with the words marked that another one does not have, if they have much in common. */
function Written({ text, other }: { text: string; other: string }) {
  const ranges = useMemo(() => {
    const [theirs, own] = difference(other, text);
    return share(other, theirs) > MOSTLY && share(text, own) > MOSTLY ? [] : own;
  }, [other, text]);
  let last = 0;
  return (
    <>
      {ranges.map(([from, to]) => {
        const before = text.slice(last, from);
        last = to;
        return (
          <span key={from}>
            {before}
            <mark className="rounded-xs bg-transparent text-inherit underline decoration-2 underline-offset-3">
              {text.slice(from, to)}
            </mark>
          </span>
        );
      })}
      {text.slice(last)}
    </>
  );
}

const MOST_FACES = 4;
/** The faces of those who said the same. */
export function Faces({ of }: { of: Author[] }) {
  return (
    <span aria-hidden className="flex shrink-0 items-center gap-px">
      {of.slice(0, of.length > MOST_FACES ? MOST_FACES - 1 : MOST_FACES).map((a) => (
        <Avatar key={a.id} name={a.name} size="xs" isOnlyName={a.isOnlyName} />
      ))}
      {of.length > MOST_FACES && (
        <span className="num px-0.5 text-caption">+{of.length - MOST_FACES + 1}</span>
      )}
    </span>
  );
}

/** Nothing is open: how much is left to decide, and then the way to accept. */
function Overview() {
  const review = useSession().review!;
  const readOnly = useEditor((s) => s.readOnly);
  const small = useSmall();
  const { all, open, most } = useCounts();
  const wasAccepted = useReview((s) => s.wasAccepted);
  const left = readOnly ? all : open + most;
  useShortcuts(
    [
      { keys: "enter", label: "Next difference", group: "Review", run: () => review.goOn() },
      ...(readOnly
        ? []
        : [{ keys: "shift+enter", label: "Keep all as they are", group: "Review", run: () => review.settleAll() }]), // biome-ignore format: one line
    ],
    left > 0,
    true,
  );
  // The card with the faces says it as well, and on a phone that is the next line.
  if (readOnly && small) return null;
  if (!left)
    return (
      <Bar label="What people said differently">
        <Accept>{all ? `${all} settled` : "All agree"}</Accept>
      </Bar>
    );
  return (
    <Bar label="What people said differently">
      <span role="status" className="mr-2 whitespace-nowrap text-ink-2">
        <b className="num font-[640] text-ink">{left}</b>{" "}
        {readOnly
          ? left === 1
            ? "difference"
            : "differences"
          : open
            ? "to decide"
            : wasAccepted
              ? "to check"
              : "by majority"}
      </span>
      {!readOnly && (
        <Tooltip content="Leave everything as it is now" keys="shift+enter">
          <Button size="sm" variant="ghost" onClick={() => review.settleAll()}>
            Keep all
          </Button>
        </Tooltip>
      )}
      <Button size="sm" variant="primary" onClick={() => review.goOn()}>
        {readOnly ? "Look" : open ? "Decide" : "Check"}
        <Kbd keys="enter" inverted className="pointer-coarse:hidden" />
      </Button>
    </Bar>
  );
}
