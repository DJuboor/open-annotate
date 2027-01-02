/** Several pictures show the places of a layer of a map, such as those of last month and today. */
import { useState } from "react";
import type { Schemas } from "@/api/client";
import { plural } from "@/lib/format";
import { Button, Checkbox } from "@/ui";

const MANY = 8;

export function Pictures({
  all,
  chosen,
  onChange,
}: {
  all: Schemas["ImportPicture"][];
  /** Their tasks, or null while the choice of the server stands. */
  chosen: string[] | null;
  onChange: (chosen: string[]) => void;
}) {
  const [isWhole, setWhole] = useState(false);
  const picked = chosen ?? all.filter((p) => p.is_chosen).map((p) => p.task_id);
  const shown = isWhole ? all : all.slice(0, MANY);
  const hidden = all.length - shown.length;
  return (
    <section>
      <h3 className="mb-3 font-[640] text-title">Which pictures get them?</h3>
      <ul className="space-y-3">
        {shown.map((p) => (
          <li key={p.task_id}>
            <Checkbox
              checked={picked.includes(p.task_id)}
              onChange={(on) =>
                onChange(on ? [...picked, p.task_id] : picked.filter((id) => id !== p.task_id))
              }
              note={`${plural(p.labels, "label")}${p.state === "done" ? ", the picture is finished" : ""}`}
            >
              <span className="[overflow-wrap:anywhere]">{p.key}</span>
            </Checkbox>
          </li>
        ))}
      </ul>
      {hidden > 0 && (
        <Button variant="ghost" size="sm" className="mt-2 -ml-3" onClick={() => setWhole(true)}>
          Show {hidden} more
        </Button>
      )}
    </section>
  );
}
