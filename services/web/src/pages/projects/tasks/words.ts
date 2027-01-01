/** What happened to tasks, what people said about them and what a change does, in words. */
import type { Schemas } from "@/api/client";
import { count, duration, plural } from "@/lib/format";
import { comparedInWords, rubricInWords } from "@/lib/labels";

type HistoryEvent = Schemas["HistoryEvent"];
type LabelSet = Schemas["LabelSet"];
type Annotation = Schemas["AnnotationOut"];
type Schema = Schemas["LabelSchema"];
type Question = Schemas["Question"];
type Action = Schemas["TasksEdit"]["action"];

const DID: Record<string, string> = {
  accept: "accepted it",
  return: "sent it back",
  skip: "skipped it",
  set_aside: "skipped it for everybody",
  reopen: "opened it again",
  take_back: "took it back to go on",
  send_to_review: "sent it to a reviewer",
  accept_model: "let the answers of a model stand",
  accept_objects: "finished it without opening it, after objects were checked one by one",
  label_area: "labeled it together with others",
  suggest_area: "suggested labels for it, together with others",
  import: "labeled it elsewhere",
  bring_in: "brought in its labels", // without saying whose they are
  replace: "had said something else before a corrected import",
};

/** What the server writes down where somebody gave many tasks one answer. */
const BY_AREA = "Labeled by area";
/** And where everybody's answers together were used. */
const BY_EVERYBODY = "From everybody's answers";
/** And where a manager opened a task again without saying what needs to change. */
const REOPENED = "Reopened";

export interface Told {
  id: string;
  text: string;
  comment: string | null;
  at: string;
}

/**
 * The history as sentences, oldest first. Sending back the labels of several people is one event
 * for each of them, which reads as one.
 */
export function history(events: HistoryEvent[], sets: LabelSet[]): Told[] {
  const lastSubmit = new Map(
    events.filter((e) => e.action === "submit").map((e) => [e.user?.id, e.id]),
  );
  const told: (Told & { key: string })[] = [];
  for (const e of events) {
    const who = e.user?.name ?? "Somebody who has left";
    let text = `${who} ${DID[e.action] ?? e.action.replaceAll("_", " ")}`;
    if (e.action === "accept" && e.comment === BY_AREA)
      text = `${who} corrected it together with others`;
    if (e.action === "accept" && e.comment === BY_EVERYBODY)
      text = `${who} decided it from everybody's answers`;
    if (e.action === "ask_more") text = "More people were asked, because the first ones disagreed";
    if (e.action === "submit") {
      // Only the labels that are there now can be counted. Earlier ones have changed since.
      const now = sets.find(
        (s) => s.user?.id === e.user?.id && s.stage === "annotate" && s.state === "submitted",
      );
      const n = now && lastSubmit.get(e.user?.id) === e.id ? now.annotations.length : null;
      text = `${who} submitted ${n === null ? "labels" : plural(n, "label")}`;
      if (e.active_ms) text += ` after ${duration(e.active_ms)}`;
    }
    const comment = [REOPENED, BY_AREA, BY_EVERYBODY].includes(e.comment ?? "") ? null : e.comment;
    const key = `${e.action} ${e.user?.id} ${e.round} ${comment}`;
    if (e.action !== "submit" && told.at(-1)?.key === key) continue;
    told.push({ id: e.id, text, comment, at: e.created_at, key });
  }
  return told.map(({ key: _, ...t }) => t);
}

/** An answer the way the question puts it. */
export function answerText(question: Question | undefined, value: unknown): string {
  if (value == null || value === "") return "No answer";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (question?.type === "rubric") return rubricInWords(value);
  if (question?.type === "preference" && typeof value === "number")
    return comparedInWords(question, value);
  if (question?.type === "ranking" && Array.isArray(value))
    return value.map((tie) => [tie].flat().join(" = ")).join(", then ");
  const name = (id: unknown) => question?.options?.find((o) => o.id === id)?.name ?? String(id);
  return Array.isArray(value) ? value.map(name).join(", ") || "None" : name(value);
}

export interface Summary {
  marks: { id: string; name: string; color: string | null; count: number }[];
  answers: { id: string; title: string; text: string }[];
}

/** How often each class was marked, and what was answered. */
export function summarize(annotations: Annotation[], schema: Schema): Summary {
  const things = [...(schema.classes ?? []), ...(schema.relations ?? [])];
  const marks = new Map<string, number>();
  const answers = new Map<string, Map<string, number>>();
  for (const a of annotations) {
    if (a.kind !== "answer") {
      marks.set(a.class_id, (marks.get(a.class_id) ?? 0) + 1);
      continue;
    }
    const question = schema.questions?.find((q) => q.id === a.class_id);
    const given = answers.get(a.class_id) ?? new Map<string, number>();
    const text = answerText(question, a.data.value);
    answers.set(a.class_id, given.set(text, (given.get(text) ?? 0) + 1));
  }
  const order = (id: string, list: { id: string }[]) => {
    const i = list.findIndex((x) => x.id === id);
    return i < 0 ? list.length : i;
  };
  return {
    marks: [...marks]
      .sort(([a], [b]) => order(a, things) - order(b, things))
      .map(([id, n]) => {
        const thing = things.find((t) => t.id === id);
        return { id, name: thing?.name ?? id, color: thing?.color ?? null, count: n };
      }),
    answers: [...answers]
      .sort(([a], [b]) => order(a, schema.questions ?? []) - order(b, schema.questions ?? []))
      .map(([id, given]) => ({
        id,
        title: schema.questions?.find((q) => q.id === id)?.title ?? id,
        text: [...given]
          .sort((a, b) => b[1] - a[1])
          .map(([text, n]) => (n > 1 ? `${text} (${count(n)})` : text))
          .join(", "),
      })),
  };
}

/** What happened, in the words of what was asked. */
const DONE: Record<Action, (tasks: string) => string> = {
  assign: (t) => `Assigned ${t}`,
  unassign: (t) => `Took back ${t}`,
  give: (t) => `Gave ${t} to somebody else`,
  prioritize: (t) => `Changed the priority of ${t}`,
  reopen: (t) => `Opened ${t} again`,
  send_to_review: (t) => `Sent ${t} to review`,
  accept: (t) => `Accepted ${t}`,
  return: (t) => `Sent ${t} back`,
  skip: (t) => `Skipped ${t}`,
  move: (t) => `Moved ${t}`,
  make_gold: (t) => `People are measured with ${t} from now on`,
  decide_again: (t) => `Asked more people about ${t}`,
  remove: (t) => `Removed ${t}`,
};

/** Words for one and for several tasks. */
type Few = [one: string, several: string];
type Why = Record<"todo" | "review" | "done" | "skipped" | "gold", Few>;

/** Why a task stays as it is, by what it is, where nothing else is said below. */
const LEFT: Why = {
  todo: ["is still to label", "are still to label"],
  review: ["waits for a review", "wait for a review"],
  done: ["is finished already", "are finished already"],
  skipped: ["was skipped", "were skipped"],
  gold: ["has a known answer", "have a known answer"],
};
const NO_PLACE: Few = ["had no free place for these people", "had no free place for these people"];
const NOT_GIVEN: Few = [
  "went back to the queue, because these people cannot do it",
  "went back to the queue, because these people cannot do them",
];
const UNFINISHED: Few = ["is not finished yet", "are not finished yet"];
const LEFT_BY: Partial<Record<Action, Partial<Why>>> = {
  assign: { todo: NO_PLACE, review: NO_PLACE },
  unassign: {
    todo: ["has nothing open to take back", "have nothing open to take back"],
    review: [
      "waits for a review and keeps its labels. Send it back to have them changed",
      "wait for a review and keep their labels. Send them back to change them",
    ],
    done: [
      "is submitted already and keeps its labels. Open it again to change them",
      "are submitted already and keep their labels. Open them again to change them",
    ],
  },
  give: { todo: NOT_GIVEN, review: NOT_GIVEN },
  reopen: {
    todo: ["is open already", "are open already"],
    review: [
      "waits for a review. Send it back to have it changed",
      "wait for a review. Send them back to have them changed",
    ],
  },
  send_to_review: { review: ["is in review already", "are in review already"] },
  return: { review: ["has no labels of this person", "have no labels of this person"] },
  skip: { skipped: ["was skipped already", "were skipped already"] },
  make_gold: {
    todo: UNFINISHED,
    review: UNFINISHED,
    done: ["has no label that could be the answer", "have no labels that could be the answer"],
    gold: ["has a known answer already", "have a known answer already"],
  },
  decide_again: { review: ["still waits for a reviewer", "still wait for a reviewer"] },
};

/** The result, and why some of the chosen tasks are as they were. */
export function said(action: Action, changed: number, left: Record<string, number>): string {
  const all = DONE[action](plural(changed, "task"));
  const total = Object.values(left).reduce((a, b) => a + b, 0);
  if (!total) return all;
  const tell = (n: number, [one, several]: Few) => `${count(n)} ${n === 1 ? one : several}.`;
  if (action === "move")
    return `${all}. ${tell(total, ["was in this batch already", "were in this batch already"])}`;
  const why = Object.entries(left).map(([state, n]) =>
    tell(n, LEFT_BY[action]?.[state as keyof Why] ?? LEFT[state as keyof Why]),
  );
  return [`${all}.`, ...why].join(" ");
}

/**
 * What opening finished and skipped tasks again does with the labels on them.
 *
 * @param short Finished ones that fewer people labeled than the project asks by now.
 */
export function whenReopened(
  done: number,
  skipped: number,
  labelsPerItem: number,
  short: number,
): string {
  const goesOn =
    labelsPerItem > 1
      ? "somebody else starts from nothing"
      : "somebody else goes on from their labels";
  const some = `${count(short)} of them ${short === 1 ? "goes" : "go"}`;
  return [
    short > 0 &&
      `${short === done ? "They go" : some} to more people, until ${count(labelsPerItem)} have labeled each. What others submitted stays as it is.`,
    done > short &&
      `${short ? "Of the rest, the" : "The"} people who labeled them get their own labels back to correct, without what a reviewer changed. Where somebody is no longer in the project, ${goesOn}. To keep the final labels and have them corrected, choose Send to review instead.`,
    skipped && "Skipped tasks go to anybody.",
  ]
    .filter(Boolean)
    .join(" ");
}

/** What skipping open tasks does with the work on them. */
export function whenSkipped(total: number, inReview: number): string {
  const them = total === 1 ? "it" : "them";
  const kept = inReview
    ? "What people labeled so far is kept, but a review that somebody has begun is not."
    : "What people labeled so far is kept.";
  return `Nobody gets ${them} any more. ${kept} You can open ${them} again later.`;
}

/** What becomes of a gold task that people are no longer compared with. */
export const whenNotGold = (task: Pick<Schemas["TaskRow"], "completed_at">): string =>
  task.completed_at
    ? "Its earlier final labels count again, and the task is done."
    : "It becomes a normal task that is still to label.";

/** How the tasks fall on the people. A task for several people goes to as many of them. */
export function shares(tasks: number, places: number, people: number): string {
  const each = Math.min(places, people);
  const share = (tasks * each) / people;
  const several = each > 1 ? ` Each task goes to ${count(Math.round(each))} of them.` : "";
  if (people === 1) return `${plural(tasks, "task")} for one person.`;
  if (share < 1) return `${plural(tasks, "task")} for ${count(people)} people. Some get none.`;
  const about = Number.isInteger(share)
    ? count(share)
    : `${count(Math.floor(share))} or ${count(Math.ceil(share))}`;
  return `${Number.isInteger(each) ? "" : "About "}${about} ${share === 1 ? "task" : "tasks"} for each of ${count(people)} people.${several}`;
}
