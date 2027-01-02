import { Play, Plus, TriangleAlert } from "lucide-react";
import { memo, useLayoutEffect, useRef } from "react";
import { cn } from "@/lib/cn";
import { clock } from "@/lib/format";
import { secondText } from "@/lib/labels";
import { Menu, Swatch, TextButton, Tooltip } from "@/ui";
import { useClasses, useSession } from "../context";
import { useSmall } from "../Frame";
import { useClassRows } from "../panels/classList";
import { type Attribute, isSuggestion } from "../types";
import { Interlinear } from "./Interlinear";
import type { Places } from "./layers";
import { lengthOf, type Segment } from "./segments";
import { Area, type Caret } from "./TextArea";
import { useTape } from "./useTape";
import { placedIn } from "./words";

/** Where a name is too long it loses its middle, because names in a list differ at the end. */
export function Name({ className, children }: { className?: string; children: string }) {
  return (
    <span className={cn("flex min-w-0 whitespace-pre", className)}>
      {/* Not "truncate", which takes the space away when the last word has eight letters. */}
      <span className="overflow-hidden text-ellipsis">{children.slice(0, -8)}</span>
      <span>{children.slice(-8)}</span>
    </span>
  );
}

/** One segment: when, who, and what they say. */
export const Row = memo(function Row({
  segment,
  selected,
  isActive,
  sounding,
  wrong,
  off,
  written,
  caret,
  readOnly,
  theirs,
  places,
  isLost,
}: {
  segment: Segment;
  selected: boolean;
  /** It is selected, or something that lies in it. */
  isActive: boolean;
  sounding: boolean;
  wrong: boolean;
  /** Its class is hidden. */
  off: boolean;
  written: boolean;
  /** Set when the text should take the focus, and where in it. */
  caret: Caret | null;
  readOnly: boolean;
  /** The segments of the person somebody compares with. */
  theirs?: Segment[];
  /** What lies in it, when classes lie in each other. */
  places?: Places;
  /** It lies in nothing, although it should. */
  isLost?: boolean;
}) {
  const tape = useTape();
  const session = useSession();
  const classes = useClasses();
  const small = useSmall();
  const { id, start, label } = segment;
  const owner = classes.get(label.class_id);
  const named = tape.nameOf(segment);
  const open = isSuggestion(label);
  const pick = (event: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }) => {
    const many = event.metaKey || event.ctrlKey || event.shiftKey;
    session.select([id], many ? "toggle" : "replace");
  };
  const select = (event: React.MouseEvent) => {
    pick(event);
    if (!tape.player.playing) tape.seek(start);
  };
  const selects = `Select ${owner?.name ?? "segment"} at ${clock(start)}`;
  // The class is changed in the bar, or at the lower edge of a phone. Whose voice it is stands in a
  // menu here, because that is said for many segments at once.
  const picks = readOnly || !tape.hasVoices;
  const name = (
    <button
      type="button"
      aria-label={picks ? selects : undefined}
      onClick={picks ? select : undefined}
      className={cn(
        "flex h-8 shrink-0 items-center gap-2 rounded-sm px-1.5 text-left font-[560] hover:bg-hover",
        small ? "h-11 min-w-0 flex-1" : written ? "w-(--names)" : "max-w-80",
        off && "opacity-45",
        !owner && "text-ink-2 italic",
      )}
    >
      <Mark color={owner?.color} isOpen={open} />
      <Name>{named}</Name>
    </button>
  );
  return (
    <div
      data-row={id}
      data-active={isActive || undefined}
      onPointerEnter={() => session.hover(id)}
      className={cn(
        "group group/row mx-2 flex items-start gap-3 rounded-md px-2 py-1 transition-colors duration-150",
        small && "flex-wrap gap-x-1 gap-y-0 pb-2",
        selected && (places ? "bg-accent-soft/40" : "bg-accent-soft"),
      )}
    >
      <Tooltip content="Play it" side="right">
        <button
          type="button"
          onClick={(event) => {
            pick(event);
            tape.hear(segment);
          }}
          aria-label={`Play from ${clock(start)}`}
          className={cn(
            "num flex h-8 w-18 shrink-0 items-center justify-end gap-1.5 rounded-sm pr-1 text-ink-3 hover:bg-hover hover:text-ink pointer-coarse:h-11",
            sounding && "font-[580] text-accent-ink",
          )}
        >
          <Play
            aria-hidden
            className="size-2.5 fill-current opacity-0 transition-opacity group-hover:opacity-100 pointer-coarse:opacity-60"
          />
          {clock(start)}
        </button>
      </Tooltip>
      {picks ? name : <Who segment={segment} trigger={name} />}
      <div
        className={cn(
          "min-w-0 max-w-3xl flex-1",
          small && "-mt-2 order-last max-w-none basis-full pl-1",
        )}
      >
        {written ? (
          <Texts
            segment={segment}
            caret={caret}
            readOnly={readOnly}
            open={open}
            sounding={sounding}
          />
        ) : (
          !small && (
            <button
              type="button"
              aria-label={selects}
              onClick={select}
              className="block h-8 w-full"
            />
          )
        )}
        {places && <Interlinear upper={segment} places={places} readOnly={readOnly} />}
        {isLost && (
          <p className="px-1.5 pb-1 text-bad text-caption">
            It lies in no {tape.layers.above(label.class_id)?.name}. Move its edges, or those of the{" "}
            {tape.layers.above(label.class_id)?.name}
          </p>
        )}
        {theirs && <Theirs segment={segment} theirs={theirs} readOnly={readOnly} />}
      </div>
      <span className="ml-auto flex h-8 shrink-0 items-center gap-2 text-caption text-ink-3 pointer-coarse:h-11">
        {wrong && <TriangleAlert className="size-3.5 text-bad" aria-label="Needs attention" />}
        <span className="num w-12 text-right">{lengthOf(segment)}</span>
      </span>
    </div>
  );
});

/** The color of its class, and dashed as on the waveform while nobody has checked it. */
function Mark({ color = "var(--ink-4)", isOpen }: { color?: string; isOpen: boolean }) {
  if (!isOpen) return <Swatch color={color} />;
  return (
    <>
      <span
        aria-hidden
        className="size-2.5 shrink-0 rounded-[3px] border-[1.5px] border-dashed"
        style={{ borderColor: color }}
      />
      <span className="sr-only">Suggested: </span>
    </>
  );
}

/** The attributes that are written below what is said. A sentence can have several translations. */
export function textsIn(attributes: Attribute[] | undefined, isLayered: boolean): Attribute[] {
  const printed = secondText(attributes);
  if (isLayered) return (attributes ?? []).filter((a) => a.type === "text");
  return printed ? [printed] : [];
}

/** Gives a segment, or all of the same voice, to somebody: those who speak here, and one more. */
function Who({ segment, trigger }: { segment: Segment; trigger: React.ReactElement }) {
  const session = useSession();
  const tape = useTape();
  const rows = useClassRows().filter((r) => r.item.kinds.includes("segment"));
  const ofWhom = (pick: (classId: string) => void, keys = "") =>
    rows.map(({ item, digit, isNext }) => ({
      label: (
        <span className="flex items-center gap-2">
          {isNext ? <Plus aria-hidden className="size-2.5" /> : <Swatch color={item.color} />}
          {item.name}
        </span>
      ),
      keys: digit && keys + digit,
      checked: !keys && item.id === segment.label.class_id,
      onSelect: () => pick(item.id),
    }));
  return (
    <Menu
      align="start"
      trigger={trigger}
      items={[
        tape.hasVoices && { heading: "This segment" },
        ...ofWhom((id) => session.reclass([segment.id], id)),
        ...(tape.hasVoices
          ? [
              { heading: `Everything of ${tape.nameOf(segment)}` },
              ...ofWhom((id) => tape.nameVoice(segment, id), "shift+"),
            ]
          : []),
      ]}
    />
  );
}

function Texts({
  segment,
  caret,
  readOnly,
  open,
  sounding,
}: {
  segment: Segment;
  caret: Caret | null;
  readOnly: boolean;
  open: boolean;
  sounding: boolean;
}) {
  const tape = useTape();
  const session = useSession();
  const classes = useClasses();
  const all = useRef<HTMLDivElement>(null);
  const correcting = useRef(false);
  useLayoutEffect(() => {
    if (caret?.until !== undefined) correcting.current = true;
  }, [caret]);
  const { id, label } = segment;
  const isLayered = tape.layers.has(label.class_id);
  const more = textsIn(classes.get(label.class_id)?.attributes, isLayered);

  const enter = (area: HTMLTextAreaElement) => {
    if (correcting.current) tape.resume(segment, area.selectionEnd);
    else {
      const fields = [...all.current!.querySelectorAll<HTMLTextAreaElement>("textarea")];
      const next = fields[fields.indexOf(area) + 1];
      if (next) next.focus();
      else tape.finish();
    }
  };
  const write = (field: string, text: string) =>
    session.update(
      id,
      { attributes: { ...label.attributes, [field]: text } },
      `written:${id}:${field}`,
    );
  return (
    <div ref={all}>
      <Area
        segment={segment}
        value={segment.text}
        words={placedIn(segment)}
        sounding={sounding}
        caret={caret}
        readOnly={readOnly}
        faint={open}
        label={`What is said at ${clock(segment.start)}`}
        placeholder={readOnly ? "Nothing written" : "Write what is said"}
        onChange={(text) => tape.setText(segment, text)}
        onBlur={() => {
          correcting.current = false;
        }}
        onEnter={enter}
      />
      {more.map((attribute) => {
        const said = label.attributes[attribute.id];
        if (!said && readOnly) return null;
        return (
          <Area
            key={attribute.id}
            segment={segment}
            field={attribute.id}
            value={typeof said === "string" ? said : ""}
            readOnly={readOnly}
            faint
            small
            label={`${attribute.name}, at ${clock(segment.start)}`}
            placeholder={attribute.name}
            onChange={(text) => write(attribute.id, text)}
            // Most of it is the same, so only what differs has to be typed.
            onFocus={() =>
              !readOnly && !isLayered && !said && segment.text && write(attribute.id, segment.text)
            }
            onEnter={enter}
          />
        );
      })}
    </div>
  );
}

/** What somebody else wrote for the same time, when it differs. */
function Theirs({
  segment,
  theirs,
  readOnly,
}: {
  segment: Segment;
  theirs: Segment[];
  readOnly: boolean;
}) {
  const tape = useTape();
  const shared = (s: Segment) => Math.min(s.end, segment.end) - Math.max(s.start, segment.start);
  const atOnce = theirs.filter(
    (s) => shared(s) > 0.5 * Math.min(s.end - s.start, segment.end - segment.start),
  );
  // Of several people at once, only the same one.
  const own = atOnce.filter((s) => s.label.class_id === segment.label.class_id);
  const same = own.length ? own : atOnce;
  const text = same
    .map((s) => s.text)
    .join(" ")
    .trim();
  if (!same.length) return <p className="px-1.5 pb-1 text-caption text-ink-3">Not in theirs</p>;
  if (!text || text === segment.text.trim()) return null;
  return (
    <p dir="auto" className="px-1.5 pb-1 text-ink-3 text-small">
      {text}{" "}
      {!readOnly && (
        <TextButton onClick={() => tape.setText(segment, text)}>Use this text</TextButton>
      )}
    </p>
  );
}
