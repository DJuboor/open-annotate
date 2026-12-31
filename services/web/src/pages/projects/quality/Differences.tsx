/** Why two sides do not agree: what they mix up, and the clearest examples of it. */
import { ChevronLeft } from "lucide-react";
import { type ReactNode, useState } from "react";
import { api, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { count, plural } from "@/lib/format";
import { useProject } from "@/shell/project";
import { Button, LoadError, Skeleton, TextButton, Waiting } from "@/ui";
import { ExampleTile } from "./Examples";
import { MixupTile, Said, type Sides } from "./Mixed";
import { alwaysSame, keyOf, type Mixup } from "./mixups";
import { IN_SHEET, PictureSkeletons } from "./shared";

export interface Question {
  against?: "people" | "final" | "gold";
  user_id?: string;
  other_id?: string;
  class_id?: string;
  since?: string;
  until?: string;
}

/** The differences of a project, or of one of its people or classes. */
export function useDifferences(of: Question = {}, mix: string | null = null, enabled = true) {
  const { id } = useProject();
  const [question_id, a, b] = mix?.split("|") ?? [];
  return api.useQuery(
    "get",
    "/projects/{project_id}/differences",
    {
      params: {
        path: { project_id: id },
        query: mix
          ? { ...of, question_id: question_id || undefined, a, b, limit: 60 }
          : { ...of, limit: 12 },
      },
    },
    { enabled },
  );
}

const SHOWN = 6;

/** The mix-up somebody chose is in the address under "mix". */
export function DifferenceList({
  of,
  sides,
  other,
  strengths,
}: {
  of: Question;
  sides: Sides;
  /** What the second side is called when it is not a person. */
  other?: string;
  /** What to write before the classes and answers that both sides always say alike. */
  strengths?: string;
}) {
  const { one, set, openPanel } = useAddress();
  const { data, error, refetch } = useDifferences(of);
  if (error) return <LoadError error={error} retry={refetch} />;
  if (!data)
    return (
      <Waiting>
        <Skeleton className="mb-5 h-5 w-2/3" />
        <ul className={IN_SHEET}>
          <PictureSkeletons />
        </ul>
      </Waiting>
    );
  const { mixups, compared, alike, total, examined } = data;
  if (!compared)
    return <p className="text-body text-ink-2">There is nothing to compare in this period.</p>;
  const chosen = mixups.find((m) => keyOf(m) === one("mix"));
  if (chosen)
    return (
      <>
        <Button
          size="xs"
          variant="ghost"
          icon={ChevronLeft}
          className="-ml-2 mb-3"
          onClick={() => set({ mix: null })}
        >
          All differences
        </Button>
        <Where of={of} mixup={chosen} sides={sides} other={other} />
      </>
    );
  const everything = one("all") === "mix";
  // One or two differences are said best by the examples alone.
  const shown =
    data.examples.length < 3 && mixups.length < 3
      ? []
      : mixups.slice(0, everything ? undefined : SHOWN);
  return (
    <>
      <p className="text-body text-ink-2">
        {alike === compared
          ? `No difference in ${plural(compared, "comparison")}.`
          : `Something differs in ${count(compared - alike)} of ${plural(compared, "comparison")}.`}
        {examined < total &&
          ` Looked at ${count(examined)} of ${count(total)} tasks, chosen at random.`}
      </p>
      {strengths && <Strengths of={data} intro={strengths} />}
      {shown.length > 0 && (
        <Part title="Mixed up most">
          <ul className={IN_SHEET}>
            {shown.map((m) => (
              <MixupTile
                key={keyOf(m)}
                of={m}
                sides={sides}
                onOpen={() => openPanel({ mix: keyOf(m) })}
              />
            ))}
          </ul>
          {mixups.length > shown.length && (
            <TextButton className="mt-5 text-small" onClick={() => set({ all: "mix" })}>
              Show {count(mixups.length - shown.length)} more
            </TextButton>
          )}
        </Part>
      )}
      {data.examples.length > 0 && (
        <Part
          title={
            compared - alike > data.examples.length ? "Clearest examples" : "Where they differ"
          }
        >
          <ul className="grid grid-cols-2 gap-x-4 gap-y-6">
            {data.examples.map((e) => (
              <ExampleTile key={e.a.assignment_id + e.b.assignment_id} example={e} other={other} />
            ))}
          </ul>
        </Part>
      )}
    </>
  );
}

export const Part = ({ title, children }: { title: ReactNode; children: ReactNode }) => (
  <section className="mt-8">
    <h3 className="mb-3.5 font-[620] text-heading">{title}</h3>
    {children}
  </section>
);

const NAMED = 8;
/** From how many times on "always" means something. */
const OFTEN = 5;

/** What somebody can be relied on for. It comes before what goes wrong. */
function Strengths({ of, intro }: { of: Schemas["Differences"]; intro: string }) {
  const [all, setAll] = useState(false);
  const found = alwaysSame(of.uses, OFTEN);
  if (!found.length) return null;
  const shown = all || found.length <= NAMED + 1 ? found : found.slice(0, NAMED);
  return (
    <p className="mt-3 flex flex-wrap items-baseline gap-x-3.5 gap-y-1 text-body">
      <span className="text-ink-2">{intro}</span>
      {shown.map((u) => (
        <Said key={`${u.question_id}${u.id}`} name={u.name} color={u.color} />
      ))}
      {found.length > shown.length && (
        <TextButton className="text-small" onClick={() => setAll(true)}>
          and {found.length - shown.length} more
        </TextButton>
      )}
    </p>
  );
}

/** The tasks in which one mix-up happened, as pictures. */
export function Where({
  of,
  mixup: m,
  sides,
  other,
}: {
  of?: Question;
  mixup: Mixup;
  sides?: Sides;
  other?: string;
}) {
  const { data, error, refetch } = useDifferences(of, keyOf(m));
  return (
    <>
      {sides && (
        <h3 className="flex flex-wrap items-baseline gap-x-2 font-[620] text-heading">
          {m.a_name === null ? sides.extra : <Said name={m.a_name} color={m.a_color} />}
          <span className="font-normal text-ink-3">
            {m.b_name === null ? sides.missed : sides.between}
          </span>
          {m.b_name !== null && <Said name={m.b_name} color={m.b_color} />}
        </h3>
      )}
      {m.question && sides && <p className="mt-0.5 text-ink-2 text-small">{m.question}</p>}
      {error && <LoadError error={error} retry={refetch} />}
      <ul className="mt-4 grid grid-cols-2 gap-x-4 gap-y-6">
        {!data && !error && <PictureSkeletons n={4} />}
        {data?.examples.map((e) => (
          <ExampleTile key={e.a.assignment_id + e.b.assignment_id} example={e} other={other} />
        ))}
      </ul>
      {data?.examples.length === 60 && (
        <p className="mt-4 text-caption text-ink-3">The 60 clearest of them.</p>
      )}
    </>
  );
}
