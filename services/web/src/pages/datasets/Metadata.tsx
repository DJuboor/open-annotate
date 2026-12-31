/** The metadata of one item. Every value can be changed where it stands. */
import { Plus, X } from "lucide-react";
import { useState } from "react";
import { Button, IconButton, Input } from "@/ui";
import { typedValue } from "./Actions";
import { wordsOf } from "./words";

export function Metadata({
  metadata,
  canWrite,
  onChange,
}: {
  metadata: Record<string, unknown>;
  canWrite: boolean;
  onChange: (metadata: Record<string, unknown>, said: string) => void;
}) {
  const [adding, setAdding] = useState(false);
  const fields = Object.entries(metadata);
  return (
    <div>
      <dl className="text-small">
        {fields.map(([name, value]) => {
          const isPlain = value === null || typeof value !== "object";
          return (
            <div
              key={name}
              className="group flex min-h-9 items-center gap-2 pointer-coarse:min-h-11"
            >
              <dt className="w-2/5 shrink-0 truncate text-ink-3" title={name}>
                {name}
              </dt>
              <dd className="flex min-w-0 flex-1 items-center">
                {canWrite && isPlain ? (
                  <input
                    aria-label={name}
                    key={String(value)}
                    defaultValue={value === null ? "" : String(value)}
                    className="h-8 w-full pointer-coarse:h-10 min-w-0 truncate rounded-sm border border-transparent bg-transparent px-2 hover:border-line-2 focus-visible:border-accent focus-visible:bg-surface focus-visible:outline-none"
                    onKeyDown={(e) => {
                      if (e.key === "Enter") e.currentTarget.blur();
                      if (e.key === "Escape") {
                        e.stopPropagation();
                        e.currentTarget.value = value === null ? "" : String(value);
                        e.currentTarget.blur();
                      }
                    }}
                    onBlur={(e) => {
                      const typed = e.target.value;
                      if (typed === (value === null ? "" : String(value))) return;
                      const next = typedValue(typed, typeof value === "string" ? [value] : []);
                      onChange({ ...metadata, [name]: next }, `${name} changed`);
                    }}
                  />
                ) : (
                  <span className="px-2 [overflow-wrap:anywhere]">{wordsOf(value)}</span>
                )}
                {canWrite && (
                  <IconButton
                    icon={X}
                    label={`Take ${name} away`}
                    size="xs"
                    className="opacity-0 focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100"
                    onClick={() => {
                      const { [name]: _, ...others } = metadata;
                      onChange(others, `${name} taken away`);
                    }}
                  />
                )}
              </dd>
            </div>
          );
        })}
      </dl>
      {!fields.length && !canWrite && <p className="text-ink-3 text-small">None</p>}
      {canWrite &&
        (adding ? (
          <form
            className="mt-2 flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              const form = new FormData(e.currentTarget);
              const name = String(form.get("name")).trim();
              if (!name) return;
              onChange(
                { ...metadata, [name]: typedValue(String(form.get("value"))) },
                `${name} added`,
              );
              setAdding(false);
            }}
          >
            <Input name="name" size="sm" autoFocus aria-label="Field" placeholder="Field" />
            <Input name="value" size="sm" aria-label="Value" placeholder="Value" />
            <Button type="submit" size="sm">
              Add
            </Button>
          </form>
        ) : (
          <Button size="sm" icon={Plus} className="mt-1" onClick={() => setAdding(true)}>
            Add field
          </Button>
        ))}
    </div>
  );
}
