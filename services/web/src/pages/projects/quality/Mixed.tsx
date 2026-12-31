/** What is taken for what: pairs with their pictures, worst first, and all of them as a matrix. */
import { type ReactNode, useMemo, useState } from "react";
import { useAddress } from "@/lib/address";
import { cn } from "@/lib/cn";
import { count, percent, plural } from "@/lib/format";
import { titlesOf } from "@/lib/labels";
import { useProject } from "@/shell/project";
import { Cover, type ItemLook, Matrix, Section, Segmented, Swatch, TextButton, Thumb } from "@/ui";
import { keyOf, type Mixup, NOTHING, neighbors, saidKey, type Use } from "./mixups";
import { PICTURES } from "./shared";

/** Who said the two things. Two people are the same to each other, a model and people are not. */
export interface Sides {
  /** Between the two names of a card: "or" for two people, "taken for" for a model. */
  between: string;
  /** Instead of the second name where that side marked nothing. */
  missed: string;
  /** Instead of the first name where only the second side marked something. */
  extra: string;
  rows: string;
  columns: string;
}

export const TWO_PEOPLE: Sides = {
  between: "or",
  missed: "or nothing",
  extra: "Nothing",
  rows: "One person",
  columns: "Another",
};

/** A class or an answer, in its color where it has one. */
export function Said({ name, color }: { name: string | null; color?: string | null }) {
  if (name === null) return <span className="text-ink-3">Nothing</span>;
  return (
    <span className="inline-flex min-w-0 max-w-full items-baseline gap-1 whitespace-normal">
      {color && <Swatch color={color} className="ml-0.5 translate-y-px" />}
      <span className="min-w-0 [overflow-wrap:anywhere]">{name}</span>
    </span>
  );
}

function Both({ of: m, sides, className }: { of: Mixup; sides: Sides; className?: string }) {
  return (
    <span className={cn("block font-[560] leading-snug", className)}>
      <span className="block">
        {m.a_name === null ? (
          <span className="text-ink-3">{sides.extra}</span>
        ) : (
          <Said name={m.a_name} color={m.a_color} />
        )}
      </span>
      <span className="block">
        {m.b_name === null ? (
          <span className="font-normal text-ink-3">{sides.missed}</span>
        ) : (
          <>
            <span className="font-normal text-ink-3">{sides.between} </span>
            <Said name={m.b_name} color={m.b_color} />
          </>
        )}
      </span>
    </span>
  );
}

/** One mix-up as pictures of the items it happened with. */
export function MixupTile({
  of: m,
  sides,
  chosen = false,
  onOpen,
}: {
  of: Mixup;
  sides: Sides;
  chosen?: boolean;
  onOpen: () => void;
}) {
  const { modality, label_schema: schema } = useProject();
  const several = (schema.questions?.length ?? 0) > 1;
  return (
    <li className="min-w-0">
      <button
        type="button"
        aria-pressed={chosen}
        onClick={onOpen}
        className="group block w-full rounded-md text-left text-small"
      >
        <Cover
          looks={m.looks}
          modality={modality}
          className={cn(
            "aspect-[4/3] w-full rounded-md transition-[filter] group-hover:brightness-95",
            chosen && "outline-2 outline-accent outline-offset-2",
          )}
        />
        <Both of={m} sides={sides} className="mt-2.5" />
        <span className="num mt-0.5 block text-pretty text-ink-3">
          {plural(m.tasks, "task")}
          {several && m.question && `, ${m.question}`}
        </span>
      </button>
    </li>
  );
}

/**
 * The worst mix-up, large: what both sides call by the first name, what they do not agree about,
 * and what both call by the second. That shows at one look where the line between the two is.
 */
function Worst({
  of: m,
  uses,
  sides,
  onOpen,
}: {
  of: Mixup;
  uses: Use[];
  sides: Sides;
  onOpen: () => void;
}) {
  const several = (useProject().label_schema.questions?.length ?? 0) > 1;
  const alike = (id: string) =>
    uses.find((u) => u.question_id === m.question_id && u.id === id)?.looks ?? [];
  const [a, b] = [alike(m.a), alike(m.b)];
  return (
    <div
      className={cn(
        "grid items-end gap-x-6 gap-y-6 max-lg:grid-cols-2",
        !a.length
          ? "lg:grid-cols-[2.2fr_1fr]"
          : b.length
            ? "lg:grid-cols-[1fr_2.2fr_1fr]"
            : "lg:grid-cols-[1fr_2.2fr]",
      )}
    >
      <Reference looks={a} name={m.a_name} color={m.a_color} className="max-lg:order-2" />
      <button
        type="button"
        onClick={onOpen}
        className="group min-w-0 text-left max-lg:col-span-2 max-lg:order-1"
      >
        <span className="flex flex-wrap items-baseline gap-x-2 font-[620] text-heading">
          {m.a_name === null ? sides.extra : <Said name={m.a_name} color={m.a_color} />}
          <span className="font-normal text-ink-3">
            {m.b_name === null ? sides.missed : sides.between}
          </span>
          {m.b_name !== null && <Said name={m.b_name} color={m.b_color} />}
        </span>
        <span className="num mt-0.5 mb-3 block text-ink-2 text-small">
          {plural(m.tasks, "task")}
          {several && m.question && `, ${m.question}`}
        </span>
        <Pictures looks={m.looks} />
      </button>
      <Reference looks={b} name={m.b_name} color={m.b_color} className="max-lg:order-3" />
    </div>
  );
}

function Pictures({ looks }: { looks: ItemLook[] }) {
  const { modality } = useProject();
  return (
    <Cover
      looks={looks}
      modality={modality}
      room={5}
      className="aspect-[2/1] w-full rounded-lg transition-[filter] group-hover:brightness-95 max-sm:aspect-[3/2]"
    />
  );
}

/** What it looks like when nobody doubts it. */
function Reference({
  looks,
  name,
  color,
  className,
}: {
  looks: ItemLook[];
  name: string | null;
  color: string | null;
  className?: string;
}) {
  const { modality } = useProject();
  if (name === null || !looks.length) return null;
  return (
    <figure className={cn("min-w-0 self-end", className)}>
      <figcaption className="mb-2.5 text-ink-2 text-small">
        Both say{" "}
        <span className="max-lg:flex">
          <Said name={name} color={color} />
        </span>
      </figcaption>
      <div className="grid grid-cols-2 gap-0.5 overflow-hidden rounded-md">
        {looks.slice(0, looks.length >= 4 ? 4 : looks.length >= 2 ? 2 : 1).map((look, i) => (
          <Thumb
            key={look.thumb_url ?? i}
            item={{ ...look, modality }}
            className={cn("aspect-square w-full rounded-none", looks.length === 1 && "col-span-2")}
          />
        ))}
      </div>
    </figure>
  );
}

const FIRST = 8;

export function MixedUp({
  title = "Mixed up most",
  mixups,
  uses,
  sides,
  onOpen,
  onCell,
  onUse,
}: {
  title?: string;
  /** Most often first. */
  mixups: Mixup[];
  uses: Use[];
  sides: Sides;
  onOpen: (key: string) => void;
  /** Opens a cell of the matrix where nothing was mixed up, if something can be shown for it. */
  onCell?: (key: string) => void;
  onUse: (key: string) => void;
}) {
  const { one, set } = useAddress();
  const isMatrix = one("view") === "matrix";
  const [worst, ...others] = mixups;
  if (!worst) return null;
  const shown = one("all") === "mix" ? others : others.slice(0, FIRST);
  // Only what has pictures is shown as one. The others are single cases.
  const pictured = shown.filter((m) => m.looks.length > 0);
  const rest = shown.filter((m) => !m.looks.length);
  const open = (m: Mixup) => onOpen(keyOf(m));
  return (
    <Section
      title={title}
      actions={
        <Segmented
          aria-label="Show mix-ups as"
          value={isMatrix ? "matrix" : "pairs"}
          onChange={(view) => set({ view: view === "matrix" ? view : null })}
          options={[
            { value: "pairs", label: "Pairs" },
            { value: "matrix", label: "Matrix" },
          ]}
        />
      }
    >
      {isMatrix ? (
        <Matrices
          mixups={mixups}
          uses={uses}
          sides={sides}
          onOpen={onCell ?? onOpen}
          onUse={onUse}
        />
      ) : (
        <>
          <Worst of={worst} uses={uses} sides={sides} onOpen={() => open(worst)} />
          {pictured.length > 0 && (
            <ul className={cn(PICTURES, "mt-10")}>
              {pictured.map((m) => (
                <MixupTile key={keyOf(m)} of={m} sides={sides} onOpen={() => open(m)} />
              ))}
            </ul>
          )}
          {rest.length > 0 && (
            <ul className="mt-8 grid gap-x-10 text-small sm:grid-cols-2">
              {rest.map((m) => (
                <li key={keyOf(m)} className="border-line border-b">
                  <button
                    type="button"
                    onClick={() => open(m)}
                    className="flex min-h-11 w-full items-center justify-between gap-4 py-2 text-left hover:bg-hover"
                  >
                    <Both of={m} sides={sides} className="font-normal" />
                    <span className="num shrink-0 text-ink-3">{plural(m.count, "time")}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {others.length > shown.length && (
            <TextButton className="mt-6 text-small" onClick={() => set({ all: "mix" })}>
              Show {count(others.length - shown.length)} more that happened less often
            </TextButton>
          )}
        </>
      )}
    </Section>
  );
}

/** One matrix for the classes and one for each question, because they never meet. */
function Matrices(of: {
  mixups: Mixup[];
  uses: Use[];
  sides: Sides;
  onOpen: (key: string) => void;
  onUse: (key: string) => void;
}) {
  const { label_schema: schema } = useProject();
  const groups = [...new Set(of.mixups.map((m) => m.question_id))];
  return (
    <div className="space-y-12">
      {groups.map((group) => {
        const title = group && titlesOf(schema).get(group);
        return (
          <div key={group ?? ""}>
            {groups.length > 1 && (
              <h3 className="mb-3 font-[600] text-body">{title || "Classes"}</h3>
            )}
            <OneMatrix
              {...of}
              label={title || "Classes"}
              mixups={of.mixups.filter((m) => m.question_id === group)}
              uses={of.uses.filter((u) => u.question_id === group)}
            />
          </div>
        );
      })}
    </div>
  );
}

function OneMatrix({
  mixups,
  uses,
  sides,
  label,
  onOpen,
  onUse,
}: {
  mixups: Mixup[];
  uses: Use[];
  sides: Sides;
  label: string;
  onOpen: (key: string) => void;
  onUse: (key: string) => void;
}) {
  const [all, setAll] = useState(false);
  const isSymmetric = sides === TWO_PEOPLE;
  const { mixed, never } = useMemo(() => neighbors(uses, mixups), [uses, mixups]);
  const cells = useMemo(() => {
    const found = new Map<string, Mixup>();
    for (const m of mixups) {
      found.set(`${m.a}|${m.b}`, m);
      if (isSymmetric) found.set(`${m.b}|${m.a}`, m);
    }
    return found;
  }, [mixups, isSymmetric]);
  const missing = mixups.some((m) => m.a === NOTHING || m.b === NOTHING);
  const nothing = { id: NOTHING, name: "Nothing", color: null };
  const axis: { id: string; name: string; color: string | null }[] = [
    ...mixed,
    ...(all ? never : []),
    ...(missing ? [nothing] : []),
  ];
  const useOf = new Map(uses.map((u) => [u.id, u]));
  /** Of all the times a row was said, by whichever side it is. */
  const total = (id: string): number => {
    const u = useOf.get(id);
    if (u) return isSymmetric ? u.a + u.b : u.a;
    return mixups
      .filter((m) => m.a === id || (isSymmetric && m.b === id))
      .reduce((n, m) => n + m.count, 0);
  };
  const say = (i: number, j: number): ReactNode => {
    const [row, column] = [axis[i]!, axis[j]!];
    if (i === j) {
      const u = useOf.get(row.id);
      if (!u) return "";
      return isSymmetric
        ? `Both say ${row.name}: ${count(u.both)} times. That is ${percent((2 * u.both) / total(row.id))} of the times somebody says it.`
        : `Right: ${count(u.both)} of ${count(u.a)} ${row.name} (${percent(u.both / u.a)}).`;
    }
    const m = cells.get(`${row.id}|${column.id}`);
    if (!m) return `${row.name} and ${column.name} are never mixed up.`;
    if (isSymmetric)
      return `${row.name} or ${column.name}: ${plural(m.count, "time")} in ${plural(m.tasks, "task")}.`;
    if (row.id === NOTHING)
      return `${column.name}: found ${plural(m.count, "time")} where people marked nothing.`;
    if (column.id === NOTHING)
      return `${row.name}: not found ${plural(m.count, "time")}, ${percent(m.count / total(row.id))} of them.`;
    return `${row.name}, taken for ${column.name}: ${plural(m.count, "time")}, ${percent(m.count / total(row.id))} of them.`;
  };
  return (
    <>
      <Matrix
        label={label}
        rowTitle={isSymmetric ? undefined : sides.rows}
        columnTitle={isSymmetric ? undefined : sides.columns}
        rows={axis}
        columns={axis}
        cell={(i, j) => {
          const [row, column] = [axis[i]!, axis[j]!];
          if (i === j) {
            const u = useOf.get(row.id);
            return u?.both ? { share: 0.12, text: String(u.both) } : null;
          }
          const m = cells.get(`${row.id}|${column.id}`);
          // The root keeps rare mix-ups visible next to frequent ones.
          return m
            ? { share: Math.sqrt(m.count / total(row.id)), text: String(m.count), tone: "need" }
            : null;
        }}
        describe={say}
        hint={`How often each two are said for the same thing. Pink is where ${
          isSymmetric ? "people differ" : "the two differ"
        }.`}
        onOpen={(i, j) => {
          const m = cells.get(`${axis[i]!.id}|${axis[j]!.id}`);
          const u = useOf.get(axis[i]!.id);
          if (m) onOpen(keyOf(m));
          else if (i === j && u) onUse(saidKey(u));
        }}
      />
      {never.length > 0 && (
        <p className="mt-1 max-w-[66ch] text-ink-3 text-small">
          {all
            ? "All of them are in the matrix. "
            : `Never mixed up: ${never
                .slice(0, 6)
                .map((u) => u.name)
                .join(", ")}${never.length > 6 ? ` and ${never.length - 6} more` : ""}. `}
          <TextButton onClick={() => setAll(!all)}>
            {all ? "Show only what is mixed up" : "Show them too"}
          </TextButton>
        </p>
      )}
    </>
  );
}
