/** What is open in the designer, and small parts that its forms share. */
import { ChevronRight, CircleAlert, type LucideIcon } from "lucide-react";
import {
  type ClipboardEvent,
  type ComponentProps,
  createContext,
  type ReactNode,
  use,
  useState,
} from "react";
import { cn } from "@/lib/cn";
import { plural } from "@/lib/format";
import { Info, Input, type Modality, toast } from "@/ui";
import { problemsAt, useDraft, useDraftState } from "./draft";
import { changeId, idFor, idsIn, type Part, type Thing, titleOf, treeOf, without } from "./edits";

export type Open =
  | { part: Part; id: string; ids: ReadonlySet<string> }
  | { part: "group"; id: string }
  | null;

export interface Designer {
  modality: Modality;
  /** What the settings are of. Several entries of one list can be open at once. */
  open: Open;
  /** Whether the settings have a place of their own, or cover the page until they are closed. */
  small: boolean;
  show: (part: Part | "group", id: string, ids?: Iterable<string>) => void;
  close: () => void;
}
const DesignerContext = createContext<Designer | null>(null);
export const DesignerProvider = DesignerContext;

export function useDesigner(): Designer {
  const designer = use(DesignerContext);
  if (!designer) throw new Error("useDesigner works only inside the designer");
  return designer;
}

/** Whether the keys belong to the designer, and not to the editor in which people try it. */
export const outsideTrial = (): boolean => !document.activeElement?.closest("[data-trial]");

/** Lets the id of something follow its new name, unless labels may use the id already. */
export function useSettle(): (part: Part, id: string) => void {
  const draft = useDraft();
  const { open, show } = useDesigner();
  return (part, id) => {
    const thing = (draft.schema[part] as Thing[]).find((t) => t.id === id);
    if (!thing || !titleOf(thing).trim() || draft.published.has(id)) return;
    const taken = idsIn(draft.schema);
    taken.delete(id);
    const next = idFor(titleOf(thing), taken);
    if (next === id) return;
    draft.change((s) => changeId(s, part, id, next), `name:${part}:${id}`);
    if (open?.part === part && open.id === id) show(part, next);
  };
}

/** Removes entries of one list, says so with a way back, and opens what stands next to them. */
export function useRemove(): (part: Part, ids: ReadonlySet<string>) => void {
  const draft = useDraft();
  const { show, close } = useDesigner();
  return (part, ids) => {
    const before = draft.schema;
    const list = before[part] as Thing[];
    const gone = list.filter((t) => ids.has(t.id));
    if (!gone.length || draft.readOnly) return;
    draft.change((s) => without(s, part, ids));
    const lost = part === "classes" ? before.relations.length - draft.schema.relations.length : 0;
    const what = gone.length > 1 ? `${gone.length} ${part}` : `“${titleOf(gone[0]!)}”`;
    toast(
      `Removed ${what}${lost ? ` and ${plural(lost, "relation")} with it` : ""}`,
      draft.undoLast,
    );
    const rows = part === "classes" ? treeOf(before.classes).map((r) => r.item) : list;
    const at = rows.findLastIndex((t) => ids.has(t.id));
    const next =
      rows.slice(at + 1).find((t) => !ids.has(t.id)) ??
      rows.slice(0, at).findLast((t) => !ids.has(t.id));
    if (next) show(part, next.id);
    else close();
  };
}

/** The first thing that is wrong at exactly this place or inside of it. */
export function useProblem(path: string, inside = false): string | undefined {
  return useDraftState((s) =>
    inside
      ? problemsAt(s.problems, path)[0]?.message
      : s.problems.find((p) => p.path === path)?.message,
  );
}

export function ProblemMark({ message }: { message: string }) {
  return (
    <span title={message} className="grid shrink-0 place-items-center text-bad">
      <CircleAlert className="size-3.5" aria-label={message} />
    </span>
  );
}

/** The top of the settings: what is chosen, and what can be done with it. */
export const FormHead = ({ children }: { children: ReactNode }) => (
  <div className="px-4 pt-4 pb-1">{children}</div>
);

/** A heading inside of the settings, with what belongs below it. */
export function FormPart({
  title,
  about,
  note,
  actions,
  children,
}: {
  title: string;
  /** What it means, in a sentence, for who asks. */
  about?: ReactNode;
  note?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section className="px-4 py-3">
      <div className="mb-2 flex min-h-7 items-center gap-2">
        <h3 className="font-[620] text-small">{title}</h3>
        <Info>{about}</Info>
        {note && <span className="num min-w-0 truncate text-ink-3 text-small">{note}</span>}
        <span className="flex-1" />
        {actions}
      </div>
      {children}
    </section>
  );
}

/**
 * What is needed less often: one line that says how it is now, and opens to change it. It opens by
 * itself where something is wrong.
 */
export function Fold({
  title,
  value,
  empty,
  problem,
  children,
}: {
  title: string;
  /** How it is now, in a few words. */
  value: ReactNode;
  /** Whether nothing is set. */
  empty: boolean;
  problem?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const { readOnly } = useDraft();
  // Who may only read has nothing to open: what is set is there, and the rest is not.
  if (readOnly && empty) return null;
  const shown = open || readOnly || !!problem;
  return (
    <section className="mx-4 border-t">
      <h3>
        <button
          type="button"
          aria-expanded={shown}
          onClick={() => setOpen(!shown)}
          className="flex min-h-10 w-full items-center gap-2 rounded-xs text-left text-small pointer-coarse:min-h-12"
        >
          <span className="shrink-0 font-[620]">{title}</span>
          <span
            className={cn("ml-auto min-w-0 truncate text-ink-3", shown && "opacity-0")}
            aria-hidden={shown}
          >
            {value}
          </span>
          <ChevronRight
            aria-hidden
            className={cn("size-4 shrink-0 text-ink-3 transition-transform", shown && "rotate-90")}
          />
        </button>
      </h3>
      {shown && <div className="pt-0.5 pb-4">{children}</div>}
    </section>
  );
}

/** Tools to choose from, each with its picture: how something is marked, or answered. */
export function Tools<T extends string>({
  options,
  isOn,
  onPick,
  label,
}: {
  options: { value: T; name: string; icon: LucideIcon; note?: string; count?: number }[];
  isOn: (value: T) => boolean;
  onPick: (value: T) => void;
  label: string;
}) {
  return (
    <fieldset
      aria-label={label}
      className={cn(
        "grid gap-1.5",
        { 5: "grid-cols-5", 6: "grid-cols-3" }[options.length] ?? "grid-cols-4",
      )}
    >
      {options.map(({ value, name, icon: Icon, note, count }) => (
        <button
          key={value}
          type="button"
          title={note}
          aria-pressed={isOn(value)}
          onClick={() => onPick(value)}
          className={cn(
            "relative flex h-15 flex-col items-center justify-center gap-1 rounded-sm bg-pressed/60 px-0.5 font-[540] text-caption text-ink-2",
            "transition-colors enabled:hover:bg-pressed enabled:hover:text-ink aria-pressed:bg-accent-soft aria-pressed:text-accent-ink",
          )}
        >
          <Icon className="size-4.5" aria-hidden />
          <span className="max-w-full truncate">{name}</span>
          {count !== undefined && (
            <span className="num absolute top-1 right-1.5 text-micro text-ink-3">{count}</span>
          )}
        </button>
      ))}
    </fieldset>
  );
}

/** What is wrong, in words, right where it is. */
export const Wrong = ({ children }: { children: ReactNode }) =>
  children ? (
    <p role="alert" className="mt-1.5 text-bad text-small">
      {children}
    </p>
  ) : null;

/**
 * One line that adds: Enter adds what is typed and waits for the next, pasting several lines
 * adds them all. It is not there for who may only read.
 */
export function AddLine({
  onAdd,
  onLines,
  className,
  ...props
}: Omit<ComponentProps<typeof Input>, "value" | "onChange"> & {
  onAdd: (line: string) => void;
  onLines?: (text: string) => void;
}) {
  const [text, setText] = useState("");
  const paste = (e: ClipboardEvent) => {
    const pasted = e.clipboardData.getData("text/plain").trimEnd();
    if (!/[\r\n]/.test(pasted.trim())) return;
    e.preventDefault();
    if (onLines) onLines(pasted);
    else for (const line of pasted.split(/\r?\n/)) if (line.trim()) onAdd(line.trim());
    setText("");
  };
  return (
    <Input
      size="sm"
      data-add
      {...props}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onPaste={paste}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          if (text.trim()) onAdd(text.trim());
          setText("");
        } else if (e.key === "Escape") {
          e.stopPropagation();
          setText("");
          e.currentTarget.blur();
        }
      }}
      className={cn("in-[fieldset:disabled]:hidden", className)}
    />
  );
}
