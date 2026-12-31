/**
 * The map with nothing around it that needs the API: real places from 2,100 aerial photos, and as
 * many made-up points as you like, to feel how fast it is. Only in development.
 */
import { Hand, Lasso, Maximize, Minus, Play, Plus, Shuffle, Sun } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { count, plural } from "@/lib/format";
import { useTheme } from "@/lib/theme";
import { and, andNot, type Bits, bitsOf, countBits, fromBase64, has, or } from "@/map/bits";
import type { Rect } from "@/map/camera";
import type { MapPoints } from "@/map/find";
import type { How, Tool } from "@/map/gestures";
import { MapCanvas, type MapHandle } from "@/map/MapCanvas";
import type { MapMark, MapName } from "@/map/stage";
import { Button, IconButton, Segmented } from "@/ui";
import fixture from "./map.fixture.json";

interface Sample {
  points: MapPoints;
  answers: Uint8Array<ArrayBuffer>;
  /** Where people gave different answers. */
  differ: Bits;
  names: MapName[];
}

const PHOTOS: Sample = (() => {
  const answers = fromBase64(fixture.answers);
  const differ = fromBase64(fixture.differ);
  const places = new Uint16Array(fromBase64(fixture.places).buffer);
  return {
    points: { count: answers.length, places, aspect: fixture.aspect },
    answers,
    differ: bitsOf(
      answers.length,
      [...answers.keys()].filter((n) => differ[n]),
    ),
    names: fixture.names,
  };
})();

/** Always the same numbers from 0 to 1. */
function numbers(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Groups of different sizes and shapes, with some points in between. */
function madeUp(total: number): Sample {
  const random = numbers(7);
  const bell = () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
  const aspect = 1.6;
  const groups = Array.from({ length: 48 }, (_, i) => ({
    x: 0.08 + ((i % 8) + 0.2 + 0.6 * random()) * 0.105,
    y: 0.08 + (Math.floor(i / 8) + 0.2 + 0.6 * random()) * 0.14,
    long: 0.008 + 0.022 * random(),
    thin: 0.004 + 0.012 * random(),
    turn: Math.PI * random(),
    share: 0.15 + random() ** 2,
  }));
  const sum = groups.reduce((all, g) => all + g.share, 0);
  const places = new Uint16Array(2 * total);
  const answers = new Uint8Array(total);
  const differ = bitsOf(total);
  const sizes = groups.map(() => 0);
  const step = (share: number) => Math.round((1 - Math.abs(1 - Math.abs(share))) * 65535);
  for (let n = 0; n < total; n++) {
    let pick = random() * sum;
    const g = groups.findIndex(({ share }) => {
      pick -= share;
      return pick < 0;
    });
    const { x, y, long, thin, turn } = groups[g]!;
    const wide = random() < 0.04 ? 4 : 1;
    const [a, b] = [bell() * long * wide, bell() * thin * wide];
    places[2 * n] = step(x + a * Math.cos(turn) - b * Math.sin(turn));
    places[2 * n + 1] = step(y + (a * Math.sin(turn) + b * Math.cos(turn)) * aspect);
    answers[n] = g % 21;
    sizes[g]! += 1;
    if (random() < (g % 5 ? 0.02 : 0.25)) differ[n >> 3]! |= 1 << (n & 7);
  }
  const names = groups.map(({ x, y }, i) => ({ x, y, text: `Group ${i + 1}`, size: sizes[i]! }));
  return { points: { count: total, places, aspect }, answers, differ, names };
}

/** The same points in columns by their answer, to see them move there. */
function inColumns({ points, answers }: Sample): MapPoints {
  const places = new Uint16Array(2 * points.count);
  const random = numbers(3);
  for (let n = 0; n < points.count; n++) {
    places[2 * n] = Math.round(((answers[n]! + 0.2 + 0.6 * random()) / 21) * 65535);
    places[2 * n + 1] = Math.round(random() * 65535);
  }
  return { ...points, places };
}

const hue = (i: number) => (i * 137.5) % 300;
const COLORS = {
  light: Array.from({ length: 21 }, (_, i) => `oklch(${0.55 + (i % 3) * 0.05} .15 ${hue(i)})`),
  dark: Array.from({ length: 21 }, (_, i) => `oklch(${0.67 + (i % 3) * 0.07} .13 ${hue(i)})`),
};
const BY_AGREEMENT = ["var(--map-point)", "var(--need)"];

/** A square in the color of the answer, in place of a photo. */
const pictureOf = (answer: number, n: number) =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" data-n="${n}"><rect width="96" height="96" fill="hsl(${hue(answer)} 35% 45%)"/><path d="M0 96L${20 + ((n * 7) % 50)} 30L96 96" fill="hsl(${hue(answer)} 40% 62%)"/></svg>`,
  )}`;

const SAMPLES = [
  { value: "2100", label: "2,100" },
  { value: "100000", label: "100,000" },
  { value: "1000000", label: "1,000,000" },
];

export default function MapKit() {
  const { theme, setTheme } = useTheme();
  const map = useRef<MapHandle>(null);
  const page = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState("2100");
  const [by, setBy] = useState<"agreement" | "answer">("agreement");
  const [tool, setTool] = useState<Tool>("move");
  const [columns, setColumns] = useState(false);
  const [selected, setSelected] = useState<Bits | null>(null);
  const [current, setCurrent] = useState(1);
  const [message, setMessage] = useState("");
  const [avoid, setAvoid] = useState<Rect[]>([]);

  const sample = useMemo(() => (size === "2100" ? PHOTOS : madeUp(Number(size))), [size]);
  const { answers, differ } = sample;
  const points = useMemo(() => (columns ? inColumns(sample) : sample.points), [sample, columns]);
  const agreement = useMemo(
    () => Uint8Array.from(answers, (_, n) => (has(differ, n) ? 1 : 0)),
    [answers, differ],
  );
  const looks = useCallback((n: number) => pictureOf(answers[n]!, n), [answers]);
  const marks = useMemo(
    () =>
      size !== "2100" || columns
        ? []
        : fixture.groups.map(
            ({ label, x, y }, i): MapMark => ({
              id: String(i),
              number: i + 1,
              label,
              x,
              y,
              state: i < 1 ? "done" : i === current ? "current" : "open",
            }),
          ),
    [size, columns, current],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: the panels change with what they show
  useLayoutEffect(() => {
    const measure = () =>
      setAvoid(
        [...page.current!.querySelectorAll("[data-panel]")].map((panel) => {
          const { x, y, width, height } = panel.getBoundingClientRect();
          return { x, y, width, height };
        }),
      );
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [size, columns]);

  const draw = (bits: Bits, how: How) => {
    const next =
      how === "new" || !selected
        ? bits
        : how === "add"
          ? or(selected, bits)
          : andNot(selected, bits);
    setSelected(how === "remove" && !selected ? null : next);
  };
  const isDark = document.documentElement.dataset.theme === "dark";

  return (
    <div ref={page} className="fixed inset-0">
      <MapCanvas
        ref={map}
        points={points}
        codes={by === "agreement" ? agreement : answers}
        palette={by === "agreement" ? BY_AGREEMENT : COLORS[isDark ? "dark" : "light"]}
        marked={by === "agreement" ? differ : null}
        selected={selected}
        names={columns ? undefined : sample.names}
        marks={marks}
        onMark={(id) => {
          setCurrent(Number(id));
          map.current?.flyTo(fixture.groups[Number(id)]!.points);
        }}
        avoid={avoid}
        looks={looks}
        tool={tool}
        onHover={(n) => setMessage(n === null ? "" : `Item ${count(n)}`)}
        onPick={(n) => setMessage(n === null ? "Nothing there" : `Picked item ${count(n)}`)}
        onDraw={draw}
      />
      <div
        data-panel
        className="absolute top-3 left-3 w-64 space-y-3 rounded-lg bg-raised p-3 text-small shadow-pop max-sm:right-3 max-sm:w-auto"
      >
        <Segmented aria-label="Points" value={size} options={SAMPLES} onChange={setSize} />
        <Segmented
          aria-label="Color by"
          value={by}
          onChange={setBy}
          options={[
            { value: "agreement", label: "Agreement" },
            { value: "answer", label: "Answer" },
          ]}
        />
        <Speed onMove={() => tour(map.current!)} />
        <p className="num text-ink-2">
          {selected
            ? `${plural(countBits(selected), "item")} chosen, ${count(countBits(and(selected, differ)))} disputed`
            : message || "Draw around some points"}
        </p>
      </div>
      <div
        data-panel
        className="-translate-x-1/2 absolute bottom-4 left-1/2 flex gap-1 rounded-lg bg-raised p-1.5 shadow-pop"
      >
        <IconButton
          icon={Hand}
          label="Move"
          pressed={tool === "move"}
          onClick={() => setTool("move")}
        />
        <IconButton
          icon={Lasso}
          label="Draw around items"
          pressed={tool === "draw"}
          onClick={() => setTool("draw")}
        />
        <IconButton icon={Minus} label="Zoom out" keys="-" onClick={() => map.current?.zoom(0.5)} />
        <IconButton icon={Plus} label="Zoom in" keys="+" onClick={() => map.current?.zoom(2)} />
        <IconButton icon={Maximize} label="Whole map" keys="0" onClick={() => map.current?.fit()} />
        <IconButton
          icon={Shuffle}
          label="Arrange by answer"
          pressed={columns}
          onClick={() => setColumns(!columns)}
        />
        <IconButton
          icon={Sun}
          label="Other theme"
          onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
        />
      </div>
    </div>
  );
}

/** Flies through the map, in and out, for five seconds. */
async function tour(map: MapHandle): Promise<void> {
  const random = numbers(1);
  for (let i = 0; i < 5; i++) {
    const [x, y, side] = [0.15 + random() * 0.6, 0.15 + random() * 0.6, i % 2 ? 0.05 : 0.4];
    map.flyTo({ x0: x, y0: y, x1: x + side, y1: y + side });
    await new Promise((done) => setTimeout(done, 1000));
  }
  map.fit();
}

/** The time from one frame to the next, as the last hundred of them came. */
function Speed({ onMove }: { onMove: () => void }) {
  const [ms, setMs] = useState(0);
  useEffect(() => {
    const times: number[] = [];
    let frame = requestAnimationFrame(function next(now) {
      times.push(now);
      if (times.length > 100) {
        setMs((times.at(-1)! - times[0]!) / (times.length - 1));
        times.length = 0;
      }
      frame = requestAnimationFrame(next);
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  return (
    <div className="flex items-center justify-between">
      <Button size="xs" icon={Play} onClick={onMove}>
        Fly around
      </Button>
      <span className="num text-ink-2">{ms.toFixed(1)} ms per frame</span>
    </div>
  );
}
