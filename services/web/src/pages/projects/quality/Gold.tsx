/** Tasks with known answers: how people do on them, and which answers may be wrong. */
import { ArrowUpRight, Plus } from "lucide-react";
import { useMemo } from "react";
import { Link } from "react-router";
import { api, http, refresh, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { count, percent, plural } from "@/lib/format";
import { useCanInProject, useProject } from "@/shell/project";
import {
  Badge,
  Button,
  ButtonLink,
  confirm,
  Empty,
  ItemName,
  LoadError,
  Person,
  RankedBars,
  SearchInput,
  Section,
  Select,
  Sheet,
  Swatch,
  TextButton,
  Thumb,
  toastError,
} from "@/ui";
import { whenNotGold } from "../tasks/words";
import { AddGold } from "./AddGold";
import { Differences, sideName } from "./Examples";
import { Answer, NamedLink, PICTURES, Rows, useFew, useSorted } from "./shared";
import { ENOUGH } from "./words";

type GoldTask = Schemas["GoldTask"];

export const refreshGold = () =>
  refresh(
    "/projects/{project_id}/gold",
    "/projects/{project_id}",
    "/projects/{project_id}/stats",
    "/projects/{project_id}/quality",
    "/projects/{project_id}/tasks/query",
  );

const ORDERS = [
  { value: "score.up", label: "Lowest result first" },
  { value: "score.down", label: "Highest result first" },
  { value: "missed.down", label: "Missed most often first" },
  { value: "item.up", label: "By name" },
];

export default function Gold() {
  const project = useProject();
  const manage = useCanInProject("project.manage");
  const { one, set, openPanel, closePanel } = useAddress();
  const { data, error, refetch } = api.useQuery("get", "/projects/{project_id}/gold", {
    params: { path: { project_id: project.id } },
  });
  const query = one("q") ?? "";
  const found = useMemo(
    () => (data ?? []).filter((g) => g.task.item_key.toLowerCase().includes(query.toLowerCase())),
    [data, query],
  );
  const { rows, sort } = useSorted<GoldTask>(
    found,
    {
      item: (g) => g.task.item_key,
      score: (g) => g.score,
      missed: (g) => (g.people.length ? g.missed / g.people.length : null),
    },
    { column: "score", descending: false },
  );
  // Answers that may be wrong come before everything else.
  const { few, more } = useFew(
    useMemo(() => rows.toSorted((a, b) => Number(b.is_doubtful) - Number(a.is_doubtful)), [rows]),
    30,
  );
  if (error && !data) return <LoadError error={error} retry={refetch} />;
  if (!data) return <Rows />;
  const add = manage && (
    <Button variant="primary" icon={Plus} onClick={() => openPanel({ add: "1" })}>
      Add gold tasks
    </Button>
  );
  return (
    <>
      {data.length === 0 ? (
        <Empty title="No gold tasks yet" action={add}>
          Gold tasks have a known answer. People get them between their other tasks without being
          told, and the result shows how often somebody is right.
        </Empty>
      ) : (
        <>
          <Head tasks={data} add={add} />
          <Section
            title={plural(data.length, "gold task")}
            description="Gold tasks count in no progress. Missed means a result below 70%."
          >
            {data.length > 1 && (
              <div className="mb-5 flex gap-2.5">
                {data.length > 12 && (
                  <SearchInput
                    value={query}
                    onChange={(q) => set({ q })}
                    placeholder="Find a gold task"
                    className="min-w-0 max-sm:flex-1"
                  />
                )}
                <Select
                  aria-label="Order"
                  size="sm"
                  className="w-52 max-sm:w-44"
                  value={`${sort.column}.${sort.descending ? "down" : "up"}`}
                  onChange={(next) => set({ sort: next === ORDERS[0]!.value ? null : next })}
                  options={ORDERS}
                />
              </div>
            )}
            {few.length ? (
              <ul className={PICTURES}>
                {few.map((g) => (
                  <GoldTile
                    key={g.task.id}
                    gold={g}
                    onOpen={() => openPanel({ gold: g.task.id })}
                  />
                ))}
              </ul>
            ) : (
              <p className="py-10 text-center text-body text-ink-2">
                No gold task is called “{query}”.
              </p>
            )}
            {more}
          </Section>
        </>
      )}
      <GoldSheet gold={data.find((g) => g.task.id === one("gold"))} manage={manage} />
      {manage && <AddGold open={one("add") !== null} onClose={() => closePanel({ add: null })} />}
    </>
  );
}

function Head({ tasks, add }: { tasks: GoldTask[]; add: React.ReactNode }) {
  const { id, workflow } = useProject();
  const manage = useCanInProject("project.manage");
  const { openPanel } = useAddress();
  const people = useMemo(() => {
    const byPerson = new Map<string, { user: Schemas["UserRef"]; scores: number[] }>();
    for (const p of tasks.flatMap((g) => g.people)) {
      const known = byPerson.get(p.user.id) ?? { user: p.user, scores: [] };
      known.scores.push(p.score);
      byPerson.set(p.user.id, known);
    }
    const mean = (all: number[]) => all.reduce((a, b) => a + b, 0) / all.length;
    return [...byPerson.values()]
      .map((p) => ({ ...p, mean: mean(p.scores) }))
      .sort((a, b) => b.mean - a.mean);
  }, [tasks]);
  const scores = people.flatMap((p) => p.scores);
  const share = workflow.gold_percent ?? 0;
  const doubtful = tasks.filter((g) => g.is_doubtful);
  const total = scores.reduce((a, b) => a + b, 0) / scores.length;
  return (
    <Answer
      value={scores.length ? percent(total) : count(tasks.length)}
      actions={add}
      chart={
        people.length > 1 && (
          <figure>
            <figcaption className="mb-2 font-[600] text-body">Result of each person</figcaption>
            <RankedBars
              label="Result of each person on gold tasks"
              className="-mx-2"
              max={1}
              format={(v) => percent(v)}
              rows={people.slice(0, 12).map((p) => ({
                id: p.user.id,
                name: <Person user={p.user} />,
                value: p.mean,
                note: (
                  <span className="max-sm:hidden">
                    {p.scores.length < ENOUGH && "only "}
                    {plural(p.scores.length, "task")}
                  </span>
                ),
                to: `/projects/${id}/quality/people?person=${p.user.id}&part=gold&by=gold`,
              }))}
            />
          </figure>
        )
      }
    >
      <p>
        {scores.length > 0 ? (
          <>
            right on tasks with a known answer, in {plural(scores.length, "try", "tries")} by{" "}
            {plural(people.length, "person", "people")}
            {scores.length < ENOUGH && ", too few to say much"}.
          </>
        ) : (
          <>{tasks.length === 1 ? "gold task" : "gold tasks"}. Nobody did one yet.</>
        )}
      </p>
      {doubtful.length > 0 && (
        <p className="mt-2 text-body text-ink-2">
          Everybody missed{" "}
          {doubtful.length === 1 ? (
            <button
              type="button"
              onClick={() => openPanel({ gold: doubtful[0]!.task.id })}
              className="rounded-xs font-[600] text-ink underline decoration-line-2 underline-offset-4 hover:decoration-ink"
            >
              {doubtful[0]!.task.item_key}
            </button>
          ) : (
            `${count(doubtful.length)} of them`
          )}
          . When nobody gets a task right, its known answer is probably wrong.
        </p>
      )}
      <p className="mt-2 text-body text-ink-2">
        {share > 0 ? (
          `About ${share}% of the tasks somebody gets are gold.`
        ) : (
          <>
            Nobody gets them now, because their share is 0%.{" "}
            {manage && (
              <NamedLink to={`/projects/${id}/settings`}>Change it in the settings</NamedLink>
            )}
          </>
        )}
      </p>
    </Answer>
  );
}

/** What the known answer says, in the words and colors of the label schema. */
function Known({ gold: g, most }: { gold: GoldTask; most: number }) {
  return (
    <span className="flex flex-wrap gap-x-3 gap-y-0.5 text-ink-2 text-small">
      {g.known.slice(0, most).map((k) => (
        <span key={k.text} className="inline-flex min-w-0 max-w-full items-baseline gap-1.5">
          {k.color && <Swatch color={k.color} className="translate-y-px" />}
          <span className="line-clamp-2 min-w-0 [overflow-wrap:anywhere]">{k.text}</span>
        </span>
      ))}
      {g.known.length > most && (
        <span className="text-ink-3">and {g.known.length - most} more</span>
      )}
    </span>
  );
}

function GoldTile({ gold: g, onOpen }: { gold: GoldTask; onOpen: () => void }) {
  const { modality } = useProject();
  return (
    <li className="min-w-0">
      <button type="button" onClick={onOpen} className="group block w-full rounded-md text-left">
        <Thumb
          item={{ ...g.task, modality }}
          className="aspect-[4/3] w-full rounded-md transition-[filter] group-hover:brightness-95"
        />
        <span className="mt-2 flex items-baseline gap-2 text-small">
          <ItemName name={g.task.item_key} className="flex-1 font-[560]" />
          {g.score !== null && <span className="num shrink-0">{percent(g.score)}</span>}
        </span>
        <Known gold={g} most={2} />
        <span className="mt-1 block text-ink-3 text-small">
          {g.is_doubtful ? (
            <Badge tone="need">Check the answer</Badge>
          ) : !g.people.length ? (
            "Nobody did it yet"
          ) : g.missed ? (
            `Missed by ${count(g.missed)} of ${count(g.people.length)}`
          ) : (
            `Right by ${g.people.length === 1 ? g.people[0]!.user.name : `all ${count(g.people.length)}`}`
          )}
        </span>
      </button>
    </li>
  );
}

function GoldSheet({ gold: g, manage }: { gold: GoldTask | undefined; manage: boolean }) {
  const project = useProject();
  const { set, closePanel } = useAddress();
  const { data } = api.useQuery(
    "get",
    "/projects/{project_id}/differences",
    {
      params: {
        path: { project_id: project.id },
        query: { against: "gold", task_id: g?.task.id, limit: 60 },
      },
    },
    { enabled: !!g },
  );
  const remove = async (task: GoldTask) => {
    const lost = task.people.length
      ? `The labels of the ${plural(task.people.length, "person", "people")} who did it as a check are deleted. `
      : "";
    const sure = await confirm({
      title: `Stop using ${task.task.item_key} as a gold task?`,
      body: lost + whenNotGold(task.task),
      action: "Stop using it",
      danger: true,
    });
    if (!sure) return;
    try {
      await http.DELETE("/tasks/{task_id}/gold", { params: { path: { task_id: task.task.id } } });
      set({ gold: null });
      await refreshGold();
    } catch (error) {
      toastError(error);
    }
  };
  return (
    <Sheet
      open={!!g}
      onOpenChange={(open) => !open && closePanel({ gold: null })}
      title={g && <ItemName name={g.task.item_key} />}
      className="w-[min(38rem,100vw)]"
      actions={
        g && (
          <ButtonLink size="xs" icon={ArrowUpRight} to={`/tasks/${g.task.id}?show=${g.task.id}`}>
            Open
          </ButtonLink>
        )
      }
    >
      {g && (
        <>
          <Thumb
            item={{ ...g.task, modality: project.modality }}
            className="aspect-[2/1] w-full rounded-md"
          />
          <h3 className="mt-5 font-[620] text-heading">The known answer</h3>
          <div className="mt-1.5">
            <Known gold={g} most={12} />
          </div>
          {g.is_doubtful && (
            <p className="mt-3 rounded-md bg-need-soft px-4 py-3 text-body text-need-ink">
              Everybody said something else, so it is probably the answer that is wrong. Open the
              task to compare and correct it.
            </p>
          )}
          <h3 className="mt-7 font-[620] text-heading">What people said</h3>
          <ul className="-mx-2 mt-1 divide-y divide-line">
            {g.people.map((p) => {
              const example = data?.examples.find((e) => e.a.assignment_id === p.assignment_id);
              return (
                <li key={p.assignment_id} className="group relative px-2 py-3 hover:bg-hover">
                  <p className="flex items-center justify-between gap-3 text-body">
                    <Link
                      to={`/tasks/${g.task.id}?show=${g.task.id}&compare=${p.assignment_id}`}
                      className="min-w-0 font-[560] after:absolute after:inset-0"
                    >
                      <Person user={p.user} />
                    </Link>
                    <span className="num">{percent(p.score)}</span>
                  </p>
                  {example ? (
                    <Differences
                      of={example.differences}
                      names={[sideName(example.a, "Somebody"), "Answer"]}
                    />
                  ) : (
                    data &&
                    p.score < 1 && (
                      <p className="mt-1 text-ink-3 text-small">No difference worth a look</p>
                    )
                  )}
                </li>
              );
            })}
            {!g.people.length && (
              <li className="px-2 py-3 text-body text-ink-2">Nobody did this task yet.</li>
            )}
          </ul>
          {manage && (
            <TextButton className="mt-6 text-bad text-small" onClick={() => void remove(g)}>
              Stop using it as a gold task
            </TextButton>
          )}
        </>
      )}
    </Sheet>
  );
}
