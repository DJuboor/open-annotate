/** What a project is called and how people should label, then archiving and deleting it. */
import { useState } from "react";
import { useNavigate } from "react-router";
import { ApiError, api, type Schemas } from "@/api/client";
import { count, plural } from "@/lib/format";
import { useLeaving } from "@/lib/leave";
import { useCan } from "@/shell/me";
import { useProject } from "@/shell/project";
import {
  Button,
  ButtonLink,
  Checkbox,
  confirm,
  Field,
  Input,
  Panel,
  SaveBar,
  Setting,
  Textarea,
  toast,
  toastError,
} from "@/ui";
import { aboutSamples, useDeleteProjects } from "../deleting";
import { useSaveProject } from "./save";
import { Writing } from "./Writing";

export default function General() {
  const project = useProject();
  const saved = {
    name: project.name,
    description: project.description ?? "",
    instructions: project.instructions,
  };
  const [text, setText] = useState(saved);
  const save = useSaveProject();
  const dirty = (Object.keys(saved) as (keyof typeof saved)[]).some((k) => text[k] !== saved[k]);
  useLeaving(dirty ? "What you changed here is not saved." : null);
  const failed = save.error instanceof ApiError ? save.error : null;
  const write = (change: Partial<typeof saved>) => setText({ ...text, ...change });
  const store = () =>
    save.mutate(
      {
        params: { path: { project_id: project.id } },
        body: {
          name: text.name.trim(),
          description: text.description.trim() || null,
          instructions: text.instructions.trim(),
        },
      },
      {
        onSuccess: (p) => {
          setText({
            name: p.name,
            description: p.description ?? "",
            instructions: p.instructions,
          });
          toast("Saved");
        },
      },
    );
  return (
    <>
      <form
        className="space-y-5"
        onSubmit={(e) => {
          e.preventDefault();
          if (dirty) store();
        }}
      >
        <div className="grid gap-x-8 gap-y-5 lg:grid-cols-2">
          <Field label="Name" error={failed?.field("name")}>
            <Input value={text.name} onChange={(e) => write({ name: e.target.value })} />
          </Field>
          <Field label="Description" optional error={failed?.field("description")}>
            <Textarea
              rows={1}
              value={text.description}
              onChange={(e) => write({ description: e.target.value })}
            />
          </Field>
        </div>
        <Writing value={text.instructions} onChange={(instructions) => write({ instructions })} />
        <SaveBar
          show={dirty}
          saving={save.isPending}
          error={
            failed && !failed.field("name") && !failed.field("description")
              ? failed.message
              : save.error && !failed
                ? "Not saved. Check the connection and try again"
                : null
          }
          onDiscard={() => {
            setText(saved);
            save.reset();
          }}
        />
      </form>
      <Ending />
    </>
  );
}

function Ending() {
  const project = useProject();
  const go = useNavigate();
  const save = useSaveProject();
  const archived = !!project.archived_at;
  const { total, done } = project.progress;
  const { data: gold } = api.useQuery("post", "/projects/{project_id}/tasks/count", {
    params: { path: { project_id: project.id } },
    body: { filter: { is_gold: true } },
  });
  const { data: datasets = [] } = api.useQuery("get", "/projects/{project_id}/own-datasets", {
    params: { path: { project_id: project.id } },
  });
  const remove = useDeleteProjects();
  const canAudit = useCan("audit.read");
  return (
    <Panel className="mt-14">
      {canAudit && (
        <Setting
          title="What changed here"
          description="Who changed the settings, the people and the work of this project, and when."
        >
          <ButtonLink to={`/settings/audit?project=${project.id}`}>Open the audit log</ButtonLink>
        </Setting>
      )}
      <Setting
        title={archived ? "This project is archived" : "Archive this project"}
        description={
          archived
            ? "It gives out no tasks. Its labels can still be looked at and exported."
            : "It gives out no more tasks and leaves the list of projects. Labels stay, can be exported, and you can bring it back at any time."
        }
      >
        <Button
          loading={save.isPending}
          onClick={() =>
            save.mutate(
              { params: { path: { project_id: project.id } }, body: { archived: !archived } },
              {
                onSuccess: () => toast(archived ? "The project is active again" : "Archived"),
                onError: toastError,
              },
            )
          }
        >
          {archived ? "Bring back" : "Archive"}
        </Button>
      </Setting>
      <Setting
        title="Delete this project"
        description={
          project.is_sample
            ? "This sample goes with its data and its label schema."
            : "Its tasks, everything people labeled and its exports go with it, for good. The data stays in its datasets, unless you choose otherwise."
        }
      >
        <Button
          variant="danger"
          loading={remove.isPending}
          onClick={async () => {
            const { name } = project;
            const leave = () => {
              go("/projects");
              toast(`Deleted ${name}`);
            };
            if (project.is_sample) {
              if (await confirm(aboutSamples([project])))
                remove.mutate({ projects: [project] }, { onSuccess: leave });
              return;
            }
            let along = false;
            const known = gold?.gold ? ` and ${plural(gold.gold, "task")} with a known answer` : "";
            const yes = await confirm({
              title: `Delete ${project.name}?`,
              body: (
                <>
                  {plural(total, "task")}
                  {known} are deleted with all labels, comments, history and exports. {count(done)}{" "}
                  of them are done. This cannot be undone. Export and download the labels first if
                  you may need them.
                  {datasets.length > 0 && (
                    <DataToo
                      datasets={datasets}
                      onChange={(on) => {
                        along = on;
                      }}
                    />
                  )}
                </>
              ),
              action: "Delete project",
              danger: true,
              typed: project.name,
            });
            if (yes) remove.mutate({ projects: [project], along }, { onSuccess: leave });
          }}
        >
          Delete
        </Button>
      </Setting>
    </Panel>
  );
}

/** Offers to delete the data along, which stays unless somebody ticks it. */
function DataToo({
  datasets,
  onChange,
}: {
  datasets: Schemas["DatasetOfProject"][];
  onChange: (on: boolean) => void;
}) {
  const [on, setOn] = useState(false);
  const total = plural(
    datasets.reduce((sum, d) => sum + d.item_count, 0),
    "item",
  );
  return (
    <span className="mt-4 block text-ink">
      <Checkbox
        checked={on}
        onChange={(next) => {
          setOn(next);
          onChange(next);
        }}
        hint="No other project uses it."
      >
        {datasets.length === 1
          ? `Also delete the dataset “${datasets[0]!.name}” with its ${total}`
          : `Also delete the ${count(datasets.length)} datasets of this project with their ${total}`}
      </Checkbox>
    </span>
  );
}
