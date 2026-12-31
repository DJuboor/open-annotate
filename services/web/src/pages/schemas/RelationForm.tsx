/** A relation: its name, and between which classes it goes. */
import { Trash2 } from "lucide-react";
import { Fragment } from "react";
import { Checkbox, ClassName, Field, IconButton, Input, MultiCombobox, Select } from "@/ui";
import { FormHead, FormPart, useProblem, useRemove, useSettle, Wrong } from "./designer";
import { useDraft, useDraftState } from "./draft";
import type { RelationType } from "./edits";

const MEANINGS: { value: NonNullable<RelationType["means"]>; label: string }[] = [
  { value: "link", label: "One has to do with the other" },
  { value: "order", label: "One comes right after the other" },
  { value: "same", label: "Both are the same thing" },
];

export function RelationForm({ ids }: { ids: ReadonlySet<string> }) {
  const all = useDraftState((s) => s.schema.relations);
  const index = all.findIndex((r) => ids.has(r.id));
  const some = all.filter((r) => ids.has(r.id));
  const removeAll = useRemove();
  const remove = () => removeAll("relations", ids);
  if (!some.length) return null;
  if (some.length > 1) {
    return (
      <div className="flex items-start gap-2 px-4 py-4">
        <h2 className="min-w-0 flex-1 font-[620] text-heading">{some.length} relations</h2>
        <IconButton icon={Trash2} label="Remove them" onClick={remove} />
      </div>
    );
  }
  return <One item={some[0]!} index={index} remove={remove} />;
}

function One({ item, index, remove }: { item: RelationType; index: number; remove: () => void }) {
  const draft = useDraft();
  const settle = useSettle();
  const classes = useDraftState((s) => s.schema.classes);
  const at = `relations.${index}`;
  const nameProblem = useProblem(`${at}.name`);
  const idProblem = useProblem(`${at}.id`);
  const problems = { source: useProblem(`${at}.source`), target: useProblem(`${at}.target`) };
  const edit = (part: Partial<RelationType>, key?: string) =>
    draft.update("relations", item.id, (r) => ({ ...(r as RelationType), ...part }), key);
  const names = (list: string[] | undefined) => {
    const some = classes.filter((c) => list?.includes(c.id));
    if (!some.length) return <span className="text-ink-3">anything</span>;
    return some.map((c, i) => (
      <Fragment key={c.id}>
        {i > 0 && <span className="text-ink-3">or</span>}
        <ClassName name={c.name} color={c.color} />
      </Fragment>
    ));
  };
  const end = (which: "source" | "target", label: string) => (
    <Field label={label} error={problems[which]}>
      <MultiCombobox
        aria-label={label}
        className="h-9 text-small"
        placeholder="Any class"
        value={item[which] ?? []}
        onChange={(list) => edit({ [which]: list })}
        options={classes.map((c) => ({ value: c.id, text: c.name }))}
      />
    </Field>
  );
  return (
    <>
      <FormHead>
        <div className="flex items-start gap-2">
          <Input
            data-name
            aria-label="Name of the relation"
            aria-invalid={!!(nameProblem ?? idProblem) || undefined}
            placeholder="Such as “works for”"
            value={item.name}
            onChange={(e) => edit({ name: e.target.value }, `name:relations:${item.id}`)}
            onBlur={() => settle("relations", item.id)}
            className="font-medium"
          />
          <IconButton icon={Trash2} size="md" label="Remove this relation" onClick={remove} />
        </div>
        <Wrong>{nameProblem ?? idProblem}</Wrong>
      </FormHead>
      <FormPart title="Between">
        {classes.length === 0 ? (
          <p className="text-ink-3 text-small">Add the classes first that this relation links.</p>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-2">
              {end("source", "From")}
              {end("target", "To")}
            </div>
            <p className="mt-4 flex flex-wrap items-center gap-x-2 gap-y-1 text-small">
              {names(item.source)}
              <span className="text-ink-2">{item.name || "…"}</span>
              {names(item.target)}
            </p>
          </>
        )}
      </FormPart>
      <FormPart title="Meaning">
        <Select
          size="sm"
          aria-label="Meaning"
          value={item.means ?? "link"}
          onChange={(means) => edit({ means })}
          options={MEANINGS}
        />
        {item.means !== "same" && (
          <div className="mt-3">
            <Checkbox checked={item.required ?? false} onChange={(required) => edit({ required })}>
              <span className="text-small">
                {item.source?.length
                  ? `Every ${classes
                      .filter((c) => item.source?.includes(c.id))
                      .map((c) => c.name)
                      .join(" and every ")} needs one`
                  : "Every label needs one"}
              </span>
            </Checkbox>
          </div>
        )}
      </FormPart>
    </>
  );
}
