/** Putting items into a project as a batch: a new one, or one that exists. */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router";
import { http, refresh } from "@/api/client";
import { count, date, plural } from "@/lib/format";
import { ProjectChoice } from "@/pages/projects/parts";
import { useCan, useOrg } from "@/shell/me";
import {
  Button,
  Checkbox,
  Cover,
  Dialog,
  Field,
  Input,
  MODALITIES,
  Notice,
  OptionList,
  toast,
  toastError,
} from "@/ui";
import { changeItems, finished, usageOf } from "./changes";
import { countItems, refreshItems, useProjects } from "./data";
import { type Dataset, itemsOf, kindsIn, type Selection } from "./words";

const NEW = "new";

export function SendToProject({
  dataset,
  selection,
  onClose,
  onSent,
}: {
  dataset: Dataset;
  selection: Selection;
  onClose: () => void;
  onSent: () => void;
}) {
  const org = useOrg();
  const go = useNavigate();
  const client = useQueryClient();
  const canCreate = useCan("project.create");
  const projects = useProjects(org.id).data?.filter((p) => !p.archived_at);
  const { data: usage, error } = useQuery({
    queryKey: ["usage", dataset.id, selection],
    queryFn: () => usageOf(dataset.id, selection),
    staleTime: 0, // the tags may be others since this was open the last time
  });
  const [chosen, setChosen] = useState<string | null>(null);
  const [name, setName] = useState(`${dataset.name}, ${date(new Date())}`);
  const [typedTag, setTypedTag] = useState<string | null>(null);
  const [sample, setSample] = useState<string | null>(null);
  const [isSending, setSending] = useState(false);

  const kinds = usage?.kinds ?? {};
  const fitting = projects?.filter((p) => kinds[p.modality]) ?? [];
  const has = (id: string) => usage?.projects.find((p) => p.id === id)?.items ?? 0;
  // The first one that does not have all of them yet.
  const target =
    chosen ?? (fitting.find((p) => has(p.id) < kinds[p.modality]!) ?? fitting[0])?.id ?? NEW;
  const project = projects?.find((p) => p.id === target);
  const already = has(target);
  const ofKind = project ? (kinds[project.modality] ?? 0) : 0;
  const others = project && usage ? usage.items - ofKind : 0;
  const most = Math.max(ofKind - already, 0);
  const sampled = sample === null ? null : Math.floor(Number(sample));
  const added = sampled === null ? most : Math.min(sampled || 0, most);
  // A tag makes the new project take exactly these, also when the page is opened again.
  const needsTag = target === NEW && !!(selection.item_ids || selection.filter?.points);

  const withTag = (tag: string) => ({
    queryKey: ["post", "/datasets/{dataset_id}/items/count", dataset.id, { tags: [tag] }],
    queryFn: () => countItems(dataset.id, { tags: [tag] }),
  });
  // A tag that nothing has yet, or the project would take the items of an earlier selection too.
  const free = useQuery({
    queryKey: ["post", "/datasets/{dataset_id}/items/count", dataset.id, "unused tag"],
    queryFn: async () => {
      const first = `selected ${date(new Date())}`;
      for (let n = 1; ; n++) {
        const tag = n === 1 ? first : `${first} (${n})`;
        if (!(await client.fetchQuery({ ...withTag(tag), staleTime: 0 }))) return tag;
      }
    },
    enabled: needsTag,
  });
  const tag = typedTag ?? free.data ?? "";
  const wanted = tag.trim();
  const tagged = useQuery({ ...withTag(wanted), enabled: needsTag && !!wanted, staleTime: 0 });
  const ofThese = usage?.tags.find(([name]) => name === wanted)?.[1] ?? 0;
  const strangers = Math.max((tagged.data ?? 0) - ofThese, 0);

  const send = async () => {
    setSending(true);
    try {
      if (target === NEW) {
        let { filter } = selection;
        if (needsTag) {
          filter = { tags: [wanted] };
          await changeItems(dataset.id, selection, { action: "add_tags", tags: [wanted] });
          await refreshItems();
        }
        const params = new URLSearchParams({ dataset: dataset.id });
        if (filter && Object.keys(filter).length) params.set("filter", JSON.stringify(filter));
        return go(`/projects/new?${params}`);
      }
      const { data } = await http.POST("/projects/{project_id}/batches", {
        params: { path: { project_id: target } },
        body: {
          name: name.trim(),
          dataset_id: dataset.id,
          items: { ...selection, sample: sampled },
        },
      });
      const batch = data!;
      onSent();
      const job = batch.job && (await finished(batch.job));
      const n = Number(job?.result?.added ?? added);
      toast(`${itemsOf(n)} added to ${project!.name}`, {
        label: "Open",
        run: () => go(`/projects/${target}/tasks?batch=${batch.id}`),
      });
      await refresh("/items/{item_id}", "/orgs/{org_id}/projects");
    } catch (problem) {
      toastError(problem);
    } finally {
      setSending(false);
    }
  };

  const isReady =
    usage &&
    (target === NEW
      ? !needsTag || (wanted && tagged.data !== undefined)
      : added > 0 && name.trim());
  return (
    <Dialog
      open
      size="md"
      onOpenChange={onClose}
      title={usage ? `Send ${itemsOf(usage.items)} to a project` : "Send to a project"}
      description={usage && Object.keys(kinds).length > 1 ? kindsIn(kinds) : undefined}
      onSubmit={() => isReady && void send()}
      footer={
        <Button type="submit" variant="primary" loading={isSending} disabled={!isReady}>
          {target === NEW ? "Set up the project" : `Add ${itemsOf(added)}`}
        </Button>
      }
    >
      <div className="space-y-4">
        {error && <Notice tone="bad">{error.message}</Notice>}
        {usage && usage.looks.length > 0 && (
          <Cover looks={usage.looks} room={5} className="h-28 w-full rounded-md" />
        )}
        <OptionList
          autoFocus={false}
          className="h-60 rounded-md border"
          placeholder="Search projects"
          chosen={new Set([target])}
          onPick={setChosen}
          options={[
            ...(canCreate
              ? [
                  {
                    value: NEW,
                    text: "New project",
                    label: (
                      <span className="flex items-center gap-3 py-0.5">
                        <span className="grid h-9 w-12 place-items-center rounded-xs bg-accent-soft text-accent-ink">
                          <Plus className="size-4.5" aria-hidden />
                        </span>
                        <span className="font-[540] text-body">New project</span>
                      </span>
                    ),
                  },
                ]
              : []),
            ...(projects ?? [])
              .toSorted((a, b) => Number(!!kinds[b.modality]) - Number(!!kinds[a.modality]))
              .map((p) => ({
                value: p.id,
                text: p.name,
                label: <ProjectChoice project={p} />,
                note: kinds[p.modality]
                  ? undefined
                  : `only ${MODALITIES[p.modality].name.toLowerCase()}`,
                disabled: !kinds[p.modality],
              })),
          ]}
        />
        {project && usage && (
          <>
            {(already > 0 || others > 0) && (
              <ul className="space-y-1 text-ink-2 text-small">
                {already > 0 && (
                  <li>{itemsOf(already)} in this project already, so they are left out.</li>
                )}
                {others > 0 && (
                  <li>
                    {itemsOf(others)} left out, because they are of another kind or could not be
                    opened.
                  </li>
                )}
              </ul>
            )}
            <Field label="Name of the batch" hint="Tasks can be filtered and assigned by batch.">
              <Input value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
            <Checkbox
              checked={sample !== null}
              onChange={(on) => setSample(on ? String(Math.min(100, most)) : null)}
            >
              Only some of them, chosen at random
            </Checkbox>
            {sample !== null && (
              <Field label="How many" hint={`Up to ${count(most)}`}>
                <Input
                  type="number"
                  min={1}
                  max={most}
                  className="w-32"
                  value={sample}
                  onChange={(e) => setSample(e.target.value)}
                />
              </Field>
            )}
          </>
        )}
        {needsTag && usage && (
          <>
            <Field
              label="Tag for these items"
              hint={
                !strangers &&
                `${plural(usage.items, "item gets", "items get")} this tag, so that the project takes exactly them.`
              }
            >
              <Input value={tag} onChange={(e) => setTypedTag(e.target.value)} />
            </Field>
            {strangers > 0 && (
              <Notice tone="warn">
                {`${plural(strangers, "other item has", "other items have")} this tag already. The project would take ${strangers === 1 ? "it" : "them"} too, ${itemsOf(usage.items + strangers)} in all. Another name keeps them apart.`}
              </Notice>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}
