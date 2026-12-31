/** People who labeled elsewhere and are only a name here, and saying which member one of them is. */
import { useState } from "react";
import { api, queries, type Schemas } from "@/api/client";
import { plural } from "@/lib/format";
import { useProject } from "@/shell/project";
import { Avatar, Button, Dialog, OptionList, Section, toast, toastError } from "@/ui";
import { useMembers } from "../import/Who";
import { usePeople } from "../people";
import { useFew } from "../quality/shared";

type Name = Schemas["NameOut"];

export function Names() {
  const project = useProject();
  const { data = [] } = api.useQuery("get", "/projects/{project_id}/names", {
    params: { path: { project_id: project.id } },
  });
  const { few, more } = useFew(data, 8);
  const [asked, setAsked] = useState<Name | null>(null);
  if (!data.length) return null;
  return (
    <Section
      title="Names from imported labels"
      description="They labeled for this project in another tool, and nobody said yet which members they are. When somebody joins with the address that is a name here, that happens by itself."
    >
      <ul className="divide-y divide-line">
        {few.map((name) => (
          <li key={name.id} className="flex min-h-16 flex-wrap items-center gap-x-4 gap-y-2 py-2.5">
            <Avatar name={name.name} size="lg" isOnlyName />
            <span className="min-w-0 flex-1">
              <span className="block truncate font-[580] text-body" title={name.name}>
                {name.name}
              </span>
              <span className="num block text-ink-3 text-small">{plural(name.tasks, "task")}</span>
            </span>
            <Button aria-label={`${name.name} is a member…`} onClick={() => setAsked(name)}>
              This is a member…
            </Button>
          </li>
        ))}
      </ul>
      {more}
      {asked && <Ask name={asked} projectId={project.id} onClose={() => setAsked(null)} />}
    </Section>
  );
}

function Ask({ name, projectId, onClose }: { name: Name; projectId: string; onClose: () => void }) {
  const members = useMembers();
  const { people } = usePeople();
  const [chosen, setChosen] = useState<string | null>(null);
  const put = api.useMutation("put", "/projects/{project_id}/names/{name_id}", {
    onSuccess: ({ tasks, left }) => {
      const who = people.find((p) => p.user.id === chosen)?.user.name;
      const stay = `The labels of ${name.name} stay for ${plural(left, "task")} that ${who} labeled too`;
      toast(`${plural(tasks, "task")} of ${name.name} moved to ${who}${left ? `. ${stay}` : ""}`);
      onClose();
      // Names are on most pages of a project.
      void queries.invalidateQueries();
    },
    onError: toastError,
  });
  return (
    <Dialog
      open
      size="md"
      onOpenChange={(open) => !open && onClose()}
      title={`Who is ${name.name}?`}
      description="Everything under this name becomes theirs, in all projects and in later files, and they are added to this project. This cannot be undone."
      onSubmit={() =>
        chosen &&
        put.mutate({
          params: { path: { project_id: projectId, name_id: name.id } },
          body: { user_id: chosen },
        })
      }
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" loading={put.isPending} disabled={!chosen}>
            Give them the labels
          </Button>
        </>
      }
    >
      <OptionList
        className="h-80 rounded-md border"
        placeholder="Search people"
        chosen={new Set(chosen ? [chosen] : [])}
        onPick={setChosen}
        options={members}
      />
    </Dialog>
  );
}
