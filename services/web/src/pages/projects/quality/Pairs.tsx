/** How much each two people agree: a matrix, and those who agree least in words. */
import { useMemo, useState } from "react";
import { Link } from "react-router";
import type { Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { cn } from "@/lib/cn";
import { percent, plural } from "@/lib/format";
import { useCanInProject, useProject } from "@/shell/project";
import { Matrix, Person, SearchInput, Section } from "@/ui";
import { Ranged } from "./Beyond";
import { useFew } from "./shared";
import { beyondChance, commonScale, ENOUGH } from "./words";

type PairAgreement = Schemas["PairAgreement"];
/** More people than this do not fit a matrix that somebody can read. */
const MOST_PEOPLE = 16;
/** Of a list longer than this, nobody reads every line. */
const SEARCHED = 8;
/** Two people and their numbers. On a phone the numbers stand below the names. */
const LINE = "flex w-full items-center gap-x-4 gap-y-1 px-2 text-left max-sm:flex-wrap";

export function Pairs({ pairs }: { pairs: PairAgreement[] }) {
  const { openPanel } = useAddress();
  const project = useProject();
  const manages = useCanInProject("project.manage");
  const { people, find } = useMemo(() => {
    const named = new Map<string, PairAgreement["a"]>();
    const byPair = new Map<string, PairAgreement>();
    for (const p of pairs) {
      byPair.set(p.a.id + p.b.id, p).set(p.b.id + p.a.id, p);
      for (const person of [p.a, p.b]) named.set(person.id, person);
    }
    const sorted = [...named.values()].sort((x, y) => x.name.localeCompare(y.name));
    return { people: sorted, find: (a: string, b: string) => byPair.get(a + b) };
  }, [pairs]);
  const at = (i: number, j: number) => (i === j ? undefined : find(people[i]!.id, people[j]!.id));
  // The same steps for all numbers: what matters is who stands out.
  const low = Math.min(...pairs.map((p) => p.agreement));
  const range = 1 - low || 1;
  const open = (a: string, b: string) =>
    openPanel({ a, b, class: null, mix: null, all: null, answer: null });
  const known = pairs.filter((p) => p.item_count >= ENOUGH);
  const sorted = (known.length ? known : pairs).toSorted((x, y) => x.agreement - y.agreement);
  const [query, setQuery] = useState("");
  // "ada ben" finds what the two have in common, and "ada" everybody she is compared with.
  const wanted = query.toLowerCase().split(/\s+/).filter(Boolean);
  const found = sorted.filter((p) => {
    const names = `${p.a.name} ${p.b.name}`.toLowerCase();
    return wanted.every((word) => names.includes(word));
  });
  const { few, more } = useFew(found, 6);
  const scale = commonScale(sorted.map((p) => p.low ?? p.kappa));
  const fits = people.length > 2 && people.length <= MOST_PEOPLE;
  return (
    <Section
      title="Pairs of people"
      description="Open two people to see what they do differently."
      className="min-w-0"
      actions={
        sorted.length > SEARCHED && (
          <SearchInput value={query} onChange={setQuery} placeholder="Find one or two people" />
        )
      }
    >
      <div className={cn("grid items-start gap-x-16 gap-y-8", fits && "lg:grid-cols-[auto_1fr]")}>
        {fits && (
          <Matrix
            label="Agreement of each two people, in percent"
            rows={people}
            columns={people}
            open="Compare them"
            cell={(i, j) => {
              const pair = at(i, j);
              if (!pair) return null;
              return {
                share: (0.8 * (1 - pair.agreement)) / range,
                text: percent(pair.agreement).slice(0, -1),
                tone: "need",
              };
            }}
            describe={(i, j) => {
              const pair = at(i, j);
              const names = `${people[i]!.name} and ${people[j]!.name}`;
              if (i === j) return people[i]!.name;
              if (!pair) return `${names} labeled no task in common.`;
              const few = pair.item_count < ENOUGH ? ", too few to say much" : "";
              return `${names} agree ${percent(pair.agreement)} on ${plural(pair.item_count, "task")}${few}.`;
            }}
            hint="In percent. The stronger the pink, the less they agree."
            onOpen={(i, j) => open(people[i]!.id, people[j]!.id)}
          />
        )}
        <div className="min-w-0">
          <p className={cn(LINE, "border-b pb-1.5 text-caption text-ink-3")}>
            <span className="flex-1 max-sm:hidden" />
            <span className="w-20 text-right max-sm:flex-1 max-sm:text-left">In common</span>
            <span className="w-12 text-right">Same</span>
            <span className="w-40 text-right">Beyond chance</span>
          </p>
          <ul className="divide-y divide-line">
            {few.map((p) => (
              <li key={p.a.id + p.b.id}>
                <button
                  type="button"
                  onClick={() => open(p.a.id, p.b.id)}
                  className={cn(LINE, "min-h-12 rounded-sm text-small hover:bg-hover max-sm:py-2")}
                >
                  <span className="flex min-w-0 flex-1 items-center gap-2 font-[540] max-sm:basis-full">
                    <Person user={p.a} /> <span className="font-normal text-ink-3">and</span>{" "}
                    <Person user={p.b} />
                  </span>
                  <span className="num w-20 text-right text-ink-3 max-sm:flex-1 max-sm:text-left">
                    {plural(p.item_count, "task")}
                  </span>
                  <span className="num w-12 text-right">{percent(p.agreement)}</span>
                  <Ranged
                    value={p.kappa}
                    low={p.low}
                    high={p.high}
                    domain={scale}
                    text={beyondChance(p.kappa)}
                    className="w-40 flex-none"
                  />
                </button>
              </li>
            ))}
          </ul>
          {!found.length && (
            <p className="px-2 py-3 text-body text-ink-2">
              No two people called “{query}” labeled the same tasks.
            </p>
          )}
          {more}
          {manages && people.some((p) => !p.has_account) && (
            <p className="mt-3 px-2 text-caption text-ink-3">
              Some are only names from imported labels.{" "}
              <Link
                to={`/projects/${project.id}/settings/people`}
                className="text-accent-ink underline-offset-3 hover:underline"
              >
                Say which members they are
              </Link>
            </p>
          )}
          {known.length > 0 && known.length < pairs.length && (
            <p className="mt-3 px-2 text-caption text-ink-3">
              Only pairs with {ENOUGH} tasks or more in common.
            </p>
          )}
        </div>
      </div>
    </Section>
  );
}
