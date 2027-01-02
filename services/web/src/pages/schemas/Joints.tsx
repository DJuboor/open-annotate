/** The points of a class: placed on a drawing, connected by dropping one on another, named in a list. */
import { FlipHorizontal2, X } from "lucide-react";
import { type PointerEvent as ReactPointerEvent, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { Button, IconButton, Info, Input, Menu, MultiCombobox, TextButton } from "@/ui";
import { AddLine, FormPart, useProblem } from "./designer";
import { publishedBelow, useDraft } from "./draft";
import { idFor, type ObjectClass, type Skeleton } from "./edits";
import { mirrored, oneSided, PRESETS, placed, round, toggleLine } from "./skeletons";

const NEAR = 0.045; // this close, a dropped point joins another

export function Joints({ item, at }: { item: ObjectClass; at: string }) {
  const draft = useDraft();
  const problem = useProblem(`${at}.skeleton`, true);
  const skeleton: Skeleton = item.skeleton ?? { points: [], edges: [] };
  const points = placed(skeleton.points);
  const edges = skeleton.edges ?? [];
  const [chosen, setChosen] = useState<string | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const list = useRef<HTMLOListElement>(null);
  const box = useRef<SVGSVGElement>(null);
  const drag = useRef<{ id: string; from: { x: number; y: number }; moved: boolean } | null>(null);
  const pressed = useRef(false); // the click that ends a drag must not add a point
  const [target, setTarget] = useState<string | null>(null);
  const [live, setLive] = useState<{ id: string; x: number; y: number } | null>(null);
  useEffect(() => {
    if (!focus) return;
    list.current?.querySelector<HTMLInputElement>(`[data-point="${CSS.escape(focus)}"]`)?.select();
    setFocus(null);
  }, [focus]);

  const put = (next: Skeleton, key?: string) =>
    draft.update(
      "classes",
      item.id,
      (c) => ({ ...(c as ObjectClass), skeleton: next.points.length ? next : null }),
      key,
    );
  const add = (names: string[], place?: { x: number; y: number }) => {
    const taken = new Set(points.map((p) => p.id));
    const made = names.map((name) => {
      const id = idFor(name.toLowerCase(), taken);
      taken.add(id);
      return { id, name, ...place };
    });
    const last = points.length;
    // Without a place of their own they stand in rows that leave the others where they are.
    const spread = made.map((p, i) => ({
      ...p,
      x: place?.x ?? round(0.1 + (((last + i) % 7) * 0.8) / 6),
      y: place?.y ?? round(0.12 + ((Math.floor((last + i) / 7) % 6) * 0.76) / 5),
    }));
    put({ points: [...points, ...spread], edges });
    setChosen(made.at(-1)!.id);
    return made.at(-1)!.id;
  };
  const spotOf = (e: { clientX: number; clientY: number }) => {
    const rect = box.current!.getBoundingClientRect();
    return {
      x: round((e.clientX - rect.left) / rect.width),
      y: round((e.clientY - rect.top) / rect.height),
    };
  };
  const nearest = (spot: { x: number; y: number }, but: string) =>
    points.find((p) => p.id !== but && Math.hypot(p.x - spot.x, p.y - spot.y) < NEAR)?.id ?? null;

  const onMove = (e: ReactPointerEvent) => {
    const now = drag.current;
    if (!now) return;
    const spot = spotOf(e);
    if (!now.moved && Math.hypot(spot.x - now.from.x, spot.y - now.from.y) < 0.012) return;
    now.moved = true;
    setLive({ id: now.id, ...spot });
    setTarget(nearest(spot, now.id));
  };
  const onUp = () => {
    const now = drag.current;
    drag.current = null;
    if (now?.moved && live) {
      if (target) put(toggleLine({ points, edges }, now.id, target));
      else {
        const { x, y } = live;
        put({ points: points.map((p) => (p.id === now.id ? { ...p, x, y } : p)), edges });
      }
    }
    setLive(null);
    setTarget(null);
  };
  const settle = (id: string) => {
    const point = points.find((p) => p.id === id);
    if (!point?.name.trim() || publishedBelow(draft.published, item.id).has(id)) return;
    const next = idFor(
      point.name.toLowerCase(),
      new Set(points.filter((p) => p.id !== id).map((p) => p.id)),
    );
    if (next === id) return;
    const to = (a: string) => (a === id ? next : a);
    put(
      {
        points: points.map((p) => (p.id === id ? { ...p, id: next } : p)),
        edges: edges.map(([a, b]) => [to(a), to(b)]),
      },
      `point:${item.id}:${id}`,
    );
    if (chosen === id) setChosen(next);
  };
  const remove = (id: string) => {
    put({
      points: points.filter((p) => p.id !== id),
      edges: edges.filter(([a, b]) => a !== id && b !== id),
    });
    setChosen(null);
  };
  const spots = new Map(
    points.map((p) => [p.id, live?.id === p.id && !target ? { ...p, ...live } : p]),
  );
  const linked = (id: string) => edges.flatMap(([a, b]) => (a === id ? [b] : b === id ? [a] : []));

  return (
    <FormPart
      title="Points"
      note={points.length > 0 && <span className="num">{points.length}</span>}
      actions={
        <>
          {points.length > 0 && oneSided({ points, edges }) && (
            <Button
              size="xs"
              icon={FlipHorizontal2}
              onClick={() => put(mirrored({ points, edges }).skeleton)}
            >
              Add the other side
            </Button>
          )}
          <Menu
            trigger={
              <Button size="xs" className="in-[fieldset:disabled]:hidden">
                Start from…
              </Button>
            }
            items={PRESETS.map((p) => ({
              label: p.name,
              note: p.note,
              onSelect: () => put(p.make()),
            }))}
          />
        </>
      }
    >
      <div className="@container">
        <div className="grid gap-3 @md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <div>
            {/* biome-ignore lint/a11y/useKeyWithClickEvents: the list next to it adds points with the keyboard */}
            <svg
              ref={box}
              viewBox="0 0 100 100"
              role="application"
              aria-label="Drawing of the points. The list next to it does the same with the keyboard."
              onPointerMove={onMove}
              onPointerUp={onUp}
              onPointerCancel={() => {
                drag.current = null;
                setLive(null);
                setTarget(null);
              }}
              onClick={(e) => {
                if (pressed.current) pressed.current = false;
                else if (e.target === e.currentTarget) {
                  setFocus(add([`Point ${points.length + 1}`], spotOf(e)));
                }
              }}
              className="aspect-square w-full cursor-crosshair touch-none select-none rounded-md border bg-stage"
            >
              {edges.map(([a, b]) => {
                const [p, q] = [spots.get(a), spots.get(b)];
                return (
                  p &&
                  q && (
                    <line
                      key={`${a} ${b}`}
                      x1={p.x * 100}
                      y1={p.y * 100}
                      x2={q.x * 100}
                      y2={q.y * 100}
                      stroke={item.color ?? "var(--ink-3)"}
                      strokeWidth={0.9}
                      className="pointer-events-none"
                    />
                  )
                );
              })}
              {live && target && spots.get(live.id) && (
                <line
                  x1={spots.get(live.id)!.x * 100}
                  y1={spots.get(live.id)!.y * 100}
                  x2={spots.get(target)!.x * 100}
                  y2={spots.get(target)!.y * 100}
                  stroke="var(--accent)"
                  strokeWidth={0.9}
                  strokeDasharray="2 1.5"
                  className="pointer-events-none"
                />
              )}
              {points.map((p) => {
                const spot = spots.get(p.id)!;
                return (
                  <g
                    key={p.id}
                    data-joint={p.id}
                    className="cursor-grab active:cursor-grabbing"
                    onPointerDown={(e) => {
                      if (e.button !== 0) return;
                      box.current!.setPointerCapture(e.pointerId);
                      pressed.current = true;
                      drag.current = { id: p.id, from: spotOf(e), moved: false };
                      setChosen(p.id);
                    }}
                  >
                    <circle cx={spot.x * 100} cy={spot.y * 100} r={3.4} fill="transparent" />
                    <circle
                      cx={spot.x * 100}
                      cy={spot.y * 100}
                      r={p.id === chosen || p.id === target ? 2.2 : 1.5}
                      fill={p.color ?? item.color ?? "var(--ink-3)"}
                      stroke={
                        p.id === chosen || p.id === target ? "var(--accent)" : "var(--surface)"
                      }
                      strokeWidth={p.id === chosen || p.id === target ? 0.9 : 0.5}
                    />
                    <title>{p.name}</title>
                  </g>
                );
              })}
              {points.length === 0 && (
                <text
                  x={50}
                  y={51}
                  textAnchor="middle"
                  className="pointer-events-none fill-ink-3 text-[4.2px]"
                >
                  Click to add a point
                </text>
              )}
            </svg>
            <p className="mt-1.5 text-caption text-ink-3">
              Drop a point on another to connect them{" "}
              <Info>The same again takes their line away.</Info>
            </p>
          </div>
          <div className="min-w-0">
            <ol ref={list} className="max-h-72 space-y-0.5 overflow-y-auto pr-1" data-rows>
              {points.map((p, i) => (
                <li key={i} className="group/row flex items-center gap-1.5">
                  <span className="num w-5 shrink-0 text-right text-caption text-ink-3">
                    {i + 1}
                  </span>
                  <Input
                    size="xs"
                    data-point={p.id}
                    aria-label={`Name of point ${i + 1}`}
                    value={p.name}
                    onFocus={() => setChosen(p.id)}
                    onBlur={() => settle(p.id)}
                    onChange={(e) =>
                      put(
                        {
                          points: points.map((q) =>
                            q.id === p.id ? { ...q, name: e.target.value } : q,
                          ),
                          edges,
                        },
                        `point:${item.id}:${p.id}`,
                      )
                    }
                    onKeyDown={(e) => {
                      const step = { ArrowDown: 1, ArrowUp: -1, Enter: 1 }[e.key];
                      if (!step) return;
                      e.preventDefault();
                      const rows = list.current!.querySelectorAll<HTMLInputElement>("[data-point]");
                      if (rows[i + step]) rows[i + step]!.select();
                      else if (e.key === "Enter") {
                        list
                          .current!.parentElement!.querySelector<HTMLElement>("[data-add]")
                          ?.focus();
                      }
                    }}
                    className={cn(p.id === chosen && "border-accent")}
                  />
                  <IconButton
                    icon={X}
                    size="xs"
                    label={`Remove ${p.name}`}
                    onClick={() => remove(p.id)}
                    className="in-[fieldset:disabled]:hidden opacity-0 focus-visible:opacity-100 group-hover/row:opacity-100 pointer-coarse:opacity-100"
                  />
                </li>
              ))}
            </ol>
            <AddLine
              data-add-point
              size="xs"
              aria-label="Add a point"
              placeholder="Add a point, or paste names"
              className="mt-1.5"
              onAdd={(name) => add([name])}
              onLines={(text) =>
                add(
                  text
                    .split(/\r?\n/)
                    .map((l) => l.trim())
                    .filter(Boolean),
                )
              }
            />
            {chosen && points.length > 1 && points.some((p) => p.id === chosen) && (
              <div className="mt-2 flex items-center gap-2 text-small">
                <span className="shrink-0 text-ink-3">Connected to</span>
                <MultiCombobox
                  aria-label="Connected to"
                  className="h-7 min-w-0 flex-1 text-small"
                  placeholder="Nothing"
                  value={linked(chosen)}
                  onChange={(ids) => {
                    const before = new Set(linked(chosen));
                    const after = new Set(ids);
                    let next: Skeleton = { points, edges };
                    for (const id of [...before, ...after]) {
                      if (before.has(id) !== after.has(id)) next = toggleLine(next, chosen, id);
                    }
                    put(next);
                  }}
                  options={points
                    .filter((p) => p.id !== chosen)
                    .map((p) => ({ value: p.id, text: p.name }))}
                />
              </div>
            )}
            {edges.length > 0 && (
              <TextButton className="mt-2 text-small" onClick={() => put({ points, edges: [] })}>
                Take all lines away
              </TextButton>
            )}
          </div>
        </div>
      </div>
      {problem && (
        <p role="alert" className="mt-2 text-bad text-small">
          {problem}
        </p>
      )}
    </FormPart>
  );
}
