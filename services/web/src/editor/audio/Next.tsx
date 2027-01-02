/** What comes next in a recording, for the bar below it. */
import {
  ArrowDownFromLine,
  ArrowLeftToLine,
  ArrowRightToLine,
  ArrowUpFromLine,
  CirclePlay,
  Ear,
  Languages,
  Merge,
  Split,
  TextCursorInput,
  X,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { clock, plural } from "@/lib/format";
import { Button, IconButton, Kbd, Swatch, TextButton, Tooltip } from "@/ui";
import { useClasses, useEditor } from "../context";
import { useHint } from "../Hint";
import { Selected } from "../panels";
import { useClassRows } from "../panels/classList";
import { isSuggestion } from "../types";
import { WorkBar } from "../WorkBar";
import { textsIn } from "./Row";
import { StretchValues } from "./StretchValues";
import type { Segment } from "./segments";
import { Times } from "./Times";
import { useTape, useTapeState } from "./useTape";

export function AudioNext() {
  const tape = useTape();
  const readOnly = useEditor((s) => s.readOnly);
  const draft = useTapeState((s) => s.draft);
  const hint = usePartHint();
  return (
    <WorkBar
      doing={draft !== null && <Marking since={draft} />}
      selected={<SelectedSegments />}
      onCheck={() => tape.check(true)}
      otherwise={!readOnly && <Offers />}
      hint={hint}
    />
  );
}

/** A segment has begun and not ended. */
function Marking({ since }: { since: number }) {
  const tape = useTape();
  const key = useKeys();
  useEditor((s) => s.activeClass);
  const owner = tape.classes.find((c) => c.id === tape.activeClass);
  return (
    <>
      <span className="mr-2 flex min-w-0 items-center gap-2 text-ink-2">
        {owner && <Swatch color={owner.color} className="size-3" />}
        <span className="truncate">
          {owner?.name} since <span className="num">{clock(since)}</span>
        </span>
      </span>
      <IconButton icon={X} label="Cancel" keys="escape" onClick={() => tape.setDraft(null)} />
      {!tape.isMoment(owner?.id) && (
        <Tooltip content="End it here and start the next">
          <Button size="sm" variant="ghost" onClick={() => tape.begin()}>
            Start the next
            <Kbd keys={key("a")} className="pointer-coarse:hidden" />
          </Button>
        </Tooltip>
      )}
      <Button size="sm" variant="primary" className="ml-1" onClick={() => tape.end()}>
        End it here
        <Kbd keys={key("d")} inverted className="pointer-coarse:hidden" />
      </Button>
    </>
  );
}

function SelectedSegments() {
  const tape = useTape();
  const key = useKeys();
  const classes = useClasses();
  const readOnly = useEditor((s) => s.readOnly);
  const labels = useEditor((s) => s.labels);
  const selected = useEditor((s) => s.selected);
  const bandOnly = useTapeState((s) => s.bandOnly);
  const signs = useTapeState((s) => s.signs > 0);
  const measures = useTapeState((s) => s.spectrum && s.lines.size > 0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the tape reads what is selected itself
  const chosen = useMemo(() => tape.selected, [tape, labels, selected]);
  const [first, ...others] = chosen;
  const one = others.length ? undefined : first;
  const isInside = useIsInside(one);
  const how = useHint(tape.withoutHeight ? HEIGHT : "", false, true);
  if (!first) return <Selected />;
  const { layers, parts } = tape;
  const classId = first.label.class_id;
  const canMark = !readOnly && !parts;
  const isOpen = !readOnly && chosen.some((s) => isSuggestion(s.label));

  const lower = one && layers.below(classId).find((c) => !c.moments);
  const isWhole = !!lower && tape.cutOf(classId) === "whole";
  const canMake = canMark && !!one && !!lower && (isWhole || !!one.text.trim());
  const isMade = !!lower && tape.places.below(one, lower.id).length > 0;
  const make = `${isWhole ? "Write its" : "Make each"} ${lower?.name}`;
  const isLayered = !!one && layers.has(classId);
  const showSigns = () => tape.set({ signs: signs ? 0 : 1 });

  const split = canMark &&
    !!one &&
    isInside && {
      label: "Split here",
      icon: Split,
      keys: key("s"),
      onSelect: () => tape.split(),
    };
  const join = canMark &&
    tape.canJoin && {
      label: others.length ? "Join them" : "Join with the next of its class",
      icon: Merge,
      keys: key("j"),
      onSelect: () => tape.join(),
    };
  // A call is drawn as one box, and a suggestion is mostly right or wrong.
  const isRare = isOpen || !!one?.band;

  const isWritten = !!one && tape.hasText(one);
  const asksHere = new Set(
    isWritten ? textsIn(classes.get(classId)?.attributes, isLayered).map((a) => a.id) : [],
  );
  const asked =
    canMark &&
    one &&
    (!classId ? <WhoSpeaks segment={one} /> : how && <p className="px-0.5 text-ink-2">{how}</p>);
  const measured = measures && !parts && one && <StretchValues segment={one} />;
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: no action, the caret stays in the text
    <div
      className="contents"
      onMouseDown={(event) => {
        const target = event.target as Element;
        if (!event.currentTarget.contains(target) || target.closest("input, textarea")) return;
        event.preventDefault();
      }}
    >
      <Selected
        asks={(attribute) => !asksHere.has(attribute.id)}
        above={
          (asked || measured) && (
            <>
              {asked}
              {measured}
            </>
          )
        }
        isBusy
        note={one && <Times segment={one} />}
        actions={
          <>
            <IconButton
              icon={CirclePlay}
              label="Play it"
              keys={key("k")}
              onClick={() => tape.playSelected()}
            />
            {one?.band && (
              <IconButton
                icon={Ear}
                label="Hear only its frequencies"
                keys={key("i")}
                pressed={bandOnly}
                onClick={() => tape.toggleBandOnly()}
              />
            )}
            {[split, join].map(
              (way) =>
                way &&
                !isRare && (
                  <IconButton
                    key={way.label}
                    icon={way.icon}
                    label={way.label}
                    keys={way.keys}
                    onClick={way.onSelect}
                  />
                ),
            )}
            {canMark && isLayered && !lower && (
              <IconButton
                icon={Languages}
                label="Signs of the IPA"
                keys={key("i")}
                pressed={signs}
                onClick={showSigns}
              />
            )}
            {canMake && !isMade && !isOpen && (
              <Tooltip content={isWhole ? make : `${make} from the text`} keys={key("y")}>
                <Button size="sm" onClick={() => tape.makeLower()}>
                  {make}
                </Button>
              </Tooltip>
            )}
          </>
        }
        more={
          !one
            ? [isRare && join]
            : canMark
              ? [
                  isRare && split,
                  isRare && join,
                  canMake &&
                    (isMade || isOpen) && {
                      label: `${make}${isWhole ? "" : " from the text"}`,
                      icon: TextCursorInput,
                      keys: key("y"),
                      onSelect: () => tape.makeLower(),
                    },
                  isLayered &&
                    !!lower && {
                      label: "Signs of the IPA",
                      icon: Languages,
                      checked: signs,
                      keys: key("i"),
                      onSelect: showSigns,
                    },
                  !!layers.above(classId) && {
                    label: "One layer up",
                    icon: ArrowUpFromLine,
                    keys: "shift+arrowup",
                    onSelect: () => tape.goToLayer(-1),
                  },
                  isMade && {
                    label: "One layer down",
                    icon: ArrowDownFromLine,
                    keys: "shift+arrowdown",
                    onSelect: () => tape.goToLayer(1),
                  },
                  "line",
                  {
                    label: "Start it at the playhead",
                    icon: ArrowLeftToLine,
                    keys: key("shift+a"),
                    onSelect: () => tape.moveEdge("start"),
                  },
                  {
                    label: "End it at the playhead",
                    icon: ArrowRightToLine,
                    keys: key("shift+d"),
                    onSelect: () => tape.moveEdge("end"),
                  },
                ]
              : []
        }
        onRight={isOpen ? () => tape.finish(true) : undefined}
        // Without the caret, Enter first goes into the text.
        rightKeys={key.isTyping || !isWritten ? "enter" : null}
        onDelete={() => tape.remove()}
      />
    </div>
  );
}

/** A model heard somebody and does not know who it is, mostly in many segments at once. */
function WhoSpeaks({ segment }: { segment: Segment }) {
  const tape = useTape();
  const rows = useClassRows().filter((r) => r.item.kinds.includes("segment"));
  const { length } = tape.ofSameVoice(segment);
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="mr-1 px-0.5 text-ink-2">
        {length > 1 ? `All ${length} of ${tape.nameOf(segment)} are` : "It is"}
      </span>
      {rows.map(({ item, digit }) => (
        <Tooltip
          key={item.id}
          content={`${item.name} says all of it`}
          keys={digit && `shift+${digit}`}
        >
          <Button size="xs" onClick={() => tape.nameVoice(segment, item.id)}>
            <Swatch color={item.color} />
            {item.name}
          </Button>
        </Tooltip>
      ))}
    </div>
  );
}

/** What to offer while nothing is selected. */
function Offers() {
  const tape = useTape();
  const { count, mayOverlap } = useUnlabeled();
  useEditor((s) => s.activeClass);
  const isMoment = tape.isMoment(tape.activeClass);
  const start = "Start a segment here";
  let begin: ReactNode;
  if (!tape.parts && !isMoment)
    begin =
      count || mayOverlap ? (
        <IconButton icon={ArrowLeftToLine} label={start} keys="a" onClick={() => tape.begin()} />
      ) : (
        <Button size="sm" variant="ghost" onClick={() => tape.begin()}>
          {start}
          <Kbd keys="a" className="pointer-coarse:hidden" />
        </Button>
      );
  return (
    <div className="flex min-w-0 items-center gap-1">
      {begin}
      {count > 0 && (
        <Tooltip content="Go to the next one" keys="g">
          <Button
            size="sm"
            variant="ghost"
            data-unlabeled={count}
            onClick={() => tape.goToUnlabeled()}
          >
            {leftToLabel(tape.parts ? "part" : "sound", count)}
            <Kbd keys="g" className="pointer-coarse:hidden" />
          </Button>
        </Tooltip>
      )}
      {!count && mayOverlap && (
        <Tooltip content={AGAIN}>
          <Button size="sm" variant="ghost" onClick={() => tape.listenAgain()}>
            {LISTEN}
          </Button>
        </Tooltip>
      )}
      {tape.canLabelHere && (
        <Button
          size="sm"
          variant={count ? "secondary" : "ghost"}
          className="ml-1"
          onClick={() => tape.labelHere()}
        >
          {isMoment ? "Mark it here" : count ? "Label the next one" : "Label the sound here"}
          <Kbd keys="h" className="pointer-coarse:hidden" />
        </Button>
      )}
    </div>
  );
}

const HEIGHT = "Drag over the call on the spectrogram to say how high and how low it is";
const LISTEN = "Listen for people who speak over others";
const AGAIN = "Play it once more from the beginning, for a “mm-hm” over somebody else";
const leftToLabel = (what: string, count: number) => `${plural(count, what)} without a label`;

function useUnlabeled(): { count: number; mayOverlap: boolean } {
  const tape = useTape();
  const labels = useEditor((s) => s.labels);
  const peaks = useTapeState((s) => s.peaks);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the tape reads labels and peaks itself
  return useMemo(
    () =>
      peaks === "loading"
        ? { count: 0, mayOverlap: false }
        : // Where two people speak at once, one label covers both, and only ears find the second one.
          { count: tape.unlabeled.length, mayOverlap: tape.mayOverlap },
    [tape, labels, peaks],
  );
}

/** The same on a phone, where it stands beside the time. */
export function Unlabeled() {
  const tape = useTape();
  const { count, mayOverlap } = useUnlabeled();
  if (!count && !mayOverlap) return null;
  return (
    <TextButton
      className="mr-1 ml-auto min-w-0 truncate pointer-coarse:py-2.5"
      data-unlabeled={count || undefined}
      onClick={() => (count ? tape.goToUnlabeled() : tape.listenAgain())}
    >
      {count ? leftToLabel(tape.parts ? "part" : "sound", count) : LISTEN}
    </TextButton>
  );
}

/** Whether the playhead is in a segment, so that it can be divided there. */
function useIsInside(segment: Segment | undefined): boolean {
  const tape = useTape();
  const [isInside, setInside] = useState(false);
  const { start = 0, end = 0 } = segment ?? {};
  useEffect(() => tape.onFrame((now) => setInside(start < now && now < end)), [tape, start, end]);
  return isInside;
}

/** The keys as they are now: with the caret in a text, letters need another one held. */
function useKeys(): ((keys: string) => string) & { isTyping: boolean } {
  const [isTyping, setTyping] = useState(isInText);
  useEffect(() => {
    const look = () => setTyping(isInText());
    look(); // a text takes the caret in the moment in which it is selected
    document.addEventListener("focusin", look);
    document.addEventListener("focusout", look);
    return () => {
      document.removeEventListener("focusin", look);
      document.removeEventListener("focusout", look);
    };
  }, []);
  return useMemo(
    () => Object.assign((keys: string) => (isTyping ? `hold+${keys}` : keys), { isTyping }),
    [isTyping],
  );
}
const isInText = () => !!document.activeElement?.matches("textarea[data-segment]");

/** What else the keys of classes do where segments are parts of the same length. */
function usePartHint(): string {
  const { parts } = useTape();
  const rows = useClassRows().filter((r) => r.digit);
  if (!parts || !rows.length) return "";
  const others = rows.filter((r) => !parts.isFor(r.item.id));
  if (!others.length) return "With Shift, the number of a class labels all up to the next change";
  const names = others.map((r) => r.digit).join(" or ");
  return `Press ${names} to begin and to end a label at the pointer`;
}
