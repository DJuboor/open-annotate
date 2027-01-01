/** What one person does well, what they see differently, and examples to talk about. */
import { ChevronDown, ChevronUp } from "lucide-react";
import { Link } from "react-router";
import { api } from "@/api/client";
import { useAddress } from "@/lib/address";
import { count, duration, firstName, percent, plural } from "@/lib/format";
import type { Period } from "@/lib/period";
import { useShortcuts } from "@/lib/shortcuts";
import { useProject } from "@/shell/project";
import {
  Ago,
  ButtonLink,
  DailyColumns,
  IconButton,
  ItemName,
  Person,
  periodInWords,
  Segmented,
  Sheet,
} from "@/ui";
import { tasksAt } from "../parts";
import { useCombined } from "./Combined";
import { DifferenceList, Part } from "./Differences";
import type { Sides } from "./Mixed";
import { type PersonStats, Share } from "./People";
import { MEASURES, measuresFor } from "./words";

type Against = "final" | "gold" | "people";

/** What each comparison is with, in the words of the pictures and of the sentence above them. */
const COMPARED: Record<Against, { sides: Sides; other?: string; strengths: string }> = {
  gold: {
    sides: { between: "the answer is", missed: "the answer has nothing", ...sideNames("Answer") },
    other: "Answer",
    strengths: "Always right about",
  },
  final: {
    sides: { between: "became", missed: "was taken away", ...sideNames("Final") },
    other: "Final",
    strengths: "Always kept in review",
  },
  people: {
    sides: { between: "others say", missed: "others mark nothing", ...sideNames("Others") },
    strengths: "Always the same as others",
  },
};
function sideNames(columns: string) {
  return { extra: "Nothing", rows: "This person", columns };
}

const KEY = { group: "List", inSheet: true };

export function PersonSheet({
  person: p,
  people,
  days,
  period,
  onOpen,
  onClose,
}: {
  person: PersonStats | undefined;
  /** In the order of the table, to go from one to the next. */
  people: PersonStats[];
  days: string[];
  period: Period;
  onOpen: (id: string) => void;
  onClose: () => void;
}) {
  const at = people.findIndex((q) => q.user.id === p?.user.id);
  const step = (by: number) => {
    const next = people[at + by];
    if (next) onOpen(next.user.id);
  };
  useShortcuts(
    [
      { ...KEY, keys: "arrowdown", label: "Next person", run: () => step(1) },
      { ...KEY, keys: "arrowup", label: "Previous person", run: () => step(-1) },
    ],
    !!p,
  );
  return (
    <Sheet
      open={!!p}
      onOpenChange={(open) => !open && onClose()}
      title={p && <Person user={p.user} size="md" />}
      className="w-[min(38rem,100vw)]"
      actions={
        <>
          <IconButton
            icon={ChevronUp}
            label="Previous person"
            keys="arrowup"
            disabled={at <= 0}
            onClick={() => step(-1)}
          />
          <IconButton
            icon={ChevronDown}
            label="Next person"
            keys="arrowdown"
            disabled={at < 0 || at >= people.length - 1}
            onClick={() => step(1)}
          />
        </>
      }
    >
      {p && <Details key={p.user.id} p={p} days={days} period={period} />}
    </Sheet>
  );
}

function Details({ p, days, period }: { p: PersonStats; days: string[]; period: Period }) {
  const { one, set } = useAddress();
  const { id, label_schema: schema } = useProject();
  const together = useCombined().data?.people.find((c) => c.user.id === p.user.id);
  const several = (schema.questions?.length ?? 0) > 1;
  const labels = p.submitted > 0;
  const part =
    (["gold", "final", "people"] as const).find((x) => x === one("part")) ??
    (p.gold_count ? "gold" : p.decided_count ? "final" : "people");
  const { since, until } = period;
  const first = firstName(p.user.name);
  const by = measuresFor([p]).best;
  const { sides, other, strengths } = COMPARED[part];
  return (
    <>
      {by && (
        <p className="flex flex-wrap items-baseline gap-x-2.5">
          <strong className="num font-[620] text-display">{percent(MEASURES[by].value(p))}</strong>
          <span className="text-heading">{MEASURES[by].says}</span>
        </p>
      )}
      <p className="mt-1 text-body text-ink-2">
        {[
          labels && `${plural(p.submitted, "task")} labeled`,
          p.reviewed > 0 && `${count(p.reviewed)} reviewed`,
          p.skipped > 0 && `${count(p.skipped)} skipped`,
        ]
          .filter(Boolean)
          .join(", ")}{" "}
        in {duration(p.active_ms)}. {periodInWords(period)}.
      </p>
      <dl className="num mt-4 grid grid-cols-[auto_1fr] gap-x-6 gap-y-1 text-body">
        {p.median_task_ms != null && (
          <Fact name="Usual time for a task">{duration(p.median_task_ms)}</Fact>
        )}
        {labels && (
          <>
            {by !== "accepted" && (
              <Fact name="Accepted as submitted">
                <Share value={p.accepted_first_time} of={p.decided_count} />
              </Fact>
            )}
            {by !== "agreement" && (
              <Fact name="Agreement with others">
                <Share value={p.agreement} of={p.agreement_count} />
              </Fact>
            )}
            {by !== "gold" && (
              <Fact name="Result on gold tasks">
                <Share value={p.gold_score} of={p.gold_count} />
              </Fact>
            )}
            {together && (
              <Fact name="Answers as everybody together says">
                <Share value={together.share} of={together.count} unit="answer" />
              </Fact>
            )}
          </>
        )}
      </dl>
      {!!together?.mixups.length && (
        <ul className="mt-3 space-y-1 text-pretty text-body text-ink-2">
          {together.mixups.map((m) => (
            <li key={`${m.title}${m.text}${m.said}`}>
              Where everybody together says “{m.text}”, {first} said “{m.said}” {count(m.count)} of{" "}
              {plural(m.of, "time")}
              {several && ` in “${m.title}”`}.
            </li>
          ))}
        </ul>
      )}
      <ButtonLink
        size="sm"
        className="mt-5"
        to={tasksAt(id, { assignee: p.user.id, done: `${since}..${until}` })}
      >
        See their tasks
      </ButtonLink>
      <DailyColumns
        className="mt-8"
        title="Each day"
        days={days}
        height={130}
        series={[
          { name: "Labeled", values: p.submitted_by_day },
          ...(p.reviewed ? [{ name: "Reviewed", values: p.reviewed_by_day }] : []),
        ]}
      />
      {labels && (
        <>
          <Part title={`${first} compared with`}>
            <Segmented<Against>
              aria-label="Compare with"
              className="mb-4 flex max-w-md"
              value={part}
              onChange={(next) => set({ part: next, mix: null, all: null })}
              options={[
                { value: "gold", label: "Known answers" },
                { value: "final", label: "Final labels" },
                { value: "people", label: "Other people" },
              ]}
            />
            <DifferenceList
              of={
                part === "people"
                  ? { against: part, user_id: p.user.id }
                  : { against: part, user_id: p.user.id, since, until }
              }
              sides={sides}
              other={other}
              strengths={strengths}
            />
          </Part>
          <Returns userId={p.user.id} since={since} until={until} />
        </>
      )}
    </>
  );
}

function Fact({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-ink-2">{name}</dt>
      <dd>{children}</dd>
    </>
  );
}

/** What reviewers wrote when they sent work back. */
function Returns({ userId, since, until }: { userId: string; since: string; until: string }) {
  const { id } = useProject();
  const { data } = api.useQuery("get", "/projects/{project_id}/returns", {
    params: { path: { project_id: id }, query: { user_id: userId, since, until } },
  });
  if (!data?.length) return null;
  return (
    <Part title="What reviewers sent back">
      <ul className="-mx-2 divide-y divide-line text-small">
        {data.map((r) => (
          <li key={r.task_id + r.created_at} className="relative px-2 py-3 hover:bg-hover">
            <Link
              to={`/tasks/${r.task_id}`}
              className="block after:absolute after:inset-0 [overflow-wrap:anywhere]"
            >
              {r.comment || "Without a comment"}
            </Link>
            <p className="mt-0.5 flex gap-1 text-caption text-ink-3">
              <span className="shrink-0">
                {r.reviewer?.name ?? "Somebody"}, <Ago value={r.created_at} />,
              </span>
              <ItemName name={r.item_key} />
            </p>
          </li>
        ))}
      </ul>
    </Part>
  );
}
