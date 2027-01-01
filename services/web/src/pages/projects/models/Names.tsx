/** What a model with classes of its own calls those of the project, for people to correct. */
import type { Schemas } from "@/api/client";
import { useProject } from "@/shell/project";
import { MultiCombobox, Swatch } from "@/ui";

/** The names of a model as people read them: kidney_left is "kidney left". */
const plain = (name: string): string => name.replaceAll("_", " ");

export function Names({
  model,
  said,
  onChange,
}: {
  model: Schemas["ProjectModel"];
  /** What somebody corrected, by the id of the class. */
  said: Record<string, string[]>;
  onChange: (said: Record<string, string[]>) => void;
}) {
  const classes = useProject().label_schema.classes ?? [];
  const options = model.knows.map((name) => ({ value: name, text: plain(name) }));
  const names = { ...model.names, ...said };
  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="font-[600] text-body">What the model calls your classes</legend>
      <p className="text-ink-2 text-small">
        It knows {model.knows.length} names. Correct those that are wrong. A class can have several,
        such as the left and the right kidney.
      </p>
      <ul className="divide-y divide-line border-y">
        {classes.map((c) => (
          <li
            key={c.id}
            className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] items-center gap-3 py-0.5"
          >
            <span className="flex min-w-0 items-center gap-2 text-body">
              <Swatch color={c.color} />
              <span className="truncate">{c.name}</span>
            </span>
            <MultiCombobox
              aria-label={`What the model calls “${c.name}”`}
              placeholder="People mark this"
              options={options}
              value={names[c.id] ?? []}
              className="h-9 border-transparent bg-transparent text-small hover:bg-field"
              onChange={(value) => onChange({ ...said, [c.id]: value })}
            />
          </li>
        ))}
      </ul>
    </fieldset>
  );
}
