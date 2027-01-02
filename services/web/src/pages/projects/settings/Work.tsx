/** How items become finished labels. Everything here applies at once. */
import { Link } from "react-router";
import { api } from "@/api/client";
import { plural } from "@/lib/format";
import { useProject } from "@/shell/project";
import { MultiCombobox, Panel, Section, Select, Setting, Switch, toast, toastError } from "@/ui";
import { Amount, tasksAt } from "../parts";
import { type Workflow, workflowOf } from "../workflow";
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
      <TheWay flow={flow} onChange={change} />
      <Section title="Tasks">
        <Panel>
          <Setting
            title="Time limit"
            about="After this, others get a task that somebody opened and left. What was labeled is kept."
          >
            <Select
              aria-label="Time limit"
              className="w-36"
              value={String(now.lease_minutes)}
              onChange={(v) => change({ lease_minutes: Number(v) })}
              options={[...new Set([...TIMES, now.lease_minutes])]
                .sort((a, b) => a - b)
                .map((n) => ({ value: String(n), label: time(n) }))}
            />
          </Setting>
          <Setting title="Skipping" about="People can skip a task and say why.">
            <Switch
              aria-label="Skipping"
              checked={now.allow_skip}
              onChange={(allow_skip) => change({ allow_skip })}
            />
          </Setting>
          <Setting
            title="Visible metadata"
            about="People see these fields while they label. The others stay hidden, because they could tell the answer."
          >
            <MultiCombobox
              aria-label="Visible metadata"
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
          <Setting title="Blind review" about="Reviewers do not see who made the labels.">
            <Switch
              aria-label="Blind review"
              checked={now.blind_review}
              onChange={(blind_review) => change({ blind_review })}
            />
          </Setting>
        </Panel>
      </Section>
      {!flow.talk && (
        <Section title="Quality">
          <Panel>
            <Setting
              title="Gold tasks"
              about="Share of each person’s tasks with a known answer. They cannot tell which."
              note={
                known?.gold === 0 ? (
                  <Link
                    className="underline underline-offset-3"
                    to={tasksAt(project.id, { state: "done" })}
                  >
                    Choose some
                  </Link>
                ) : (
                  known && (
                    <Link
                      className="underline underline-offset-3"
                      to={tasksAt(project.id, { gold: "1" })}
                    >
                      {plural(known.gold, "task")}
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
              title="Without suggestions"
              about="On this share nobody sees what a model suggested, which shows how good the model is."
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
