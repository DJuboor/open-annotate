/** Which class, question or answer of the project each name in a file stands for. */
import { type ReactNode, useState } from "react";
import type { Schemas } from "@/api/client";
import { plural } from "@/lib/format";
import { markable } from "@/lib/labels";
import type { Project } from "@/shell/project";
import { Button, ClassName, Combobox, type Option } from "@/ui";

export type NameMatch = Schemas["NameMatch"];
export interface Maps {
  class_map: Record<string, string>;
  value_map: Record<string, Record<string, string>>;
}
const LEAVE = "\u0000";
const GUESS: Record<NameMatch["what"], string> = {
  class: "The file names no class, and this project has only one",
  question: "The file does not name the question. These answers fit this one",
  relation: "",
};

export function Names({
  names,
  project,
  maps,
  isAdding,
  onChange,
}: {
  names: NameMatch[];
  project: Project;
  maps: Maps;
  /** Unknown classes become new ones. */
  isAdding: boolean;
  onChange: (maps: Maps) => void;
}) {
  const { questions = [], relations = [] } = project.label_schema;
  const options: Record<NameMatch["what"], Option[]> = {
    class: markable(project.label_schema).map((c) => ({
      value: c.id,
      text: c.name,
      label: <ClassName name={c.name} color={c.color} />,
    })),
    question: questions.map((q) => ({ value: q.id, text: q.title })),
    relation: relations.map((r) => ({ value: r.id, text: r.name })),
  };
  const rename = (name: string, to: string) =>
    onChange({ ...maps, class_map: { ...maps.class_map, [name]: to === LEAVE ? "" : to } });
  const answer = (question: string, value: string, to: string) =>
    onChange({
      ...maps,
      value_map: { ...maps.value_map, [question]: { ...maps.value_map[question], [value]: to } },
    });
  return (
    <Fold
      all={names}
      isOpen={(n) => !n.id || n.is_guess || n.values.some((v) => !v.id) || n.name in maps.class_map}
      className="divide-y divide-line"
      row={(n) => {
        const isNew = isAdding && n.what === "class" && !n.id && !n.left_out;
        const ours = questions.find((q) => q.id === n.id)?.options ?? [];
        const chosen = maps.value_map[n.name] ?? {};
        const isOpen =
          n.what === "question" && !n.left_out && n.values.some((v) => !v.id || v.value in chosen);
        return (
          <li key={`${n.what} ${n.name}`}>
            <Row
              name={n.called ? `${n.called} (${n.name})` : n.name || "Without a name"}
              count={n.count}
              note={n.is_guess && GUESS[n.what]}
            >
              <Combobox
                aria-label={`What ${n.called ?? n.name} is in this project`}
                value={n.left_out ? LEAVE : n.id}
                placeholder={
                  isNew ? "Becomes a new class" : `Choose a ${n.what}, or it is left out`
                }
                onChange={(to) => rename(n.name, to)}
                options={[...options[n.what], { value: LEAVE, text: "Leave out" }]}
              />
            </Row>
            {isOpen && (
              <Fold
                all={n.values}
                isOpen={(v) => !v.id || v.value in chosen}
                className="mb-3 divide-y divide-line sm:pl-5"
                row={(v) => (
                  <li key={v.value}>
                    <Row name={v.value} count={v.count}>
                      <Combobox
                        aria-label={`What the answer ${v.value} is in this project`}
                        value={v.id}
                        placeholder="Choose an answer, or it is left out"
                        onChange={(to) => answer(n.name, v.value, to)}
                        options={ours.map((o) => ({ value: o.id, text: o.name }))}
                      />
                    </Row>
                  </li>
                )}
              />
            )}
          </li>
        );
      }}
    />
  );
}

const MANY = 8;

/** A long list shows what needs a decision, and the names that fit already on request. */
function Fold<T>({
  all,
  isOpen,
  row,
  className,
}: {
  all: T[];
  isOpen: (one: T) => boolean;
  row: (one: T) => ReactNode;
  className: string;
}) {
  const [isWhole, setWhole] = useState(false);
  const open = all.filter(isOpen);
  const rest = all.length - open.length;
  const isFolded = !isWhole && all.length > MANY && rest > 0;
  return (
    <ul className={className}>
      {(isFolded ? open : all).map(row)}
      {isFolded && (
        <li className="py-2">
          <Button variant="ghost" size="sm" className="-ml-3" onClick={() => setWhole(true)}>
            {open.length
              ? `Show ${plural(rest, "name")} that ${rest === 1 ? "fits" : "fit"}`
              : `All ${rest} names fit. Show them`}
          </Button>
        </li>
      )}
    </ul>
  );
}

/** A name of the file, and what it is here. */
function Row({
  name,
  count: n,
  note,
  children,
}: {
  name: string;
  count: number;
  note?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="grid items-center gap-x-6 gap-y-2 py-2.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,20rem)] sm:py-1.5">
      <div className="flex min-w-0 items-baseline gap-3 text-body">
        <span className="min-w-0 flex-1 font-[560] [overflow-wrap:anywhere]">
          {name}
          {note && <span className="block font-normal text-ink-3 text-small">{note}</span>}
        </span>
        <span className="num shrink-0 text-ink-3 text-small">{plural(n, "label")}</span>
      </div>
      {children}
    </div>
  );
}
