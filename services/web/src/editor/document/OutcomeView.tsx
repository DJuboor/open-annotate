/**
 * The document as it would come out, beside its pages. A click on a block goes to its box, and
 * another one corrects what is written in it.
 */
import { Image, X } from "lucide-react";
import {
  Fragment,
  lazy,
  type ReactNode,
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "@/lib/cn";
import { plural } from "@/lib/format";
import { IconButton, Textarea, TextButton } from "@/ui";
import { useEditor, useSession } from "../context";
import { useSmall } from "../Frame";
import type { Label } from "../types";
import {
  type Block,
  type Cell,
  itemsIn,
  latexOf,
  outcomeOf,
  partsOf,
  type Role,
  runsIn,
  tableIn,
  whole,
  withCell,
} from "./outcome";
import { textFieldOf, type Viewer } from "./viewer";

const Formula = lazy(() => import("@/ui/Formula"));

const CALLED: Record<Role, string> = {
  title: "Title",
  heading: "Heading",
  text: "Paragraph",
  list: "List item",
  table: "Table",
  formula: "Formula",
  code: "Code",
  picture: "Picture",
  caption: "Caption",
  footnote: "Footnote",
  aside: "Header or footer",
};
const LOOKS: Partial<Record<Role, string>> = {
  title: "text-balance font-[660] text-title",
  heading: "text-balance font-[640] text-heading",
  caption: "text-ink-2 text-small",
  footnote: "text-ink-2 text-small",
  aside: "text-ink-3 text-small",
  code: "whitespace-pre-wrap font-mono text-small",
};

export function OutcomeView({
  viewer,
  page: open,
  labels,
  reading,
  className,
  onClose,
}: {
  viewer: Viewer;
  /** The one that is open, counted from 0. */
  page: number;
  /** All labels, from the top of the first page to the end of the last. */
  labels: readonly Label[];
  /** Those whose text a model is reading. */
  reading: ReadonlySet<string> | undefined;
  className?: string;
  onClose: () => void;
}) {
  const all = useEditor((s) => s.labels);
  const { label_schema: schema, block_roles: roles } = useEditor((s) => s.workspace);
  const readOnly = useEditor((s) => s.readOnly);
  const small = useSmall();
  const chosen = useEditor((s) => (s.selected.size === 1 ? [...s.selected][0]! : null));
  const [editing, setEditing] = useState<string | null>(null);
  const [withAside, setWithAside] = useState(false);
  const root = useRef<HTMLElement>(null);
  const { ordered, loose, aside } = useMemo(() => {
    const links = [...all.values()].filter((l) => l.kind === "relation");
    return outcomeOf(labels, links, schema, roles ?? {}, textFieldOf);
  }, [all, labels, schema, roles]);

  // What is chosen on the page comes into sight here.
  useEffect(() => {
    if (!chosen) return setEditing(null);
    setEditing((now) => (now === chosen ? now : null));
    root.current
      ?.querySelector(`[data-parts~="${CSS.escape(chosen)}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [chosen]);

  // So does the page that is open, once it has blocks and nothing on it is chosen.
  const isHere = ordered.some((block) => block.page === open);
  const isChosenHere = ordered.some(
    (block) => block.page === open && partsOf(block).some((part) => part.label.id === chosen),
  );
  useEffect(() => {
    if (!isHere || isChosenHere) return;
    const mark = `[data-page="${open}"]`;
    const wait = setTimeout(() => root.current?.querySelector(mark)?.scrollIntoView(), 200);
    return () => clearTimeout(wait);
  }, [open, isHere, isChosenHere]);

  const show = (block: Block) => (
    <BlockView
      key={block.label.id}
      block={block}
      chosen={partsOf(block).some((part) => part.label.id === chosen) ? chosen : null}
      isEditing={editing !== null && partsOf(block).some((part) => part.label.id === editing)}
      isBeingRead={!!reading && partsOf(block).some((part) => reading.has(part.label.id))}
      onPick={(label) => {
        if (chosen === label.id && !readOnly) setEditing(label.id);
        else viewer.open(label);
      }}
      onEdit={(label) => {
        if (readOnly) return;
        viewer.open(label);
        setEditing(label.id);
      }}
      onDone={() => setEditing(null)}
    />
  );
  let page = -1;
  return (
    <section
      ref={root}
      aria-label="The document as it comes out"
      className={cn("flex min-w-0 flex-col bg-surface", className)}
    >
      <header className="flex h-10 shrink-0 items-center gap-2 border-b pr-1.5 pl-5 text-caption text-ink-3">
        <p className="min-w-0 flex-1 truncate">
          {small
            ? !readOnly && "Tap a block twice to correct it"
            : `Click a block to see where it is${readOnly ? "" : ", and again to correct it"}`}
        </p>
        <IconButton icon={X} label="Close the text" keys="shift+d" size="xs" onClick={onClose} />
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pt-4 pb-16">
        <div className="mx-auto max-w-[42rem]">
          {!ordered.length && !loose.length && (
            <p className="mt-10 text-pretty text-body text-ink-2">
              The text of the document builds up here, from the blocks that are labeled on its
              pages.
            </p>
          )}
          {ordered.map((block) => {
            const turns = block.page !== page;
            page = block.page;
            return (
              <Fragment key={block.label.id}>
                {turns && viewer.pages.count > 1 && <PageMark page={page} />}
                {show(block)}
              </Fragment>
            );
          })}
          {loose.length > 0 && (
            <>
              <h3
                className={cn("font-[620] text-body", ordered.length > 0 && "mt-10 border-t pt-5")}
              >
                Without a place in the reading order
              </h3>
              <p className="mt-1 mb-3 text-pretty text-ink-2 text-small">
                {plural(loose.length, "block")} {loose.length === 1 ? "comes" : "come"} out at the
                end. Choose Reading order and click the blocks in the order in which they are read.
              </p>
              {loose.map(show)}
            </>
          )}
          {aside.length > 0 && (
            <p className="mt-10 border-t pt-4 text-ink-3 text-small">
              {plural(
                aside.length,
                "header, footer or page number",
                "headers, footers and page numbers",
              )}{" "}
              {aside.length === 1 ? "is" : "are"} left out.{" "}
              <TextButton onClick={() => setWithAside(!withAside)}>
                {withAside ? "Hide them" : "Show them"}
              </TextButton>
            </p>
          )}
          {withAside && <div className="mt-3">{aside.map(show)}</div>}
        </div>
      </div>
    </section>
  );
}

const PageMark = ({ page }: { page: number }) => (
  <p
    data-page={page}
    className="num mt-6 mb-2 flex items-center gap-3 text-caption text-ink-3 first:mt-0"
  >
    Page {page + 1}
    <span aria-hidden className="h-px flex-1 bg-line" />
  </p>
);

function BlockView({
  block,
  chosen,
  isEditing,
  isBeingRead,
  onPick,
  onEdit,
  onDone,
}: {
  block: Block;
  /** The part of it that is selected. */
  chosen: string | null;
  isEditing: boolean;
  isBeingRead: boolean;
  onPick: (label: Label) => void;
  onEdit: (label: Label) => void;
  onDone: () => void;
}) {
  const session = useSession();
  const box = useRef<HTMLDivElement>(null);
  const { role, label } = block;
  const parts = partsOf(block);
  const isTable = role === "table" && !!tableIn(block.text);
  const canEdit = !!block.field;
  const wasEditing = useRef(false);
  useEffect(() => {
    if (wasEditing.current && !isEditing && document.activeElement === document.body)
      box.current?.focus({ preventScroll: true });
    wasEditing.current = isEditing;
  }, [isEditing]);
  return (
    <div
      ref={box}
      role="group"
      aria-label={`${CALLED[role]}, page ${block.page + 1}`}
      aria-current={chosen ? "true" : undefined}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: Enter corrects it
      tabIndex={0}
      data-parts={parts.map((part) => part.label.id).join(" ")}
      onClick={(event) => {
        if (isEditing || getSelection()?.toString()) return;
        const part = (event.target as Element).closest<HTMLElement>("[data-part]")?.dataset.part;
        onPick(parts.find((p) => p.label.id === part)?.label ?? label);
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && isEditing) onDone();
        else if (event.key === "Enter" && event.target === box.current && canEdit) onEdit(label);
        else return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onPointerEnter={() => session.hover(label.id)}
      onPointerLeave={() => session.hover(null)}
      className={cn(
        "-mx-2.5 relative cursor-pointer rounded-sm px-2.5 py-1.5 text-reading outline-none transition-colors [content-visibility:auto] [contain-intrinsic-size:auto_3rem]",
        "focus-visible:ring-2 focus-visible:ring-accent",
        chosen ? "bg-accent-soft" : "hover:bg-hover",
        role === "heading" && "mt-4",
        role === "title" && "mt-2 mb-1",
        LOOKS[role],
      )}
    >
      {isEditing && !isTable && canEdit ? (
        <EditText parts={parts} first={chosen ?? label.id} role={role} onDone={onDone} />
      ) : (
        <Content block={block} isEditing={isEditing} isBeingRead={isBeingRead} />
      )}
    </div>
  );
}

function Content({
  block,
  isEditing,
  isBeingRead,
}: {
  block: Block;
  isEditing: boolean;
  isBeingRead: boolean;
}) {
  const { role } = block;
  const text = role === "code" ? block.text : whole(block);
  if (role === "picture") {
    const { w = 4, h = 3 } = block.label.data as { w?: number; h?: number };
    return (
      <div
        className="flex max-h-64 min-h-16 w-full max-w-full items-center justify-center gap-2 rounded-md bg-sunken text-ink-3 text-small"
        style={{ aspectRatio: `${w} / ${h}` }}
      >
        <Image aria-hidden className="size-4" />
        Picture on page {block.page + 1}
      </div>
    );
  }
  if (isBeingRead && !text) return <p className="animate-pulse text-ink-3">Reading</p>;
  if (!text)
    return (
      <p className="text-ink-3">
        {CALLED[role]} without text{role === "table" && " yet"}
      </p>
    );
  if (role === "title") return <h1 dir="auto">{inline(text)}</h1>;
  if (role === "heading") return <h2 dir="auto">{inline(text)}</h2>;
  if (role === "formula") {
    const tex = latexOf(block.text);
    return (
      <div className="overflow-x-auto py-1 text-center">
        <Suspense fallback={tex}>
          <Formula source={tex} tex={tex} display />
        </Suspense>
      </div>
    );
  }
  const rows = role === "table" && tableIn(block.text);
  if (rows) return <Table block={block} rows={rows} isEditing={isEditing} />;
  if (role === "list")
    return (
      <ul dir="auto" className="space-y-1">
        {itemsIn(block).map((item, n) => (
          <li key={n} className="flex gap-2.5">
            <span aria-hidden className="num min-w-4 shrink-0 text-right text-ink-3">
              {item.number === null ? "\u2022" : `${item.number}.`}
            </span>
            <span className="min-w-0">{inline(item.text)}</span>
          </li>
        ))}
      </ul>
    );
  // Parts on later pages stay places of their own, which a click leads to.
  const parts = partsOf(block);
  return (
    <p dir="auto" className="whitespace-pre-line">
      {parts.length === 1
        ? inline(text)
        : parts.map((part, n) => (
            <span key={part.label.id} data-part={part.label.id}>
              {n > 0 && (
                <span className="num mx-1 text-caption text-ink-3">page {part.page + 1}</span>
              )}
              {inline(whole({ ...part, joined: [] }))}{" "}
            </span>
          ))}
    </p>
  );
}

const inline = (text: string): ReactNode =>
  runsIn(text).map((run, n) =>
    run.isFormula ? (
      <Suspense key={n} fallback={run.text}>
        <Formula source={run.text} tex={run.text} display={false} />
      </Suspense>
    ) : (
      run.text
    ),
  );

/** Changes what is written in a label, as one step to undo while somebody types. */
function useWriting() {
  const session = useSession();
  return ({ label, field }: Block, text: string) => {
    const now = session.state.labels.get(label.id);
    if (!now || !field) return;
    const { [field.id]: _, ...rest } = now.attributes;
    session.update(
      label.id,
      { attributes: text ? { ...rest, [field.id]: text } : rest },
      `attribute:${label.id}:${field.id}`,
    );
  };
}

function EditText({
  parts,
  first,
  role,
  onDone,
}: {
  parts: Block[];
  /** The part that the caret goes to. */
  first: string;
  role: Role;
  onDone: () => void;
}) {
  const write = useWriting();
  const box = useRef<HTMLDivElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when it opens
  useLayoutEffect(() => {
    const area = box.current?.querySelector<HTMLTextAreaElement>(
      `[data-text="${CSS.escape(first)}"]`,
    );
    area?.focus({ preventScroll: true });
    area?.setSelectionRange(area.value.length, area.value.length);
  }, []);
  return (
    <div
      ref={box}
      role="group"
      aria-label="What it says"
      className="space-y-2"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) onDone();
      }}
    >
      {parts.map((part) => (
        <Textarea
          key={part.label.id}
          data-text={part.label.id}
          rows={1}
          aria-label={`${CALLED[role]} on page ${part.page + 1}`}
          placeholder="Type what it says"
          spellCheck={false}
          value={part.text}
          onChange={(event) => write(part, event.target.value)}
          className={cn(
            "bg-surface px-2.5 py-1.5 font-normal text-reading",
            (role === "formula" || role === "code") && "font-mono text-small",
          )}
        />
      ))}
      {role === "formula" && parts[0]!.text && (
        <div className="overflow-x-auto py-1 text-center">
          <Suspense fallback={null}>
            <Formula source={latexOf(parts[0]!.text)} tex={latexOf(parts[0]!.text)} display />
          </Suspense>
        </div>
      )}
    </div>
  );
}

/** A table as it is printed. To correct it, people type into its cells. */
function Table({
  block,
  rows,
  isEditing,
}: {
  block: Block;
  rows: readonly (readonly Cell[])[];
  isEditing: boolean;
}) {
  const write = useWriting();
  const table = useRef<HTMLTableElement>(null);
  useEffect(() => {
    if (isEditing && !table.current?.contains(document.activeElement))
      table.current?.querySelector<HTMLElement>("[contenteditable]")?.focus();
  }, [isEditing]);
  return (
    <div className="overflow-x-auto py-1">
      <table ref={table} className="border-collapse text-small">
        <tbody>
          {rows.map((row, r) => (
            <tr key={r}>
              {row.map((cell, c) => {
                const Name = cell.isHeader ? "th" : "td";
                return (
                  <Name
                    key={c}
                    colSpan={cell.wide}
                    rowSpan={cell.high}
                    className={cn(
                      "border border-line-2 px-2 py-1 text-left align-top",
                      cell.isHeader ? "font-[620]" : "font-normal",
                    )}
                  >
                    {isEditing ? (
                      <CellText
                        text={cell.text}
                        label={`Row ${r + 1}, cell ${c + 1}`}
                        onWrite={(text) => write(block, withCell(rows as Cell[][], [r, c], text))}
                      />
                    ) : (
                      inline(cell.text)
                    )}
                  </Name>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function CellText({
  text,
  label,
  onWrite,
}: {
  text: string;
  label: string;
  onWrite: (text: string) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  // The browser writes into it, so it is set only when something else changed the text.
  useLayoutEffect(() => {
    if (box.current && box.current.textContent !== text) box.current.textContent = text;
  }, [text]);
  return (
    // A field would give every column the same width.
    <div
      ref={box}
      role="textbox"
      aria-label={label}
      tabIndex={0}
      contentEditable="plaintext-only"
      suppressContentEditableWarning
      onInput={(event) => onWrite(event.currentTarget.textContent ?? "")}
      className="min-h-5 min-w-6 cursor-text rounded-xs outline-none focus:bg-surface focus:ring-2 focus:ring-accent"
    />
  );
}
