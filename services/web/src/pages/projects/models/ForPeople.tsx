/** Whether people start from what a model said, and how many items stay without it to measure it. */
import { api, refresh } from "@/api/client";
import { useProject } from "@/shell/project";
import { Panel, Section, Select, Setting, Switch, toastError } from "@/ui";
import { isShownToPeople } from "./words";

const SHARES = [0, 5, 10, 20, 50];

export function ForPeople() {
  const project = useProject();
  const kept = project.workflow.blind_percent ?? 0;
  const save = api.useMutation("patch", "/projects/{project_id}", {
    onSuccess: () => refresh("/projects/{project_id}", "/projects/{project_id}/first-pass"),
    onError: toastError,
  });
  const put = (blind_percent: number) =>
    save.mutate({
      params: { path: { project_id: project.id } },
      body: { workflow: { ...project.workflow, blind_percent } },
    });
  const isShown = isShownToPeople(project);
  return (
    <Section title="While people label">
      <Panel>
        <Setting
          title="Show people what the model said"
          description={
            isShown
              ? "This is about all suggestions, also those of an assistant or a file. It is faster, but people tend to agree with what is there, so these items do not count when the model is measured."
              : "Off for all suggestions, also those of an assistant or a file. Every item that people finish shows how good the model is."
          }
        >
          <Switch
            aria-label="Show people what the model said"
            checked={isShown}
            disabled={save.isPending}
            onChange={(on) => put(on ? 5 : 100)}
          />
        </Setting>
        {isShown && (
          <Setting
            title="Keep some items without it"
            description="People do not know which these are. They show whether the model is still as good as you measured."
          >
            <Select
              aria-label="Items without the model’s answers"
              className="w-32"
              value={String(kept)}
              disabled={save.isPending}
              onChange={(v) => put(Number(v))}
              options={[...new Set([...SHARES, kept])]
                .sort((a, b) => a - b)
                .map((s) => ({ value: String(s), label: s ? `${s} of 100` : "None" }))}
            />
          </Setting>
        )}
      </Panel>
    </Section>
  );
}
