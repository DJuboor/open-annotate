/** The structure of a label schema in one list: its classes, its questions and its relations. */
import { ListChecks, Plus } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { count, plural } from "@/lib/format";
import { markable, wordsField } from "@/lib/labels";
import { useMedia } from "@/lib/media";
import { useShortcuts } from "@/lib/shortcuts";
import { Button, IconButton, SearchInput, TextButton } from "@/ui";
import { AddLine, outsideTrial, ProblemMark, useDesigner } from "./designer";
import { problemsAt, useDraft, useDraftState } from "./draft";
import {
  addClasses,
  type Full,
  idFor,
  idsIn,
  KINDS_OF,
  namesIn,
  type Part,
  readRelation,
  WORDS,
} from "./edits";
import { List } from "./OutlineList";
import { questionsFrom } from "./questions";

const PARTS: Part[] = ["classes", "questions", "relations"];
const HEAD = 36; // the height of a heading; all three stay in view

export function Outline({
  onChoosing,
  className,
}: {
  /** Whether somebody ticks several entries, one tap each, before they change them together. */
  onChoosing: (choosing: boolean) => void;
  className?: string;
}) {
  const draft = useDraft();
  const schema = useDraftState((s) => s.schema);
  const { open, close } = useDesigner();
  const coarse = useMedia("(pointer: coarse)");
  const [query, setQuery] = useState("");
  const [choosing, setChoosing] = useState<Part | null>(null);
  const box = useRef<HTMLElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const find = (what: string) => box.current?.querySelector<HTMLElement>(what);
  const adding = (part: Part) => {
    const line = find(`[data-add="${part}"]`);
    line?.scrollIntoView({ block: "center" });
    line?.focus({ preventScroll: true });
  };
  const now: Part = open ? (open.part === "group" ? "questions" : open.part) : "classes";
  useShortcuts([
    {
      keys: "a",
      label: "Add a class, question or relation",
      group: "Label schema",
      when: outsideTrial,
      run: () => adding(now),
    },
    {
      keys: "/",
      label: "Search",
      group: "Label schema",
      when: outsideTrial,
      run: () => find('[role="searchbox"]')?.focus(),
    },
  ]);
  const total = schema.classes.length + schema.questions.length + schema.relations.length;
  const choose = (part: Part | null) => {
    setChoosing(part);
    onChoosing(!!part);
    if (part) close();
  };

  return (
    <aside ref={box} aria-label="Structure" className={cn("flex min-h-0 flex-col", className)}>
      {total > 12 && (
        <div className="shrink-0 px-3 pt-1 pb-2">
          <SearchInput
            size="sm"
            placeholder="Search in it"
            value={query}
            onChange={setQuery}
            className="w-full"
          />
        </div>
      )}
      <div ref={scroller} className="relative min-h-0 flex-1 overflow-y-auto">
        {PARTS.map((part, i) => (
          <PartOf
            key={part}
            part={part}
            place={i}
            query={query}
            scroller={scroller}
            coarse={coarse}
            choosing={choosing === part}
            onChoose={(on) => choose(on ? part : null)}
            onAdd={() => adding(part)}
          />
        ))}
      </div>
      {choosing && (
        <Chosen
          part={choosing}
          done={() => choose(null)}
          change={() => {
            setChoosing(null);
            onChoosing(false);
          }}
        />
      )}
      {draft.readOnly && (
        <p className="shrink-0 px-4 py-3 text-ink-3 text-small">
          You can look at everything here and try it. Your role does not let you change it.
        </p>
      )}
    </aside>
  );
}

/** What to do with those that were ticked on a touch screen. */
function Chosen({ part, done, change }: { part: Part; done: () => void; change: () => void }) {
  const { open, close } = useDesigner();
  const n = open && open.part === part ? open.ids.size : 0;
  return (
    <div className="flex shrink-0 items-center gap-2 border-t px-4 py-2.5">
      <Button
        onClick={() => {
          close();
          done();
        }}
      >
        Cancel
      </Button>
      <Button variant="primary" className="flex-1" disabled={!n} onClick={change}>
        {n ? `Change ${plural(n, ONE[part], part)}` : "Tap those to change"}
      </Button>
    </div>
  );
}
const ONE: Record<Part, string> = {
  classes: "class",
  questions: "question",
  relations: "relation",
};

function PartOf({
  part,
  place,
  query,
  scroller,
  coarse,
  choosing,
  onChoose,
  onAdd,
}: {
  part: Part;
  place: number;
  query: string;
  scroller: React.RefObject<HTMLDivElement | null>;
  coarse: boolean;
  choosing: boolean;
  onChoose: (on: boolean) => void;
  onAdd: () => void;
}) {
  const draft = useDraft();
  const n = useDraftState((s) => (part === "classes" ? markable(s.schema) : s.schema[part]).length);
  const wrong = useDraftState((s) => problemsAt(s.problems, part)[0]?.message);
  const { name, empty } = TEXTS[part];
  const head = useRef<HTMLDivElement>(null);
  const list = useMemo(() => ({ part, name }), [part, name]);
  return (
    <>
      <div
        ref={head}
        className="sticky z-10 flex h-9 items-center gap-1.5 bg-canvas pr-2 pl-4 text-small"
        style={{ top: place * HEAD, bottom: (PARTS.length - 1 - place) * HEAD }}
      >
        <h2 className="min-w-0 flex-1">
          <button
            type="button"
            onClick={() => {
              const at = head.current!.nextElementSibling as HTMLElement;
              scroller.current?.scrollTo({ top: at.offsetTop - (place + 1) * HEAD });
            }}
            className="flex w-full items-center gap-2 rounded-xs text-left font-[620]"
          >
            {name}
            {n > 0 && <span className="num font-normal text-ink-3">{count(n)}</span>}
            {wrong && <ProblemMark message={wrong} />}
          </button>
        </h2>
        {coarse && !draft.readOnly && n > 1 && (
          <IconButton
            icon={ListChecks}
            size="sm"
            label={`Change several ${part}`}
            pressed={choosing || undefined}
            onClick={() => onChoose(!choosing)}
          />
        )}
        {!draft.readOnly && (
          <IconButton icon={Plus} size="sm" label={ADD[part].label} keys="a" onClick={onAdd} />
        )}
      </div>
      <div className="px-2 pb-3">
        {n > 0 ? (
          <List
            {...list}
            query={query}
            scroller={scroller}
            row={coarse ? 44 : 32}
            choosing={choosing}
            margin={HEAD}
          />
        ) : (
          <p className="px-2 pt-0.5 pb-2 text-pretty text-ink-3 text-small">{empty}</p>
        )}
        {!draft.readOnly && !query && <Add part={part} />}
      </div>
    </>
  );
}

function Add({ part }: { part: Part }) {
  const draft = useDraft();
  const { show, modality, open } = useDesigner();
  const [typing, setTyping] = useState(false);
  const { label, hint } = ADD[part];
  const add = (text: string) => {
    const { schema } = draft;
    if (part === "classes") {
      const like = schema.classes.findLast((c) => c.kinds.length);
      const kinds = like?.kinds ?? [KINDS_OF[modality][0]!];
      const { schema: made, added } = addClasses(schema, namesIn(text), kinds);
      if (!added.length) {
        const name = namesIn(text)[0]?.name.toLowerCase();
        const known = schema.classes.find((c) => c.name.toLowerCase() === name);
        if (known) show("classes", known.id);
        return;
      }
      const reads = modality === "document" && (!like || wordsField(like.attributes));
      const classes = made.classes.map((c) =>
        reads && added.includes(c.id) ? { ...c, attributes: [WORDS] } : c,
      );
      draft.change(() => ({ ...made, classes }));
      show("classes", added.at(-1)!, added.length > 1 ? added : undefined);
      return;
    }
    const taken = idsIn(schema);
    if (part === "relations") {
      const relation = readRelation(text, schema.classes);
      const id = idFor(relation.name, taken);
      draft.change((s) => ({ ...s, relations: [...s.relations, { id, ...relation }] }));
      show("relations", id);
      return;
    }
    // The next one is about the same, but hardly ever about each criterion once more.
    const last = schema.questions.at(-1)?.scope;
    const made = questionsFrom(text, taken, {
      ...(modality === "chat" && { scope: !last || last === "criterion" ? "item" : last }),
    });
    draft.change((s) => ({ ...s, questions: [...s.questions, ...made] }));
    show("questions", made.at(-1)!.id);
  };
  return (
    <div className="px-1 pt-1">
      <AddLine
        data-add={part}
        aria-label={label}
        placeholder={typing ? hint : label}
        onAdd={add}
        onLines={add}
        onFocus={() => setTyping(true)}
        onBlur={() => setTyping(false)}
      />
      {part === "questions" && (
        <TextButton
          className="mt-2 px-1 text-small"
          onClick={() => show("group", newGroup(draft.schema))}
          aria-pressed={open?.part === "group"}
        >
          Add a rubric or group
        </TextButton>
      )}
    </div>
  );
}

const TEXTS: Record<Part, { name: string; empty: string }> = {
  classes: { name: "Classes", empty: "What people mark: a car, a name, a cough." },
  questions: { name: "Questions", empty: "What people answer, about all of it or its parts." },
  relations: { name: "Relations", empty: "What links two marked things, such as “works for”." },
};
/** What the line says, and an example of what it understands while somebody writes in it. */
const ADD: Record<Part, { label: string; hint: string }> = {
  classes: { label: "Add a class", hint: "Car, or paste a list" },
  questions: { label: "Add a question", hint: "Weather: sun, rain, snow" },
  relations: { label: "Add a relation", hint: "works for: Person > Company" },
};

function newGroup(schema: Full): string {
  const groups = new Set(schema.questions.map((q) => q.group));
  let name = "Rubric";
  for (let n = 2; groups.has(name); n++) name = `Rubric ${n}`;
  return name;
}
