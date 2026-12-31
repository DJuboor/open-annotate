/** How much each two people agree: a matrix, and those who agree least in words. */
import { useMemo, useState } from "react";
import { Link } from "react-router";
import type { Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { cn } from "@/lib/cn";
import { percent, plural } from "@/lib/format";
import { useCanInProject, useProject } from "@/shell/project";
import { Matrix, Person, SearchInput, Section } from "@/ui";
import { useFew } from "./shared";
import { ENOUGH } from "./words";

type PairAgreement = Schemas["PairAgreement"];
/** More people than this do not fit a matrix that somebody can read. */
const MOST_PEOPLE = 16;
/** Of a list longer than this, nobody reads every line. */
const SEARCHED = 8;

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
          <ul className="divide-y divide-line">
            {few.map((p) => (
              <li key={p.a.id + p.b.id}>
                <button
                  type="button"
                  onClick={() => open(p.a.id, p.b.id)}
                  className="flex min-h-12 w-full items-center gap-4 rounded-sm px-2 text-left text-small hover:bg-hover"
                >
                  <span className="flex min-w-0 flex-1 items-center gap-2 font-[540]">
                    <Person user={p.a} /> <span className="font-normal text-ink-3">and</span>{" "}
                    <Person user={p.b} />
                  </span>
                  <span className="num text-ink-3 max-sm:hidden">
                    {plural(p.item_count, "task")}
                  </span>
                  <span className="num w-10 text-right">{percent(p.agreement)}</span>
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
