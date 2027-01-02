/**
 * How items become finished labels. Everything here applies at once, so each setting says what it
 * does to tasks that are open already.
 */
import { Link } from "react-router";
import { api } from "@/api/client";
import { plural } from "@/lib/format";
import { useProject } from "@/shell/project";
import { MultiCombobox, Panel, Section, Select, Setting, Switch, toast, toastError } from "@/ui";
import { Amount, tasksAt } from "../parts";
import { type Workflow, wayInWords, workflowOf } from "../workflow";
import { useSaveProject } from "./save";
import { TheWay } from "./Way";

const TIMES = [15, 30, 60, 120, 240, 480, 1440, 4320, 10_080];

function time(minutes: number): string {
  if (minutes % 1440 === 0) return plural(minutes / 1440, "day");
  if (minutes % 60 === 0) return plural(minutes / 60, "hour");
  return plural(minutes, "minute");
}

export default function Work() {
  const project = useProject();
  const now = workflowOf(project);
  const save = useSaveProject();
  const { data: known } = api.useQuery("post", "/projects/{project_id}/tasks/count", {
    params: { path: { project_id: project.id } },
    body: { filter: { is_gold: true } },
  });
  const { data: fields } = api.useQuery("get", "/projects/{project_id}/fields", {
    params: { path: { project_id: project.id } },
  });
  const { todo } = project.progress;

  const apply = (workflow: Workflow, said: string, undo?: () => void) =>
    save.mutate(
      { params: { path: { project_id: project.id } }, body: { workflow } },
      {
        onSuccess: () => toast(said, undo && { label: "Undo", run: undo }),
        onError: toastError,
      },
    );
  const change = (part: Partial<Workflow>, said = "Saved") =>
    apply({ ...now, ...part }, said, () => apply(now, "Changed back"));

  // What was just chosen is drawn before the server has answered.
  const shown = (save.isPending && save.variables.body.workflow) || project.workflow;
  const flow = workflowOf({ workflow: shown });
  return (
    <>
      <p className="mb-6 max-w-[66ch] text-pretty text-reading">
        {wayInWords(flow, project.modality)}
      </p>
      <TheWay flow={flow} onChange={change} />
      {project.progress.total > 0 && (
        <p className="mt-5 max-w-[76ch] text-pretty text-ink-3 text-small">
          {todo > 0 &&
            !flow.talk &&
            `Another number of people also changes the ${plural(todo, "open task")}, and labels that people made or have open there are kept. `}
          What goes to a reviewer, and who is asked before, changes for work submitted from now on.
          Tasks that wait for a reviewer still do, and finished tasks stay finished.
        </p>
      )}
      <Section title="While people work">
        <Panel>
          <Setting
            title="Time until others get a task"
            about="A task that somebody opened and left goes back to everybody after this. What they labeled is kept for them."
          >
            <Select
              aria-label="Time until others get a task"
              className="w-36"
              value={String(now.lease_minutes)}
              onChange={(v) => change({ lease_minutes: Number(v) })}
              options={[...new Set([...TIMES, now.lease_minutes])]
                .sort((a, b) => a - b)
                .map((n) => ({ value: String(n), label: time(n) }))}
            />
          </Setting>
          <Setting
            title="Skipping"
            about="People can skip a task and say why. Without it, they can only label a task or leave it."
          >
            <Switch
              aria-label="Skipping"
              checked={now.allow_skip}
              onChange={(allow_skip) => change({ allow_skip })}
            />
          </Setting>
          <Setting
            title="Shown beside the item"
            about="Metadata that people see while they label. They see nothing else of it, because it could tell them the answer."
          >
            <MultiCombobox
              aria-label="Shown beside the item"
              className="w-52"
              placeholder="Nothing"
              empty={fields ? "The items have no metadata" : "Loading"}
              value={now.shown_fields}
              onChange={(shown_fields) => change({ shown_fields })}
              options={[...new Set([...now.shown_fields, ...(fields ?? [])])].map((name) => ({
                value: name,
                text: name,
              }))}
            />
          </Setting>
          <Setting
            title="Hide names from reviewers"
            about="They do not see who made the labels. It applies at once."
          >
            <Switch
              aria-label="Hide names from reviewers"
              checked={now.blind_review}
              onChange={(blind_review) => change({ blind_review })}
            />
          </Setting>
        </Panel>
      </Section>
      {!flow.talk && (
        <Section title="To see how good the labels are">
          <Panel>
            <Setting
              title="Measure people with known answers"
              about="This share of what each person gets has a known answer. They cannot tell which."
              note={
                known?.gold === 0 ? (
                  <Link
                    className="underline underline-offset-3"
                    to={tasksAt(project.id, { state: "done" })}
                  >
                    None yet. Choose some
                  </Link>
                ) : (
                  known && (
                    <Link
                      className="underline underline-offset-3"
                      to={tasksAt(project.id, { gold: "1" })}
                    >
                      {plural(known.gold, "gold task")}
                    </Link>
                  )
                )
              }
            >
              <Amount
                aria-label="Share with a known answer, in percent"
                min={0}
                max={100}
                value={now.gold_percent}
                unit="%"
                onChange={(gold_percent) => change({ gold_percent })}
              />
            </Setting>
            <Setting
              title="Label without suggestions"
              about="On this share, nobody sees what a model suggested. That shows how good the model is, and whether people only agree with it."
            >
              <Amount
                aria-label="Share labeled without suggestions, in percent"
                min={0}
                max={100}
                value={now.blind_percent}
                unit="%"
                onChange={(blind_percent) => change({ blind_percent })}
              />
            </Setting>
          </Panel>
        </Section>
      )}
    </>
  );
}
