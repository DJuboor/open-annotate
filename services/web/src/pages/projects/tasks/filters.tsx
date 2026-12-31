/** The filters of the task list, kept in the address so people can send a view to each other. */
import { useMemo } from "react";
import { api, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { momentsOf } from "@/lib/days";
import { percent } from "@/lib/format";
import { answersTo, markable, titlesOf } from "@/lib/labels";
import { useCanInProject, useProject } from "@/shell/project";
import {
  ClassName,
  daysFilter,
  type Filter,
  type Option,
  Person,
  Slider,
  STATE_NAMES,
  StateLabel,
  type TaskState,
  toggled,
} from "@/ui";
import { metadataFilters, tagFilters } from "../../datasets/Filters";
import { read } from "../../datasets/filter";
import { isRead } from "../../datasets/words";
import { useBatches } from "../overview/Batches";
import { usePeople } from "../people";

export type TaskFilter = Schemas["TaskFilter"];

const STATES = Object.keys(STATE_NAMES) as TaskState[];
/** Every name a filter has in the address. */
const NAMES =
  "q state assignee open unassigned batch class suggested misfits before answer returns agreement comments done finished gold tag without is range";
const CLEARED = Object.fromEntries(NAMES.split(" ").map((n) => [n, null]));

export function useTaskFilters() {
  const project = useProject();
  const manages = useCanInProject("project.manage");
  const address = useAddress();
  const { one, many, set } = address;
  const { data: facets } = api.useQuery(
    "get",
    "/projects/{project_id}/facets",
    { params: { path: { project_id: project.id } } },
    { staleTime: 60_000 },
  );
  const { data: batches } = useBatches(project.id);
  const { people } = usePeople(project.id);

  const states = many("state").filter((s): s is TaskState => s in STATE_NAMES);
  const share = Number(one("agreement") ?? Number.NaN);
  const agreement = share >= 0 && share <= 1 ? share : null;
  const returns = Number(one("returns")) || null;
  const finished = one("finished");
  const done = one("done");
  const { since, until } = useMemo(() => momentsOf(done), [done]);
  const [assignee, batch, classId] = [one("assignee"), one("batch"), one("class")];
  const answers = many("answer");
  const q = one("q") ?? "";
  const filter: TaskFilter = {
    q: q || null,
    tags: many("tag"),
    without_tags: many("without"),
    metadata: read(many("is")),
    numbers: read(many("range")),
    states,
    user_id: assignee,
    in_hands: one("open") === "1",
    unassigned: one("unassigned") === "1",
    batch_id: batch,
    class_id: classId,
    suggested_class_id: one("suggested"),
    misfits: one("misfits") === "1",
    before_schema_change: one("before") === "1",
    answers,
    min_returns: returns,
    max_agreement: agreement,
    has_open_comments: one("comments") === "open",
    has_unanswered_comments: one("comments") === "unanswered",
    finished_since: since,
    finished_until: until,
    finished_by_model: finished === "model" ? true : finished === "people" ? false : null,
    // Tasks with a known answer are no work, so they show only when somebody asks for them, or
    // when people write about them.
    is_gold: manages && one("comments") ? null : manages && one("gold") === "1",
  };

  const { classes = [], questions = [], relations = [] } = project.label_schema;
  /** Whether searching looks in more than names: in what the items say or what people wrote. */
  const hasText =
    isRead(project.modality) ||
    questions.some((x) => x.type === "text" || x.explain) ||
    classes.some(
      (c) =>
        c.attributes?.some((a) => a.type === "text") ||
        (c.kinds?.includes("segment") && project.modality !== "series"),
    );
  const titles = titlesOf(project.label_schema);
  const labels = [
    ...markable(project.label_schema).map((c) => ({ value: c.id, text: c.name, color: c.color })),
    ...relations.map((r) => ({ value: r.id, text: r.name, color: r.color })),
    ...questions.map((x) => ({ value: x.id, text: titles.get(x.id)!, color: null })),
  ].map((l) => ({
    ...l,
    label: l.color ? <ClassName name={l.text} color={l.color} /> : l.text,
  }));
  /** The final answer to a question. Several of these can be combined. */
  const pickAnswer = (question: Schemas["Question"]): Filter[] => {
    const options = answersTo(question).map(({ value, name }) => ({
      value: `${question.id}:${value}`,
      text: name,
    }));
    if (!options.length) return [];
    const isIts = (answer: string) => answer.startsWith(`${question.id}:`);
    const chosen = answers.find(isIts) ?? null;
    const become = (...chosen: string[]) =>
      set({ answer: (now) => [...now.filter((a) => !isIts(a)), ...chosen] });
    return [
      {
        id: `answer:${question.id}`,
        name: titles.get(question.id)!,
        value: nameOf(options, chosen),
        onClear: () => become(),
        choices: { options, chosen: chosen ? [chosen] : [], onPick: become },
      },
    ];
  };
  const worked = people.filter((p) => p.can("task.annotate") || p.user.id === assignee);
  const nameOf = (options: { value: string; text: string }[], value: string | null) =>
    value && (options.find((o) => o.value === value)?.text ?? "Unknown");

  /** A filter with one answer, chosen from a list. */
  const pick = (id: string, name: string, options: Option[], also?: string): Filter => ({
    id,
    name,
    also,
    value: nameOf(options, one(id)),
    onClear: () => set({ [id]: null }),
    choices: { options, chosen: many(id), onPick: (v) => set({ [id]: v }) },
  });

  const filters: Filter[] = [
    {
      id: "state",
      name: "State",
      also: "status, progress",
      value: states.length ? states.map((s) => STATE_NAMES[s]).join(", ") : null,
      onClear: () => set({ state: null }),
      choices: {
        options: STATES.map((s) => ({
          value: s,
          text: STATE_NAMES[s],
          label: <StateLabel state={s} />,
        })),
        chosen: states,
        many: true,
        onPick: (s) => set({ state: (now) => toggled(now, s) }),
      },
    },
    pick(
      "assignee",
      "Worked on by",
      worked.map((p) => ({
        value: p.user.id,
        text: `${p.user.name}`,
        label: <Person user={p.user} />,
      })),
      "person, labeler, annotator, assignee, finished by",
    ),
    pick("open", "In progress", [{ value: "1", text: "Somebody has it open" }]),
    pick(
      "unassigned",
      "Not started",
      [{ value: "1", text: "Nobody has worked on it" }],
      "assigned",
    ),
    pick(
      "batch",
      "Batch",
      (batches ?? []).map((b) => ({ value: b.id, text: b.name })),
    ),
    pick("class", "Has a label", labels, "class, object"),
    ...(project.has_suggestions || one("suggested")
      ? [pick("suggested", "Suggested", labels)]
      : []),
    pick("misfits", "Old labels", [{ value: "1", text: "Has some that no longer fit" }]),
    pick("before", "Finished before", [{ value: "1", text: "The label schema changed" }]),
    ...questions.flatMap(pickAnswer),
    pick(
      "returns",
      "Sent back",
      [
        { value: "1", text: "At least once" },
        { value: "2", text: "At least twice" },
        { value: "3", text: "At least three times" },
      ],
      "returned, rejected",
    ),
    {
      id: "agreement",
      name: "Agreement",
      also: "disagreement, consensus",
      value: agreement === null ? null : `${percent(agreement)} or less`,
      onClear: () => set({ agreement: null }),
      edit: () => (
        <div className="p-3">
          <p className="num mb-2 text-small">{percent(agreement ?? 1)} or less</p>
          <Slider
            aria-label="Agreement at most, in percent"
            min={0}
            max={100}
            step={5}
            value={Math.round((agreement ?? 1) * 100)}
            onChange={(v) => set({ agreement: v === 100 ? null : String(v / 100) })}
          />
          <p className="mt-2 text-caption text-ink-3">
            Only tasks that several people labeled have one.
          </p>
        </div>
      ),
    },
    pick("comments", "Comments", [
      { value: "unanswered", text: "Without an answer" },
      { value: "open", text: "Not resolved" },
    ]),
    daysFilter(
      { id: "done", name: "Finished", also: "when, date, day, last week, month, completed" },
      done,
      (done) => set({ done }),
    ),
    pick("finished", "Finished by a model", [
      { value: "model", text: "Yes, without a person" },
      { value: "people", text: "No, by people" },
    ]),
  ];
  if (manages)
    filters.push(pick("gold", "Known answers", [{ value: "1", text: "Only these" }], "gold"));
  if (facets?.tags.length || one("tag") || one("without"))
    filters.push(...tagFilters(facets, address));
  filters.push(...metadataFilters(facets, address));

  return {
    filter,
    filters,
    q,
    hasText,
    setQuery: (q: string) => set({ q }),
    clear: () => set(CLEARED),
    isFiltered: !!q || filters.some((f) => f.value !== null),
    people,
    batches: batches ?? [],
  };
}
