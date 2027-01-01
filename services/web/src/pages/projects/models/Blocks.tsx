/** What the blocks that a model finds on pages become here. Guessed by their names, until somebody decides. */
import { api, refresh } from "@/api/client";
import { plural } from "@/lib/format";
import { useProject } from "@/shell/project";
import { Button, Section, Select, toastError } from "@/ui";

const NOTHING = "-"; // no class is called that

export function Blocks() {
  const project = useProject();
  const { data: blocks } = api.useQuery(
    "get",
    "/projects/{project_id}/blocks",
    { params: { path: { project_id: project.id } } },
    { enabled: project.modality === "document" },
  );
  const save = api.useMutation("patch", "/projects/{project_id}", {
    onSuccess: () => refresh("/projects/{project_id}", "/projects/{project_id}/blocks"),
    onError: toastError,
  });
  if (!blocks?.length) return null;
  // Whoever changes one has seen the others, so all of them are decided then.
  const keep = (id?: string, class_id?: string | null) =>
    save.mutate({
      params: { path: { project_id: project.id } },
      body: {
        workflow: {
          ...project.workflow,
          blocks: Object.fromEntries(
            blocks.map((b) => [b.id, b.id === id ? (class_id ?? null) : b.class_id]),
          ),
        },
      },
    });
  const guessed = blocks.filter((b) => b.is_guess);
  const left = blocks.filter((b) => b.class_id === null).length;
  // What the model calls a table can also be one with rows and columns.
  const classesFor = (block: string) =>
    project.label_schema.classes?.filter((c) =>
      c.kinds.some((k) => k === "bbox" || k === "polygon" || (k === "table" && block === "table")),
    ) ?? [];
  return (
    <Section
      title="What is found on pages"
      description={
        guessed.length
          ? "Which class each block becomes was guessed by the names. Look whether it is right."
          : `Which class each block becomes. ${left ? `${plural(left, "kind")} of blocks ${left === 1 ? "is" : "are"} left out.` : ""}`
      }
      actions={
        guessed.length > 0 && (
          <Button size="sm" loading={save.isPending} onClick={() => keep()}>
            These are right
          </Button>
        )
      }
    >
      <ul className="grid gap-x-10 border-t md:grid-cols-2">
        {blocks.map(({ id, name, class_id }) => (
          <li key={id} className="flex min-h-12 items-center gap-4 border-b py-1.5 text-small">
            <span className="min-w-0 flex-1 truncate" title={name}>
              {name}
            </span>
            <Select
              aria-label={`What ${name} becomes`}
              size="sm"
              className="w-44 max-sm:w-40"
              value={class_id ?? NOTHING}
              disabled={save.isPending}
              onChange={(value) => keep(id, value === NOTHING ? null : value)}
              options={[
                { value: NOTHING, label: "Leave it out" },
                ...classesFor(id).map((c) => ({ value: c.id, label: c.name })),
              ]}
            />
          </li>
        ))}
      </ul>
    </Section>
  );
}
