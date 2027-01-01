/**
 * The objects of one class on a wall. With a mouse or keys, what is decided leaves at once and the
 * next ones move up. Under a thumb nothing moves: a tap says wrong, and one button says that the
 * rest of the page is right.
 */
import { Check, CircleCheck, ExternalLink, Shapes, Undo2, X } from "lucide-react";
import { type PointerEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { useStore } from "zustand";
import { between, tileAt, tilesAlong, wallsFor } from "@/editor/grid/fit";
import { cn } from "@/lib/cn";
import { count, plural } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import {
  Button,
  Empty,
  IconButton,
  Kbd,
  messageOf,
  Notice,
  OptionList,
  Skeleton,
  Slider,
  Swatch,
  TextButton,
  Waiting,
} from "@/ui";
import type { ObjectClass } from "./checkable";
import { Large } from "./Large";
import { ObjectTile } from "./Tile";
import type { ObjectsWork } from "./work";

const WIDTH = "oa-objects-width"; // how wide people like the tiles, in pixels
const HOLD = 420; // ms after which a resting finger opens an object
/** The key of each other class. With more classes than keys, people type a name. */
const KEYS = "1234567890qwertyuiop";
const MOVING = 170; // ms

const usualWidth = (small: boolean): number =>
  Number(localStorage.getItem(WIDTH)) || (small ? 125 : 148);

/** How many fit, before the wall is there to be measured. */
export function firstSize(small: boolean): { size: number; side: number } {
  const [width, height] = [
    window.innerWidth - (small ? 0 : 480),
    window.innerHeight - (small ? 130 : 190),
  ];
  const walls = wallsFor(width, height, 1);
  const { columns, rows } = walls[closest(walls, width, usualWidth(small))]!;
  return { size: columns * rows, side: Math.ceil((width / columns) * window.devicePixelRatio) };
}

/** The wall whose tiles are closest to a width. */
function closest(walls: readonly { columns: number }[], total: number, wanted: number): number {
  const away = (i: number) => Math.abs(total / walls[i]!.columns - wanted);
  return walls.reduce((best, _, i) => (away(i) < away(best) ? i : best), 0);
}

/** One movement over the wall, from pressing to letting go. */
interface Stroke {
  at: [number, number];
  readonly index: number;
  /** It takes the mark away when it began on an object that has it. */
  readonly marks: boolean;
  moved: boolean;
  hold?: ReturnType<typeof setTimeout>;
}

export function Wall({
  work,
  about,
  classes,
  small,
  onward,
}: {
  work: ObjectsWork;
  about: ObjectClass;
  /** All whose objects can be checked. */
  classes: readonly ObjectClass[];
  small: boolean;
  /** Goes on with the next class that has something left. */
  onward: { name: string; left: number; go: () => void } | null;
}) {
  const go = useNavigate();
  const { objects, loading, error, unsent, exhausted, canUndo } = useStore(work.store);
  const [{ cursor: wanted, anchor: from }, setPlace] = useState({ cursor: 0, anchor: 0 });
  const [marked, setMarked] = useState<ReadonlySet<string>>(new Set());
  const [large, setLarge] = useState(false);
  const [naming, setNaming] = useState(false);
  const [touch, setTouch] = useState(() => window.matchMedia("(pointer: coarse)").matches);
  const [liked, setLiked] = useState(() => usualWidth(small));

  const area = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const element = area.current!;
    const measure = () => {
      const { width, height } = element.getBoundingClientRect();
      setBox({ width, height });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, []);
  const walls = box.width ? wallsFor(box.width, box.height, 1) : [];
  const chosen = walls.length ? closest(walls, box.width, liked) : 0;
  const wall = walls[chosen] ?? { columns: 6, rows: 4 };
  const { columns, rows } = wall;
  const size = columns * rows;
  useEffect(() => {
    const side = Math.ceil((box.width / columns) * window.devicePixelRatio);
    if (box.width) work.resize(columns * rows, side);
  }, [work, box.width, columns, rows]);

  const shown = objects.slice(0, size);
  const cursor = Math.min(wanted, shown.length - 1);
  const anchor = Math.min(from, shown.length - 1);
  const selection = cursor < 0 ? [] : between(anchor, cursor, columns, shown.length);
  const current = shown[cursor];
  const wrong = shown.filter((o) => marked.has(o.id));

  // --- What moves up comes from where it was, so that the eye can follow.
  const places = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const before = places.current;
    places.current = new Map(objects.slice(0, size).map((o, i) => [o.id, i]));
    if (!before.size || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    for (const tile of area.current!.querySelectorAll<HTMLElement>("[data-id]")) {
      const [was, is] = [before.get(tile.dataset.id!), places.current.get(tile.dataset.id!)!];
      if (was === is) continue;
      const by = (was ?? is) - is;
      const start =
        was === undefined
          ? { opacity: 0 }
          : Math.abs(by) < columns
            ? { transform: `translateX(${by * 100}%)` }
            : { transform: `translateY(${Math.round(by / columns) * 100}%)` };
      tile.animate([start, { opacity: 1, transform: "none" }], {
        duration: MOVING,
        easing: "cubic-bezier(0.16, 1, 0.3, 1)",
      });
    }
  }, [objects, size, columns]);

  // --- Saying something about them

  const say = (verdict: "right" | "wrong" | "other", classId: string | null = null) => {
    if (!selection.length) return;
    work.decide({ ids: selection.map((i) => shown[i]!.id), verdict, classId });
    const first = Math.min(...selection);
    setPlace({ cursor: first, anchor: first });
    setNaming(false);
  };
  const finishPage = () => {
    // Who presses it twice has not seen the next page.
    const pictures = [...area.current!.querySelectorAll("img")];
    if (!shown.length || !pictures.every((p) => p.complete)) return;
    work.decide(
      { ids: wrong.map((o) => o.id), verdict: "wrong", classId: null },
      {
        ids: shown.filter((o) => !marked.has(o.id)).map((o) => o.id),
        verdict: "right",
        classId: null,
      },
    );
    setMarked(new Set());
    setPlace({ cursor: 0, anchor: 0 });
  };
  const undo = () => {
    const at = work.undo();
    if (at !== null && at < size) setPlace({ cursor: at, anchor: at });
  };
  const open = () => current && go(`/tasks/${current.task_id}`);
  const others = classes.filter(
    (c) => c.id !== about.id && selection.every((i) => c.kinds?.includes(shown[i]!.kind)),
  );

  const move = (step: number, extend: boolean) => {
    const next = cursor + step;
    const turns =
      Math.abs(step) === 1 && Math.floor(next / columns) !== Math.floor(cursor / columns);
    if (next < 0 || next >= shown.length || (extend && turns)) return;
    setPlace({ cursor: next, anchor: extend ? anchor : next });
  };
  const arrows = [
    ["arrowright", 1],
    ["arrowleft", -1],
    ["arrowdown", columns],
    ["arrowup", -columns],
  ] as const;
  useShortcuts([
    { keys: "r", label: "Right", group: "Say about it", repeat: true, run: () => say("right") },
    { keys: "w", label: "Wrong", group: "Say about it", run: () => say("wrong") },
    {
      keys: "c",
      label: "Another class",
      group: "Say about it",
      run: () => current && setNaming(!naming),
    },
    { keys: "mod+z", label: "Undo", group: "Say about it", run: undo },
    {
      keys: "enter",
      label: "The rest of the page is right",
      group: "Say about it",
      run: (event) => {
        const button = (event.target as Element | null)?.closest?.<HTMLElement>("button, a");
        if (button) button.click();
        else if (shown.length) finishPage();
        else onward?.go();
      },
    },
    { keys: "o", label: "Open in its picture", group: "Objects", run: open },
    { keys: "space", label: "See it large", group: "Objects", run: () => setLarge(!large) },
    ...arrows.map(([keys, step], i) => ({
      keys,
      label: i ? undefined : "Next one",
      group: "Objects",
      repeat: true,
      run: () => move(step, false),
    })),
    ...arrows.map(([keys, step], i) => ({
      keys: `shift+${keys}`,
      label: i ? undefined : "Choose several",
      group: "Objects",
      repeat: true,
      run: () => !large && move(step, true),
    })),
    {
      keys: "escape",
      inFields: true,
      run: () => {
        if (naming) setNaming(false);
        else if (large) setLarge(false);
        else setPlace({ cursor, anchor: cursor });
      },
    },
  ]);
  const hasKeys = others.length <= KEYS.length;
  useShortcuts(
    others.slice(0, KEYS.length).map((c, i) => ({
      keys: KEYS[i]!,
      label: c.name,
      group: "Another class",
      run: () => say("other", c.id),
    })),
    naming && hasKeys,
  );

  // --- Mouse and fingers

  const stroke = useRef<Stroke | null>(null);
  const place = (event: PointerEvent): [number, number] => {
    const { left, top } = area.current!.getBoundingClientRect();
    return [(event.clientX - left) / box.width, (event.clientY - top) / box.height];
  };
  const mark = (indexes: number[], on: boolean) =>
    setMarked((before) => {
      const next = new Set(before);
      for (const i of indexes) if (shown[i]) next[on ? "add" : "delete"](shown[i].id);
      return next;
    });
  const press = (event: PointerEvent) => {
    const isTouch = event.pointerType === "touch";
    setTouch(isTouch);
    if (event.button !== 0 || !event.isPrimary) return;
    const at = place(event);
    const index = tileAt(wall, ...at);
    const object = shown[index];
    if (!object) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const now: Stroke = { at, index, marks: !marked.has(object.id), moved: false };
    stroke.current = now;
    if (!isTouch) return setPlace({ cursor: index, anchor: event.shiftKey ? anchor : index });
    now.hold = setTimeout(() => {
      stroke.current = null;
      setPlace({ cursor: index, anchor: index });
      setLarge(true);
    }, HOLD);
  };
  const drag = (event: PointerEvent) => {
    const at = place(event);
    const now = stroke.current;
    const index = tileAt(wall, ...at);
    if (!now) {
      // The key is for what the mouse points at, so nobody has to click it first.
      if (event.pointerType === "mouse" && selection.length < 2 && !naming && shown[index])
        setPlace({ cursor: index, anchor: index });
      return;
    }
    const [dx, dy] = [(at[0] - now.at[0]) * box.width, (at[1] - now.at[1]) * box.height];
    if (!now.moved && Math.hypot(dx, dy) < (event.pointerType === "touch" ? 10 : 3)) return;
    clearTimeout(now.hold);
    now.moved = true;
    if (event.pointerType === "touch") mark(tilesAlong(wall, now.at, at), now.marks);
    else if (shown[index]) setPlace({ cursor: index, anchor });
    now.at = at;
  };
  const lift = () => {
    const now = stroke.current;
    stroke.current = null;
    clearTimeout(now?.hold);
    if (now && touch && !now.moved) mark([now.index], now.marks);
  };

  const isOver = exhausted && !loading && objects.length === 0;
  const n = selection.length;
  const buttons = (
    <div
      role="group"
      aria-label={n > 1 ? plural(n, "chosen object") : "This object"}
      className="scroll-x flex min-w-0 items-center gap-1 rounded-lg bg-raised p-1.5 shadow-pop @max-[53rem]:order-first @max-[53rem]:col-span-2 @max-[53rem]:justify-self-center"
    >
      <Say keys="r" icon={Check} tone="text-good" onSay={() => say("right")}>
        Right
      </Say>
      <Say keys="w" icon={X} tone="text-bad" onSay={() => say("wrong")}>
        Wrong
      </Say>
      {others.length > 0 && (
        <Say keys="c" icon={Shapes} pressed={naming} onSay={() => setNaming(!naming)}>
          Another class
        </Say>
      )}
      <Say keys="o" icon={ExternalLink} onSay={open}>
        Open
      </Say>
    </div>
  );
  return (
    <section
      aria-label={about.name}
      className="@container flex min-h-0 min-w-0 flex-1 select-none flex-col text-small"
    >
      {(!!error || !!unsent) && (
        <Notice
          tone="bad"
          className="mx-2 mb-2"
          title={unsent ? "What you said is not kept yet" : "The next objects could not be loaded"}
          action={!unsent && <TextButton onClick={() => void work.fill()}>Try again</TextButton>}
        >
          {messageOf(unsent ?? error)}
        </Notice>
      )}
      <div className="relative min-h-0 flex-1 overflow-hidden md:rounded-md">
        {isOver && (
          <Empty
            icon={CircleCheck}
            title={`Nothing of ${about.name} is left`}
            className="pt-24"
            action={
              onward && (
                <Button variant="primary" onClick={onward.go}>
                  Go on with {onward.name}
                  <span className="num">{count(onward.left)}</span>
                  {!touch && <Kbd keys="enter" inverted />}
                </Button>
              )
            }
          >
            Everything that a model called {about.name} is decided, in the pictures that nobody is
            working on.
          </Empty>
        )}
        <div
          ref={area}
          role="group"
          aria-label="Objects"
          onPointerDown={press}
          onPointerMove={drag}
          onPointerUp={lift}
          onPointerCancel={() => {
            clearTimeout(stroke.current?.hold);
            stroke.current = null;
          }}
          onDoubleClick={() => !touch && current && setLarge(true)}
          onContextMenu={(e) => touch && e.preventDefault()}
          className={cn(
            "absolute inset-0 grid touch-none gap-0.75 [-webkit-touch-callout:none]",
            isOver && "invisible",
          )}
          style={{
            gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
            gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`,
          }}
        >
          {shown.map((object, i) => (
            <ObjectTile
              key={object.id}
              object={object}
              index={i}
              color={about.color}
              current={i === cursor && !touch}
              selected={n > 1 && selection.includes(i)}
              wrong={marked.has(object.id)}
            />
          ))}
          {loading && shown.length === 0 && (
            <Waiting>
              {Array.from({ length: size }, (_, i) => (
                <Skeleton key={i} className="h-full rounded-none" />
              ))}
            </Waiting>
          )}
        </div>
        {large && current && (
          <Large
            object={current}
            color={about.color}
            onStep={(by) => move(by, false)}
            onClose={() => setLarge(false)}
          />
        )}
        {naming && (
          <div
            role="group"
            aria-label="Which class is it?"
            className={cn(
              "absolute inset-x-0 bottom-3 z-30 mx-auto max-h-[calc(100%-1.5rem)] w-fit max-w-[calc(100%-1.5rem)] animate-pop overflow-y-auto rounded-md bg-raised shadow-pop",
              hasKeys ? "grid grid-cols-2 p-1.5" : "flex w-80 flex-col",
            )}
          >
            {hasKeys ? (
              others.map((c, i) => (
                <Say key={c.id} keys={KEYS[i]!} onSay={() => say("other", c.id)}>
                  <Swatch color={c.color} />
                  <span className="min-w-28 flex-1 truncate text-left">{c.name}</span>
                </Say>
              ))
            ) : (
              <OptionList
                className="max-h-80"
                placeholder="Which class is it?"
                options={others.map((c) => ({
                  value: c.id,
                  text: c.name,
                  label: (
                    <span className="flex items-center gap-2">
                      <Swatch color={c.color} />
                      {c.name}
                    </span>
                  ),
                }))}
                onPick={(id) => say("other", id)}
              />
            )}
          </div>
        )}
      </div>
      <footer
        data-answers
        className={cn(
          "shrink-0",
          small
            ? "space-y-2 px-3 pt-2 pb-[calc(0.75rem+env(safe-area-inset-bottom))]"
            : "grid grid-cols-[minmax(0,1fr)_minmax(0,auto)_minmax(max-content,1fr)] items-center gap-x-4 gap-y-3 pt-3 @max-[53rem]:grid-cols-[minmax(0,1fr)_auto]",
          isOver && "hidden",
        )}
      >
        {small ? (
          <>
            <p aria-live="polite" className="truncate text-caption text-ink-2">
              {large
                ? "Swipe for the next one"
                : wrong.length
                  ? `${count(wrong.length)} wrong. Tap again to take it back`
                  : "Tap what is wrong. Hold to see it large"}
            </p>
            {large ? (
              buttons
            ) : (
              <div className="flex gap-2">
                <IconButton
                  icon={Undo2}
                  label="Undo"
                  size="lg"
                  disabled={!canUndo}
                  onClick={undo}
                />
                <Button
                  variant="primary"
                  size="lg"
                  icon={Check}
                  className="flex-1"
                  disabled={!shown.length}
                  onClick={finishPage}
                >
                  {wrong.length ? "The rest is right" : "All are right"}
                  <span className="num">{shown.length - wrong.length}</span>
                </Button>
              </div>
            )}
          </>
        ) : (
          <>
            <div className="flex min-w-0 items-center gap-2 text-ink-3">
              <IconButton
                icon={Undo2}
                label="Undo"
                keys="mod+z"
                disabled={!canUndo}
                onClick={undo}
              />
              {walls.length > 1 && (
                <span className="w-24 shrink-0">
                  <Slider
                    aria-label="Size of the objects"
                    min={0}
                    max={walls.length - 1}
                    value={walls.length - 1 - chosen}
                    onChange={(value) => {
                      const { columns } = walls[walls.length - 1 - value]!;
                      const width = Math.round(box.width / columns);
                      localStorage.setItem(WIDTH, String(width));
                      setLiked(width);
                    }}
                  />
                </span>
              )}
              <p aria-live="polite" className="num ml-1 truncate text-caption text-ink-2">
                {n > 1 && `${count(n)} chosen`}
              </p>
            </div>
            {buttons}
            <div className="flex justify-end">
              <Button variant="primary" disabled={!shown.length} onClick={finishPage}>
                All <span className="num">{shown.length}</span> are right
                <Kbd keys="enter" inverted />
              </Button>
            </div>
          </>
        )}
      </footer>
    </section>
  );
}

/** One thing to say about what is chosen, with its key. */
function Say({
  keys,
  icon: Icon,
  tone,
  pressed,
  onSay,
  children,
}: {
  keys: string;
  icon?: typeof Check;
  tone?: string;
  pressed?: boolean;
  onSay: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={(e) => {
        onSay();
        if (e.detail) e.currentTarget.blur(); // the keys are for the wall again
      }}
      className={cn(
        "flex h-9 shrink-0 items-center gap-2 rounded-md px-3 font-[560] transition-colors hover:bg-hover pointer-coarse:h-11 max-sm:gap-1.5 max-sm:px-2",
        pressed && "bg-pressed",
      )}
    >
      {Icon && <Icon aria-hidden className={cn("size-4", tone)} />}
      {children}
      <Kbd keys={keys} className="pointer-coarse:hidden" />
    </button>
  );
}
