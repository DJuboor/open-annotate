/** Who goes on with the open tasks of somebody who leaves a project or the organization. */
import { useState } from "react";
import type { Schemas } from "@/api/client";
import { firstName, listed, plural } from "@/lib/format";
import { Combobox, Field, Person } from "@/ui";

type OpenWork = Schemas["OpenWork"];

const all = (projects: Schemas["OpenIn"][]) => projects.reduce((n, p) => n + p.tasks, 0);

interface Heir {
  id: string;
  name: string;
  tasks: number;
}

/** The field for a question before somebody goes, and who was chosen in it when it is answered. */
export function whoGoesOn(work: OpenWork, names: Record<string, string>) {
  let heir: Heir | null = null;
  const choose = (person: Heir | null) => {
    heir = person;
  };
  return {
    field: <GoOn work={work} names={names} onChoose={choose} />,
    chosen: () => heir,
    told: () => (heir ? `. ${heir.name} gets ${plural(heir.tasks, "open task")}` : ""),
  };
}

function GoOn({
  work,
  names,
  onChoose,
}: {
  work: OpenWork;
  /** Of the projects, by id. */
  names: Record<string, string>;
  /** Without a person, the tasks go back to the queue. */
  onChoose: (person: Heir | null) => void;
}) {
  const [to, setTo] = useState("");
  const chosen = work.people.find((p) => p.user.id === to);
  const total = all(work.projects);
  const rest = chosen ? total - all(chosen.projects) : 0;
  const without = work.projects.filter(
    (p) => p.tasks > (chosen?.projects.find((q) => q.project_id === p.project_id)?.tasks ?? 0),
  );
  const where = listed(without.map((p) => names[p.project_id] ?? "another project"));
  return (
    <Field
      label={`Their ${plural(total, "open task")}`}
      hint={
        rest > 0 &&
        `${plural(rest, "task")} in ${where} ${rest === 1 ? "goes" : "go"} back to the queue, because ${firstName(chosen!.user.name)} cannot do ${rest === 1 ? "it" : "them"}.`
      }
    >
      <Combobox
        value={to}
        onChange={(id) => {
          setTo(id);
          const next = work.people.find((p) => p.user.id === id);
          onChoose(next ? { ...next.user, tasks: all(next.projects) } : null);
        }}
        options={[
          { value: "", text: "Go back to the queue" },
          ...work.people.map((p) => ({
            value: p.user.id,
            text: `Go to ${p.user.name}`,
            label: <Person user={p.user} />,
            note: all(p.projects) < total ? `${all(p.projects)} of them` : undefined,
          })),
        ]}
      />
    </Field>
  );
}
