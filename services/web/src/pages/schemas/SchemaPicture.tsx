/**
 * A still picture of a label schema at work: something real, marked in the colors of its classes,
 * and its first question with the answers. All sizes in it follow its width.
 */
import { Check, FileText, Wrench, X } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";
import type { Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { markable } from "@/lib/labels";
import type { Modality } from "@/ui";
import {
  BOATS,
  COW,
  CROSSING,
  INVOICE,
  MOTORWAY,
  NEWS,
  ORGANS,
  type Place,
  REVIEW,
  SCAN,
  type Scene,
  STREET,
  TALKS,
  type Words,
  XRAY,
} from "./scenes";
import { PRESETS, placed } from "./skeletons";

type Schema = Schemas["LabelSchema"];
type ObjectClass = Schemas["ObjectClass"];
type Question = Schemas["Question"];
type Kind = Schemas["Kind"];

/** The kind of data a schema is most likely for. Schemas do not say, and some fit several kinds. */
export function modalityOf(schema: Schema): Modality {
  const classes = schema.classes ?? [];
  const questions = schema.questions ?? [];
  const marks = (kind: Kind) => classes.some((c) => c.kinds?.includes(kind));
  const chat = questions.some(
    (q) => (q.scope ?? "item") !== "item" || ["ranking", "preference", "rubric"].includes(q.type),
  );
  if (chat) return "chat";
  if (marks("cuboid")) return "pointcloud";
  if (classes.some((c) => c.within)) return "audio"; // words in sentences
  if (classes.some((c) => c.moments)) return "series";
  if (marks("table")) return "document";
  if (marks("segment")) return "audio";
  if (marks("span")) return "text";
  return classes.some((c) => c.attributes?.some((a) => a.per_frame)) ? "video" : "image";
}

export function SchemaPicture({
  schema,
  modality = modalityOf(schema),
  photo,
  className,
}: {
  schema: Schema;
  /** Where it is known, such as for templates and projects. */
  modality?: Modality;
  /** A picture of their own data, for when ours show nothing that the schema is about. */
  photo?: string | null;
  className?: string;
}) {
  const classes = markable(schema).filter((c) => c.color);
  const questions = schema.questions ?? [];
  const work =
    modality === "chat" ? (
      <Chat classes={classes} questions={questions} />
    ) : modality === "text" ? (
      <Text classes={classes} questions={questions} />
    ) : modality === "audio" ? (
      <Sound classes={classes} />
    ) : modality === "series" ? (
      <Measured classes={classes} />
    ) : (
      <Photo modality={modality} classes={classes} photo={photo} />
    );
  const asks = modality !== "chat" && !classes.length && questions[0];
  return (
    <div
      aria-hidden="true"
      className={cn(
        "@container relative aspect-16/10 w-full select-none overflow-hidden rounded-sm bg-surface",
        "after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:inset-ring after:inset-ring-line",
        className,
      )}
    >
      {work}
      {asks && (
        <div className="absolute inset-x-[4cqw] bottom-[4cqw] rounded-[3cqw] bg-raised p-[3.5cqw]">
          <Asked question={asks} />
        </div>
      )}
    </div>
  );
}

// --- Finding what a class stands for ----------------------------------------------------------

const plain = (text: string) =>
  ` ${text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()} `;

/** Whether one of these names is that of the class, or a part of it. */
const means = (c: ObjectClass, names: string[]) => {
  const own = plain(c.name);
  const id = plain(c.id);
  return names.some((n) => own.includes(` ${n} `) || id === ` ${n} `);
};

/** Which class goes where: the one that is called like the thing there, or else after it. */
function marksOn(classes: ObjectClass[], places: Place[]): { place: Place; of: ObjectClass }[] {
  return places.flatMap((place) => {
    const able = classes.filter((c) => !place.kind || !c.kinds || c.kinds.includes(place.kind));
    const of =
      able.find((c) => place.is.includes(plain(c.name).trim())) ??
      able.find((c) => means(c, place.is));
    return of ? [{ place, of }] : [];
  });
}

const SCENES: Partial<Record<Modality, Scene[]>> = {
  image: [STREET, BOATS, COW, MOTORWAY, INVOICE],
  video: [CROSSING],
  document: [INVOICE],
  pointcloud: [SCAN],
  volume: [ORGANS, XRAY],
};

function sceneFor(modality: Modality, classes: ObjectClass[]): Scene {
  const scenes = SCENES[modality] ?? [STREET];
  if (!classes.length && modality === "image") return COW;
  if (modality === "image" && classes.some((c) => c.kinds?.includes("polyline"))) return MOTORWAY;
  const fits = ({ places }: Scene) =>
    classes.filter((c) => places.some((p) => means(c, p.is))).length;
  return scenes.reduce((best, scene) => (fits(scene) > fits(best) ? scene : best));
}

// --- Pictures ---------------------------------------------------------------------------------

/** Black or white, whichever is easier to read on a color. */
function inkOn(color: string): string {
  const [r = 0, g = 0, b = 0] = [1, 3, 5].map((i) => Number.parseInt(color.slice(i, i + 2), 16));
  return r * 0.299 + g * 0.587 + b * 0.114 > 150 ? "#10181d" : "#fff";
}

function Photo({
  modality,
  classes,
  photo,
}: {
  modality: Modality;
  classes: ObjectClass[];
  photo?: string | null;
}) {
  const posed = modality === "image" && classes.find((c) => c.kinds?.includes("keypoints"));
  if (posed) return <Figure of={posed} />;
  // A stretch of time is nothing that could be marked in the picture.
  const things = classes.filter((c) => !c.kinds || c.kinds.some((k) => k !== "segment"));
  const scene = sceneFor(modality, things);
  const marks = marksOn(things, scene.places);
  const named = readable(marks, scene);
  return (
    <>
      <img
        src={(!marks.length && photo) || scene.image}
        alt=""
        loading="lazy"
        className="absolute inset-0 size-full object-cover"
      />
      <svg
        aria-hidden="true"
        viewBox="0 0 320 200"
        preserveAspectRatio="xMidYMid slice"
        className="absolute inset-0 size-full"
      >
        {marks.map((mark, i) => (
          <Mark key={i} {...mark} />
        ))}
        {marks.map((mark, i) => named.has(i) && <Name key={i} {...mark} />)}
        {modality === "video" && classes.length > 0 && (
          <Timeline classes={marks.length ? marks.map((m) => m.of) : classes} />
        )}
      </svg>
      {!marks.length && <Names classes={classes} raised={modality === "video"} />}
    </>
  );
}

/** Classes that are not on the picture, as many as fit into one line. */
function Names({ classes, raised }: { classes: ObjectClass[]; raised: boolean }) {
  return (
    <p
      className={cn(
        "absolute inset-x-[4cqw] flex h-[7.6cqw] flex-wrap gap-[1.6cqw] overflow-hidden text-[4.3cqw]",
        raised ? "bottom-[17cqw]" : "bottom-[4cqw]",
      )}
    >
      {classes.slice(0, 8).map((c) => (
        <span
          key={c.id}
          className="max-w-[60cqw] truncate rounded-[2cqw] px-[2.6cqw] font-[620] leading-[7.6cqw]"
          style={{ background: c.color, color: inkOn(c.color) }}
        >
          {c.name}
        </span>
      ))}
    </p>
  );
}

type Marked = ReturnType<typeof marksOn>[number];

const tagOf = (name: string, most = 18) =>
  name.length > most ? `${name.slice(0, most - 1).trimEnd()}…` : name;

/** Where the name of a class stands next to what is marked. */
function tagAt({ place, of }: Marked): [x: number, y: number, width: number] {
  const [x, y] = place.box;
  const width = tagOf(of.name).length * 4.7 + 9;
  if (place.kind === "polyline") return [92, (place.path?.[1]?.[1] ?? y) - 16, width];
  return [Math.min(Math.max(x - 1, 4), 316 - width), y - 14 < 3 ? y + 2 : y - 14, width];
}

/** The marks that say their name: each class once, and none on top of another. */
function readable(marks: Marked[], scene: Scene): Set<number> {
  const taken: ReturnType<typeof tagAt>[] = [];
  const said = new Set<ObjectClass>();
  const found = new Set<number>();
  if (scene === INVOICE) return found; // there the names would cover what is written
  marks.forEach((mark, i) => {
    const [x, y, width] = tagAt(mark);
    if (said.has(mark.of) || taken.length === 4) return;
    if (taken.some(([a, b, w]) => x < a + w + 3 && a < x + width + 3 && Math.abs(y - b) < 15)) {
      return;
    }
    said.add(mark.of);
    taken.push([x, y, width]);
    found.add(i);
  });
  return found;
}

function Mark({ place, of }: Marked) {
  const { box, path } = place;
  const [x, y, w, h] = box;
  const { color } = of;
  const kind = place.kind ?? of.kinds?.[0] ?? "bbox";
  const look = { stroke: color, strokeWidth: 2, strokeLinejoin: "round" } as const;
  const points = path?.map((p) => p.join(",")).join(" ");
  return kind === "cuboid" && path ? (
    <path d={edgesOf(path)} fill={color} fillOpacity="0.08" {...look} strokeWidth="1.5" />
  ) : kind === "polyline" && path ? (
    <polyline points={points} fill="none" {...look} strokeWidth="3" />
  ) : (kind === "mask" || kind === "polygon") && path ? (
    <polygon
      points={points}
      fill={color}
      fillOpacity={kind === "mask" ? 0.5 : 0.24}
      {...look}
      strokeWidth={kind === "mask" ? 1 : 2}
    />
  ) : (
    <rect
      x={x}
      y={y}
      width={w}
      height={h}
      rx="2"
      fill={color}
      fillOpacity={kind === "mask" ? 0.45 : 0.14}
      {...look}
    />
  );
}

function Name(mark: Marked) {
  const { color, name } = mark.of;
  const [left, top, width] = tagAt(mark);
  return (
    <>
      <rect x={left} y={top} width={width} height="13" rx="3.5" fill={color} />
      <text x={left + 4.5} y={top + 9.6} fill={inkOn(color)} className="font-[620] text-[9px]">
        {tagOf(name)}
      </text>
    </>
  );
}

/** Lines of a box in space, from its eight corners: the four below, then the four above. */
function edgesOf(corners: [number, number][]): string {
  const at = (i: number) => corners[i]!.join(" ");
  const ring = (from: number) => `M${at(from)}L${at(from + 1)}L${at(from + 2)}L${at(from + 3)}Z`;
  return `${ring(0)}${ring(4)}${[0, 1, 2, 3].map((i) => `M${at(i)}L${at(i + 4)}`).join("")}`;
}

function Timeline({ classes }: { classes: ObjectClass[] }) {
  return (
    <>
      <rect x="10" y="156" width="300" height="34" rx="8" className="fill-raised" />
      {classes.slice(0, 3).map((c, i) => (
        <rect
          key={i}
          x={22 + i * 38}
          y={163 + i * 8}
          width={210 - i * 58}
          height="4.5"
          rx="2.25"
          fill={c.color}
        />
      ))}
      <path d="M150 158v30" className="stroke-ink" strokeWidth="1.5" strokeLinecap="round" />
    </>
  );
}

/** Somebody who stands there as the points of a skeleton. */
function Figure({ of }: { of: ObjectClass }) {
  const { points, edges = [] } = of.skeleton?.points.length ? of.skeleton : PRESETS[0]!.make();
  const spots = new Map(
    placed(points).map((p) => [p.id, [160 + (p.x - 0.5) * 190, 6 + p.y * 188] as const]),
  );
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 320 200"
      className="absolute inset-0 size-full bg-[#17212a]"
    >
      <g stroke={of.color} strokeWidth="3" strokeLinecap="round">
        {edges.map(([a, b]) => {
          const [from, to] = [spots.get(a), spots.get(b)];
          return (
            from && to && <line key={`${a} ${b}`} x1={from[0]} y1={from[1]} x2={to[0]} y2={to[1]} />
          );
        })}
      </g>
      {[...spots].map(([id, [x, y]]) => (
        <circle
          key={id}
          cx={x}
          cy={y}
          r={points.length > 40 ? 2 : 4}
          fill={of.color}
          strokeWidth="2"
          stroke="#17212a"
        />
      ))}
    </svg>
  );
}

/** A curve through 320 points of a height that a function gives, from -1 to 1. */
const curve = (at: number, high: number, height: (x: number) => number) =>
  Array.from({ length: 160 }, (_, n) => `${n ? "L" : "M"}${n * 2} ${at - high * height(n * 2)}`)
    .join("")
    .replace(/(\.\d)\d+/g, "$1");

const BEATS = [34, 98, 158, 196, 286];
const beat = (x: number) =>
  BEATS.reduce((sum, at, i) => {
    const near = (from: number, wide: number) => Math.exp(-(((x - at - from) / wide) ** 2));
    // The fourth one comes too early and is wider, as a beat from the lower chambers is.
    if (i === 3) return sum + near(0, 6) - 0.7 * near(14, 9);
    return sum + near(0, 1.8) - 0.2 * near(4, 2) + 0.16 * near(-13, 4) + 0.26 * near(20, 6);
  }, 0);
const STRETCHES = [
  { x: 14, w: 96, quick: 0.16, high: 0.25 },
  { x: 118, w: 104, quick: 0.42, high: 0.95 },
  { x: 230, w: 78, quick: 0.09, high: 0.4 },
];
const move = (turn: number) => (x: number) => {
  const { quick, high } = STRETCHES.findLast((s) => x >= s.x - 4) ?? STRETCHES[0]!;
  return high * (Math.sin(x * quick + turn) * 0.7 + Math.sin(x * quick * 2.3 + turn * 2) * 0.3);
};
/** Curves one below the other, with moments or stretches of them marked. */
function Measured({ classes }: { classes: ObjectClass[] }) {
  const moments = classes.length > 0 && classes.every((c) => c.moments);
  const places = moments
    ? BEATS.map((at) => ({ x: at - 1, w: 2 }))
    : STRETCHES.slice(0, Math.max(1, classes.length));
  const of = (i: number) =>
    moments ? classes[i === 3 ? 1 % classes.length : 0]! : classes[i % classes.length];
  const lines = moments
    ? [curve(96, 62, beat), curve(158, -30, beat)]
    : [0, 1.9, 4.1].map((turn, i) => curve(62 + i * 46, 21, move(turn)));
  return (
    <svg aria-hidden="true" viewBox="0 0 320 200" className="absolute inset-0 size-full">
      {places.map(({ x, w }, i) => {
        const c = of(i);
        const next = places[i + 1];
        return (
          c && (
            <g key={x}>
              <rect
                x={x}
                y="34"
                width={w}
                height="150"
                rx={moments ? 1 : 6}
                fill={c.color}
                fillOpacity={moments ? 0.8 : 0.16}
              />
              <circle cx={x + 5} cy="20" r="3.5" fill={c.color} />
              <text x={x + 12} y="23.5" className="fill-ink font-[600] text-[10px]">
                {tagOf(c.name, Math.floor(((next?.x ?? 316) - x - 16) / 5.4))}
              </text>
            </g>
          )
        );
      })}
      {lines.map((d) => (
        <path key={d} d={d} className="fill-none stroke-ink-2" strokeWidth="1.4" />
      ))}
    </svg>
  );
}

function Sound({ classes }: { classes: ObjectClass[] }) {
  if (classes.some((c) => c.within)) return <Tiers classes={classes} />;
  const parts = [
    { x: 14, w: 104, said: [84, 62] },
    { x: 124, w: 62, said: [48, 30] },
    { x: 192, w: 114, said: [96, 78] },
  ];
  return (
    <svg aria-hidden="true" viewBox="0 0 320 200" className="absolute inset-0 size-full">
      {parts.map(({ x, w, said }, i) => {
        const of = classes.length ? classes[i % Math.min(classes.length, 3)] : undefined;
        return (
          <g key={x}>
            {of && (
              <>
                <rect
                  x={x}
                  y="22"
                  width={w}
                  height="106"
                  rx="7"
                  fill={of.color}
                  fillOpacity="0.16"
                />
                <circle cx={x + 5} cy="147" r="3.5" fill={of.color} />
                <text x={x + 12} y="150.5" className="fill-ink font-[600] text-[10px]">
                  {tagOf(of.name, Math.floor((w - 12) / 5.4))}
                </text>
              </>
            )}
            {said.map((width, line) => (
              <rect
                key={line}
                x={x + 1}
                y={160 + line * 11}
                width={width}
                height="5"
                rx="2.5"
                className="fill-line-2"
              />
            ))}
            {Array.from({ length: Math.floor(w / 4) - 1 }, (_, n) => {
              const place = x + 4 + n * 4;
              const loud = Math.abs(Math.sin(place * 0.31) * Math.cos(place * 0.083)) * 68 + 7;
              return (
                <rect
                  key={place}
                  x={place}
                  y={75 - loud / 2}
                  width="2.4"
                  height={loud}
                  rx="1.2"
                  fill={of?.color ?? "var(--ink-4)"}
                />
              );
            })}
          </g>
        );
      })}
    </svg>
  );
}

/** A sentence, its words and their sounds, one below the other. */
function Tiers({ classes }: { classes: ObjectClass[] }) {
  const upper = classes.find((c) => !c.within && classes.some((o) => o.within === c.id));
  const chain: ObjectClass[] = upper ? [upper] : [];
  for (let next = upper; next && chain.length < 3; ) {
    next = classes.find((c) => c.within === next!.id && !c.moments);
    if (next) chain.push(next);
  }
  const cuts = [
    [14, 306],
    [14, 88, 196, 306],
    [14, 50, 88, 122, 160, 196, 232, 270, 306],
  ];
  return (
    <svg aria-hidden="true" viewBox="0 0 320 200" className="absolute inset-0 size-full">
      {Array.from({ length: 73 }, (_, n) => {
        const loud = Math.abs(Math.sin(n * 0.52) * Math.cos(n * 0.13)) * 62 + 6;
        return (
          <rect key={n} x={14 + n * 4} y={54 - loud / 2} width="2.4" height={loud} rx="1.2" fill={chain[0]?.color} /> // biome-ignore format: one bar
        );
      })}
      {chain.map((of, row) =>
        cuts[row]!.slice(0, -1).map((x, i) => {
          const wide = cuts[row]![i + 1]! - x - 2;
          const y = 100 + row * 29;
          return (
            <g key={`${of.id}${x}`}>
              <rect x={x} y={y} width={wide} height="25" rx="6" fill={of.color} fillOpacity="0.2" />
              {(row < 2 || i === 0) && (
                <text x={x + 7} y={y + 16} className="fill-ink font-[600] text-[10px]">
                  {i ? "" : tagOf(of.name, Math.max(4, Math.floor((wide - 8) / 5.4)))}
                </text>
              )}
            </g>
          );
        }),
      )}
    </svg>
  );
}

// --- Words ------------------------------------------------------------------------------------

const marked = (color: string): CSSProperties => ({
  background: `color-mix(in oklch, ${color} 24%, transparent)`,
  boxShadow: `inset 0 -0.5cqw 0 ${color}`,
});

function Marked({ words, classes }: { words: Words; classes: ObjectClass[] }) {
  const some = words.some(([, is]) => is && classes.some((c) => means(c, is)));
  let next = 0;
  return words.map(([text, is], i) => {
    const of = is && (some ? classes.find((c) => means(c, is)) : classes[next++]);
    if (!of) return text;
    return (
      <span key={i} style={marked(of.color)} className="rounded-t-[0.8cqw] px-[0.6cqw]">
        {text}
      </span>
    );
  });
}

function Text({ classes, questions }: { classes: ObjectClass[]; questions: Question[] }) {
  const asks = classes.length > 0 && questions[0];
  const judged =
    !classes.length || classes.some((c) => REVIEW.some(([, is]) => is && means(c, is)));
  return (
    <div
      className={cn(
        "absolute inset-0 px-[7cqw] pt-[6cqw] text-[6.4cqw] leading-[10.4cqw]",
        asks && "pt-[5cqw] text-[5.8cqw] leading-[9cqw]",
      )}
    >
      <p>
        <Marked words={judged ? REVIEW : NEWS} classes={classes} />
      </p>
      {asks && (
        <div className="absolute inset-x-0 bottom-0 bg-surface px-[7cqw] pt-[2cqw] pb-[5cqw]">
          <Asked question={asks} small />
        </div>
      )}
    </div>
  );
}

const said = (text: ReactNode) => (
  <p className="ml-auto w-fit max-w-[74cqw] rounded-[3cqw] bg-pressed px-[3.4cqw] py-[2cqw]">
    {text}
  </p>
);

/** What somebody may write about rice. */
const WRITTEN = [
  { id: "1", title: "Says three to four days", weight: 5 },
  { id: "2", title: "Says to cool it within an hour", weight: 3 },
  { id: "3", title: "Says that smelling it is enough", weight: -4 },
];

/** What a chat schema asks about decides which part of a conversation is on the picture. */
function Chat({ classes, questions }: { classes: ObjectClass[]; questions: Question[] }) {
  const of = (scope: Question["scope"]) => questions.find((q) => q.scope === scope);
  const judged = questions.find((q) => q.type === "preference" || q.type === "ranking");
  const written = questions.some((q) => q.type === "rubric") && WRITTEN;
  const criteria = written || questions.filter((q) => q.weight != null);
  const mark = (text: string, which = 0) =>
    classes[which] ? (
      <span style={marked(classes[which].color)} className="rounded-t-[0.8cqw]">
        {text}
      </span>
    ) : (
      text
    );
  const frame = "absolute inset-0 flex flex-col gap-[3cqw] p-[5cqw] text-[4.3cqw] leading-[6cqw]";
  const answer = "rounded-[3cqw] border p-[3.2cqw]";
  if (judged) {
    return (
      <div className={frame}>
        {said("How long does cooked rice keep?")}
        <div className="grid grid-cols-2 gap-[3cqw]">
          <p className={answer}>
            <b className="mr-[1.6cqw] font-[640]">A</b>Four days, if it cooled fast.
          </p>
          <p className={answer}>
            <b className="mr-[1.6cqw] font-[640]">B</b>Two weeks, if it smells fine.
          </p>
        </div>
        <span className="flex-1" />
        <Asked question={judged} small />
      </div>
    );
  }
  if (of("criterion")) {
    const said = ["Says how long it keeps", "Says to cool it first", "Names a source"];
    return (
      <div className={frame}>
        <p className={answer}>
          Four days in the fridge, if it cooled within an hour. Heat it until it steams.
        </p>
        <ul className="space-y-[2.2cqw]">
          {said.map((text, i) => (
            <li key={text} className="flex items-center gap-[2.4cqw]">
              <span
                className={cn(
                  "grid size-[6cqw] shrink-0 place-items-center rounded-[1.6cqw]",
                  i < 2 ? "bg-accent text-on-accent" : "bg-pressed text-ink-3",
                )}
              >
                {i < 2 ? (
                  <Check className="size-[4cqw]" strokeWidth={3} />
                ) : (
                  <X className="size-[3.6cqw]" strokeWidth={2.5} />
                )}
              </span>
              <span className="truncate">{text}</span>
            </li>
          ))}
        </ul>
      </div>
    );
  }
  if (criteria.length) {
    return (
      <div className={frame}>
        {written ? (
          said("How long does cooked rice keep?")
        ) : (
          <p className={answer}>
            Four days in the fridge, if it cooled within an hour. Heat it until it steams.
          </p>
        )}
        <ul className="space-y-[2.2cqw]">
          {criteria.slice(0, 4).map((q) => (
            <li key={q.id} className="flex items-center gap-[2.4cqw]">
              <span className="num w-[9cqw] shrink-0 rounded-[1.6cqw] bg-accent-soft text-center font-[620] text-accent-ink">
                {q.weight! > 0 ? `+${q.weight}` : number(q.weight!)}
              </span>
              <span className="truncate">{q.title}</span>
            </li>
          ))}
        </ul>
      </div>
    );
  }
  if (of("message") && !classes.length) {
    return (
      <div className={frame}>
        {said("Move my flight to Friday")}
        <p className="flex items-center gap-[2cqw] rounded-[3cqw] border px-[3.2cqw] py-[2cqw]">
          <Wrench className="size-[4.4cqw] shrink-0 text-ink-3" />
          <span className="font-[600]">find_flights</span>
          <span className="truncate text-ink-3">Friday, 3 found</span>
        </p>
        <span className="flex-1" />
        <Asked question={of("message")!} small />
      </div>
    );
  }
  const asked = of("context") ?? questions[0];
  const words = [...questions.map((q) => q.title), ...classes.map((c) => c.name)].join(" ");
  const talk = TALKS.find((t) => t.about.test(words)) ?? TALKS.at(-1)!;
  const [before, wrong, after] = talk.answer;
  return (
    <div className={frame}>
      {of("context") ? (
        <p className="flex items-center gap-[2cqw] rounded-[3cqw] bg-pressed px-[3.2cqw] py-[2cqw]">
          <FileText className="size-[4.4cqw] shrink-0 text-ink-3" />
          <span className="truncate">{mark("Keeps for four days", 1)} once it is cooled</span>
        </p>
      ) : (
        said(talk.asked)
      )}
      <p className={answer}>
        {before}
        {mark(wrong)}
        {after}
      </p>
      <span className="flex-1" />
      {asked && <Asked question={asked} small />}
    </div>
  );
}

/** A question with its answers, as far as they fit into one line. */
function Asked({ question, small = false }: { question: Question; small?: boolean }) {
  return (
    <div className={cn("text-[4.3cqw] leading-[5.6cqw]", !small && "text-[4.8cqw]")}>
      <p className="truncate font-[620]">{question.title}</p>
      <p className="mt-[1.8cqw] flex h-[7.6cqw] flex-wrap gap-[1.6cqw] overflow-hidden">
        {answersOf(question).map((answer, i) => (
          <span
            key={i}
            className={cn(
              "h-[7.6cqw] max-w-[60cqw] truncate rounded-[2cqw] px-[2.6cqw] font-[540] leading-[7.4cqw]",
              i ? "bg-pressed text-ink-2" : "bg-accent-soft text-accent-ink",
            )}
          >
            {answer || "\u00a0"}
          </span>
        ))}
      </p>
    </div>
  );
}

const number = (n: number) => String(n).replace("-", "−");

/** The answers people can choose from. An empty text is a field to write in. */
function answersOf(q: Question): string[] {
  switch (q.type) {
    case "boolean":
      return ["Yes", "No"];
    case "select":
    case "multiselect":
      return (q.options ?? []).slice(0, 8).map((o) => o.name);
    case "rating": {
      const low = q.min ?? 1;
      return Array.from({ length: Math.min((q.max ?? 5) - low + 1, 7) }, (_, i) => number(low + i));
    }
    case "preference":
      return ["A is better", ...(q.tie === false ? [] : ["Equally good"]), "B is better"];
    case "ranking":
      return ["1. A", "2. B"];
    default:
      return ["Written in their own words"];
  }
}
