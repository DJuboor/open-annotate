/** What can be done with the selected items. */
import { Download, Ellipsis, FolderInput, Tag, Tags, Trash2 } from "lucide-react";
import { useState } from "react";
import { http, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { count } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { useCan } from "@/shell/me";
import {
  Button,
  Combobox,
  confirm,
  Dialog,
  Field,
  IconButton,
  Input,
  Kbd,
  Menu,
  OptionList,
  Popover,
  toast,
  toastError,
} from "@/ui";
import { editItems, saveList, usageOf } from "./changes";
import type { Choice } from "./choice";
import { refreshItems, useFacets } from "./data";
import { SendToProject } from "./SendToProject";
import { type Dataset, itemsOf, type Selection, tasksOn } from "./words";

/** Says what is lost, asks, and deletes. */
export async function deleteItems(
  dataset: Dataset,
  items: Selection,
  after: () => void,
): Promise<void> {
  try {
    const usage = await usageOf(dataset.id, items);
    const lost = [
      usage.tasks > 0 && `${tasksOn(usage)} will be deleted too.`,
      dataset.storage_connection_id
        ? "Files in the connected bucket stay where they are."
        : usage.items === 1
          ? "Its file is deleted."
          : "Their files are deleted.",
      "This cannot be undone.",
    ];
    const yes = await confirm({
      title: `Delete ${itemsOf(usage.items)}?`,
      body: lost.filter(Boolean).join(" "),
      action: `Delete ${itemsOf(usage.items)}`,
      danger: true,
    });
    if (!yes) return;
    after();
    await editItems(dataset.id, items, { action: "delete" }, (n) => `${n} deleted`);
  } catch (error) {
    toastError(error);
  }
}

type Chosen = Pick<Choice, "selection" | "size" | "clear">;
type ItemChange = Schemas["ItemChange"];

/** So many tags may be the one that a new tag takes the place of. Of more, nobody can say. */
const FORMER = 2;

export function Actions({
  dataset,
  choice,
  onChanged,
  grouped = [],
}: {
  dataset: Dataset;
  choice: Chosen;
  /** Called when a tag or a field changes. Photos that are grouped by it move out of sight then. */
  onChanged?: () => void;
  /** Where they are grouped by tag: the tags that all of them are under. */
  grouped?: string[];
}) {
  const filtered = useAddress().many("tag");
  const facets = useFacets(dataset.id).data;
  const canSend = useCan("project.manage");
  const [sending, setSending] = useState(false);
  const [setting, setSetting] = useState(false);
  const { selection } = choice;
  const size = itemsOf(choice.size);

  const addTag = (name: string) => {
    onChanged?.();
    const former = [...new Set([...grouped, ...filtered])].filter((t) => t !== name);
    const { filter } = selection;
    // The same ones again, also where the filter was for those without this tag.
    const same = filter && {
      ...filter,
      tags: [...(filter.tags ?? []), name],
      without_tags: filter.without_tags?.filter((t) => t !== name),
    };
    const remove = (tag: string, undo: ItemChange[]) =>
      editItems(
        dataset.id,
        same ? { filter: same } : selection,
        { action: "remove_tags", tags: [tag] },
        (n) => `${n} moved from ${tag} to ${name}`,
        [],
        undo,
      );
    void editItems(
      dataset.id,
      selection,
      { action: "add_tags", tags: [name] },
      (n) => `${n} tagged ${name}`,
      former.length > FORMER
        ? []
        : former.map((t) => ({ label: `Remove ${t}`, run: (undo) => void remove(t, undo) })),
    );
  };
  const removeTag = (name: string) => {
    onChanged?.();
    void editItems(
      dataset.id,
      selection,
      { action: "remove_tags", tags: [name] },
      (n) => `${name} taken off ${n}`,
    );
  };
  const reprocess = async () => {
    try {
      const { data } = await http.POST("/datasets/{dataset_id}/items/reprocess", {
        params: { path: { dataset_id: dataset.id } },
        body: { items: selection },
      });
      toast(`${itemsOf(data!.count)} will be prepared again`);
      choice.clear();
      await refreshItems();
    } catch (error) {
      toastError(error);
    }
  };

  return (
    <>
      {canSend && (
        <Button size="sm" variant="primary" icon={FolderInput} onClick={() => setSending(true)}>
          Send to project
        </Button>
      )}
      <TagButton
        icon={Tag}
        label="Add tag"
        keys="t"
        heading={`Tag ${size}`}
        tags={facets?.tags ?? []}
        canCreate
        onPick={addTag}
      />
      {!!facets?.tags.length && (
        <TagButton
          icon={Tags}
          label="Remove tag"
          heading={`Take a tag off ${size}`}
          tags={facets.tags}
          onPick={removeTag}
        />
      )}
      <Menu
        side="top"
        trigger={<IconButton icon={Ellipsis} label="More" />}
        items={[
          { label: "Set metadata", onSelect: () => setSetting(true) },
          { label: "Prepare again", onSelect: reprocess },
          {
            label: "Save the list as CSV",
            icon: Download,
            onSelect: () => void saveList(dataset, selection, choice.size),
          },
          "line",
          {
            label: `Delete ${size}`,
            icon: Trash2,
            danger: true,
            onSelect: () => deleteItems(dataset, selection, choice.clear),
          },
        ]}
      />
      {sending && (
        <SendToProject
          dataset={dataset}
          selection={selection}
          onClose={() => setSending(false)}
          onSent={() => {
            setSending(false);
            choice.clear();
          }}
        />
      )}
      {setting && (
        <SetMetadata
          dataset={dataset}
          choice={choice}
          onClose={() => setSetting(false)}
          onSave={onChanged}
        />
      )}
    </>
  );
}

export function TagButton({
  icon,
  label,
  heading,
  keys,
  tags,
  canCreate,
  onPick,
}: {
  icon?: typeof Tag;
  label: string;
  /** The key that opens it. */
  keys?: string;
  heading?: string;
  tags: [string, number][];
  canCreate?: boolean;
  onPick: (tag: string) => void;
}) {
  const [open, setOpen] = useState(false);
  useShortcuts(
    [{ keys: keys ?? "", label, group: "Items", inSheet: true, run: () => setOpen(true) }],
    !!keys,
  );
  const pick = (tag: string) => {
    setOpen(false);
    onPick(tag);
  };
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      side="top"
      className="w-64 p-0"
      trigger={
        <Button size="sm" icon={icon}>
          {label}
          {keys && <Kbd keys={keys} className="pointer-coarse:hidden" />}
        </Button>
      }
    >
      {heading && <p className="num px-3 pt-2.5 font-medium text-small">{heading}</p>}
      <OptionList
        className="max-h-72"
        placeholder={canCreate ? "Find or type a tag" : "Find a tag"}
        empty={canCreate ? "Type the name of a new tag" : undefined}
        options={tags.map(([tag, n]) => ({ value: tag, text: tag, note: count(n) }))}
        onPick={pick}
        onCreate={canCreate ? pick : undefined}
        prefersNew
      />
    </Popover>
  );
}

/** What somebody typed as the value it looks like, in the type the field already has. */
export function typedValue(typed: string, examples: unknown[] = []): string | number | boolean {
  const text = typed.trim();
  const isText = examples.length > 0 && examples.every((e) => typeof e === "string");
  if (isText) return text;
  if (/^(yes|true)$/i.test(text)) return true;
  if (/^(no|false)$/i.test(text)) return false;
  return /^-?(0|[1-9]\d*)(\.\d+)?$/.test(text) ? Number(text) : text;
}

function SetMetadata({
  dataset,
  choice,
  onClose,
  onSave,
}: {
  dataset: Dataset;
  choice: Chosen;
  onClose: () => void;
  onSave?: () => void;
}) {
  const facets = useFacets(dataset.id).data;
  const [field, setField] = useState("");
  const [value, setValue] = useState("");
  const known = [
    ...(facets?.metadata ?? []).map((f) => f.field),
    ...(facets?.numbers ?? []).map((f) => f.name),
  ];
  const names = known.includes(field) || !field ? known : [...known, field];
  const values = facets?.metadata.find((f) => f.field === field)?.values.map(([v]) => v);
  const size = itemsOf(choice.size);
  const save = (to: unknown) => {
    onClose();
    onSave?.();
    void editItems(
      dataset.id,
      choice.selection,
      { action: "set_metadata", metadata: { [field]: to } },
      (n) => (to === null ? `${field} taken off ${n}` : `${field} set on ${n}`),
    );
  };
  return (
    <Dialog
      open
      onOpenChange={onClose}
      title={`Set metadata of ${size}`}
      description="Other fields stay as they are."
      onSubmit={() => field && value.trim() && save(typedValue(value, values))}
      footer={
        <>
          {known.includes(field) && (
            <Button className="mr-auto" onClick={() => save(null)}>
              Take the field away
            </Button>
          )}
          <Button type="submit" variant="primary" disabled={!field || !value.trim()}>
            Set on {size}
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-2 gap-3">
        <Field label="Field">
          <Combobox
            value={field}
            onChange={setField}
            onCreate={setField}
            placeholder="Choose or type"
            empty="Type the name of a new field"
            options={names.map((n) => ({ value: n, text: n }))}
          />
        </Field>
        <Field label="Value">
          <Input value={value} onChange={(e) => setValue(e.target.value)} />
        </Field>
      </div>
    </Dialog>
  );
}
