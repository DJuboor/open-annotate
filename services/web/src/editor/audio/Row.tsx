import { Play, Plus, Sparkles, TriangleAlert } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { clock, percent } from "@/lib/format";
import { secondText } from "@/lib/labels";
import { isMac } from "@/lib/shortcuts";
import { IconButton, Kbd, Menu, Swatch, TextButton, Tooltip } from "@/ui";
import { useClasses, useSession } from "../context";
import { useSmall } from "../Frame";
import { useClassRows } from "../panels/classList";
import { isSuggestion } from "../types";
import { isFromRight } from "./draw";
import { lengthOf, piecesOf, type Segment } from "./segments";
import { useTape } from "./useTape";
import { isUnsure, type Placed, placedIn, spokenAt } from "./words";

/** Where in a text the focus goes; until is set when a word is chosen, to type over it. */
type Caret = { caret: number; until?: number };

/** Where a name is too long it loses its middle, because names in a list differ at the end. */
export function Name({ className, children }: { className?: string; children: string }) {
  return (
    <span className={cn("flex min-w-0 whitespace-pre", className)}>
      <span className="truncate">{children.slice(0, -8)}</span>
      <span>{children.slice(-8)}</span>
    </span>
  );
}

/** One segment: when, who, and what they say. */
export const Row = memo(function Row({
  segment,
  selected,
  sounding,
  wrong,
  off,
  written,
  caret,
  readOnly,
  theirs,
}: {
  segment: Segment;
  selected: boolean;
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
  // On a phone the classes are at the lower edge, so a tap only selects. Whose voice it is stands
  // in a menu there as well, because that is said for many segments at once.
  const picks = small && (readOnly || !tape.hasVoices);
  const name = (
    <button
      type="button"
      disabled={readOnly && !picks}
      aria-label={picks ? selects : undefined}
      onClick={picks ? select : undefined}
      className={cn(
        "flex h-8 shrink-0 items-center gap-2 rounded-sm px-1.5 text-left font-[560] enabled:hover:bg-hover",
        small ? "h-11 min-w-0 flex-1" : written ? "w-(--names)" : "max-w-80",
        off && "opacity-45",
        !owner && "text-ink-2 italic",
      )}
    >
      <Swatch color={owner?.color ?? "var(--ink-4)"} />
      <Name>{named}</Name>
    </button>
  );
  return (
    <div
      data-row={id}
      onPointerEnter={() => session.hover(id)}
      className={cn(
        "group mx-2 flex items-start gap-3 rounded-md px-2 py-1 transition-colors duration-150",
        small && "flex-wrap gap-x-1 gap-y-0 pb-2",
        selected && "bg-accent-soft",
      )}
    >
      <Tooltip content="Play it" side="right">
        <button
          type="button"
          onClick={(event) => {
            pick(event);
            tape.player.play(segment);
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
      {readOnly || picks ? name : <Who segment={segment} trigger={name} />}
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
        {theirs && <Theirs segment={segment} theirs={theirs} readOnly={readOnly} />}
      </div>
      <span className="ml-auto flex h-8 shrink-0 items-center gap-2 text-caption text-ink-3 pointer-coarse:h-11">
        {wrong && <TriangleAlert className="size-3.5 text-bad" aria-label="Needs attention" />}
        {open &&
          (readOnly ? (
            <Sparkles className="size-3.5" aria-label="Suggested" />
          ) : (
            <IconButton
              icon={Sparkles}
              size={small ? "md" : "xs"}
              label="Suggested. Click when it is right"
              onClick={() => tape.confirm([segment])}
            />
          ))}
        {open && label.confidence != null && (
          <span className="num">{percent(label.confidence)}</span>
        )}
        <span className="num w-12 text-right">{lengthOf(segment)}</span>
      </span>
    </div>
  );
});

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
  const second = useRef<HTMLTextAreaElement>(null);
  const correcting = useRef(false);
  useLayoutEffect(() => {
    if (caret?.until !== undefined) correcting.current = true;
  }, [caret]);
  const { id, label } = segment;
  const printed = secondText(classes.get(label.class_id)?.attributes);

  const enter = (area: HTMLTextAreaElement) => {
    if (correcting.current) tape.resume(segment, area.selectionEnd);
    else if (printed && area !== second.current) {
      second.current?.focus();
    } else tape.finish();
  };
  const write = (text: string) =>
    session.update(
      id,
      { attributes: { ...label.attributes, [printed!.id]: text } },
      `written:${id}`,
    );
  const said = label.attributes[printed?.id ?? ""];
  return (
    <>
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
      {printed && (said || !readOnly) && (
        <Area
          ref={second}
          segment={segment}
          value={typeof said === "string" ? said : ""}
          readOnly={readOnly}
          faint
          small
          label={`${printed.name}, at ${clock(segment.start)}`}
          placeholder={printed.name}
          onChange={write}
          // Most of it is the same, so only what differs has to be typed.
          onFocus={() => !readOnly && !said && segment.text && write(segment.text)}
          onEnter={enter}
        />
      )}
    </>
  );
}

const TEXT =
  "whitespace-pre-wrap break-words px-1.5 py-1 text-reading leading-6 [overflow-wrap:anywhere] pointer-coarse:py-1.5";

const NO_WORDS: readonly Placed[] = [];

/** A text that is always open to be typed in, as high as its lines. */
function Area({
  ref,
  segment,
  value,
  words = NO_WORDS,
  sounding = false,
  caret,
  readOnly,
  faint,
  small,
  label,
  placeholder,
  onChange,
  onFocus,
  onBlur,
  onEnter,
}: {
  ref?: React.RefObject<HTMLTextAreaElement | null>;
  segment: Segment;
  value: string;
  /** When its words are said, to show which one is heard and which a model was unsure of. */
  words?: readonly Placed[];
  sounding?: boolean;
  caret?: Caret | null;
  readOnly: boolean;
  faint: boolean;
  small?: boolean;
  label: string;
  placeholder: string;
  onChange: (text: string) => void;
  onFocus?: () => void;
  onBlur?: () => void;
  onEnter: (area: HTMLTextAreaElement) => void;
}) {
  const tape = useTape();
  const session = useSession();
  const own = useRef<HTMLTextAreaElement>(null);
  const field = ref ?? own;
  const [typed, setTyped] = useState<{ tag: string; at: number } | null>(null);
  const [mark, setMark] = useState(0);
  const offered = typed
    ? tape.tags.filter(
        (t) => typed.tag === "[" || t.toLowerCase().startsWith(typed.tag.toLowerCase()),
      )
    : [];
  useLayoutEffect(() => {
    if (!caret || !field.current) return;
    field.current.focus({ preventScroll: true });
    field.current.setSelectionRange(caret.caret, caret.until ?? caret.caret);
  }, [caret, field]);

  const copy = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!sounding || !words.length) return;
    let shown: Element | null = null;
    const show = (next: Element | null) => {
      if (next === shown) return;
      shown?.removeAttribute("data-heard");
      next?.setAttribute("data-heard", "");
      shown = next;
    };
    const forget = tape.onFrame((now) => {
      const heard = tape.player.playing ? spokenAt(words, now) : undefined;
      show(heard ? (copy.current?.querySelector(`[data-word="${heard.index}"]`) ?? null) : null);
    });
    return () => {
      forget();
      show(null);
    };
  }, [tape, sounding, words]);

  /** What is typed after "[" or "(", when the project has tags that begin like that. */
  const look = (area: HTMLTextAreaElement) => {
    const at = area.selectionEnd;
    const tag = /[[(][^\])]*$/.exec(area.value.slice(0, at))?.[0];
    setTyped(tag && !readOnly ? { tag, at: at - tag.length } : null);
    setMark(0);
  };
  const insert = (tag: string) => {
    const area = field.current!;
    const { at, tag: begun } = typed!;
    area.focus();
    area.setSelectionRange(at, at + begun.length);
    // Typed by the browser, so that its own way to take things back knows it.
    document.execCommand("insertText", false, tag);
    setTyped(null);
  };

  const keys = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const area = event.currentTarget;
    const { selectionStart: start, selectionEnd: end } = area;
    const plain = !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey;
    const undo = (isMac ? event.metaKey : event.ctrlKey) && event.key.toLowerCase() === "z";
    const across = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (plain && offered.length && (event.key === "Enter" || event.key === "Tab"))
      insert(offered[mark]!);
    else if (plain && offered.length && event.key === "Escape") setTyped(null);
    else if (plain && offered.length > 1 && across)
      setMark((mark + across + offered.length) % offered.length);
    else if (plain && event.key === "Enter") onEnter(area);
    else if (plain && event.key === "Escape") {
      area.blur();
      session.select([]);
    } else if (plain && across && caret?.until && start === caret.caret && end === caret.until)
      // The word that was heard is chosen, and it was the one before or after.
      tape.otherWord(
        segment,
        { start, end },
        area.matches(":dir(rtl)") ? (-across as 1 | -1) : (across as 1 | -1),
      );
    else if (plain && event.key === "ArrowUp" && start === end && !start) tape.go(-1);
    else if (plain && event.key === "ArrowDown" && start === end && end === area.value.length)
      tape.go(1);
    else if (undo && event.shiftKey) session.redo();
    else if (undo) session.undo();
    else return;
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    // The invisible copy gives the field the height of its text, and marks words in it.
    <div className="relative rounded-sm hover:bg-hover has-[textarea:focus]:bg-surface has-[textarea:focus]:ring-[1.5px] has-[textarea:focus]:ring-accent">
      <div
        ref={copy}
        aria-hidden
        dir={isFromRight(value) ? "rtl" : "auto"}
        className={cn(TEXT, "min-h-8 text-transparent", small && "text-body leading-5.5")}
      >
        {piecesOf(value, tape.tags, words).map(({ text, at, isUnknown, word }) =>
          isUnknown || word ? (
            <span
              key={at}
              data-unknown-tag={isUnknown ? text : undefined}
              data-word={word?.index}
              data-unsure={(word && isUnsure(word.word)) || undefined}
              className={cn(
                "rounded-xs data-heard:bg-accent-soft data-heard:shadow-[0_0_0_2px_var(--accent-soft)]",
                "data-unsure:underline data-unsure:decoration-[1.5px] data-unsure:decoration-dotted data-unsure:decoration-warn data-unsure:underline-offset-4",
                isUnknown &&
                  "underline decoration-[1.5px] decoration-need decoration-wavy underline-offset-3",
              )}
            >
              {text}
            </span>
          ) : (
            text
          ),
        )}{" "}
      </div>
      <textarea
        ref={field}
        rows={1}
        dir={isFromRight(value) ? "rtl" : "auto"}
        data-segment={segment.id}
        aria-label={label}
        placeholder={placeholder}
        value={value}
        readOnly={readOnly}
        onClick={(event) => {
          const { selectionStart: start, selectionEnd: end } = event.currentTarget;
          // A click on a word goes there. One that selects text, or comes while it plays, does not.
          if (start === end && !tape.player.playing) tape.goToWord(words, start);
        }}
        onChange={(event) => {
          onChange(event.target.value);
          if (tape.tags.length) look(event.target);
        }}
        onFocus={() => {
          onFocus?.();
          if (session.state.selected.size !== 1 || !session.state.selected.has(segment.id))
            session.select([segment.id]);
          const { now, playing } = tape.player;
          if (!playing && (now < segment.start || now >= segment.end)) tape.seek(segment.start);
        }}
        onBlur={() => {
          setTyped(null);
          onBlur?.();
        }}
        onKeyDown={keys}
        className={cn(
          TEXT,
          "absolute inset-0 size-full resize-none overflow-hidden bg-transparent outline-none placeholder:text-ink-4",
          faint && "text-ink-2",
          small && "text-body leading-5.5",
        )}
      />
      {offered.length > 0 && (
        <div
          role="listbox"
          aria-label="Tags of this project"
          className="absolute top-full left-0 z-20 mt-1 flex max-w-full flex-wrap gap-1 rounded-md bg-raised p-1 shadow-pop"
        >
          {offered.map((tag, i) => (
            <button
              key={tag}
              type="button"
              role="option"
              aria-selected={i === mark}
              tabIndex={-1}
              // The text keeps the focus.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => insert(tag)}
              className="flex h-8 items-center gap-1.5 rounded-sm px-2.5 font-[540] text-small hover:bg-hover aria-selected:bg-accent-soft aria-selected:text-accent-ink pointer-coarse:h-11"
            >
              {tag}
              {i === mark && (
                <span className="pointer-coarse:hidden">
                  <Kbd keys="enter" />
                </span>
              )}
            </button>
          ))}
        </div>
      )}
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
