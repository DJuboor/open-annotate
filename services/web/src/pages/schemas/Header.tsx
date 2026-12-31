/** The line above a label schema: its name, whether it is saved, publishing, and news of others. */
import {
  ChevronLeft,
  Copy,
  Ellipsis,
  Plus,
  Redo2,
  RotateCcw,
  Trash2,
  Undo2,
  Users,
} from "lucide-react";
import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { http, refresh } from "@/api/client";
import { cn } from "@/lib/cn";
import {
  Button,
  Heading,
  IconButton,
  Menu,
  Notice,
  Segmented,
  TextButton,
  toast,
  toastError,
} from "@/ui";
import { contentsOf, deleteSchema, useCreate } from "./create";
import { useDesigner } from "./designer";
import { useDraft, useDraftState } from "./draft";
import { complete } from "./edits";
import { differing } from "./merge";

export type View = "design" | "preview" | "versions" | "code";

const SAVING = {
  saved: "Draft saved",
  unsaved: "Saving…",
  saving: "Saving…",
  offline: "Not saved, trying again",
  refused: "Not saved",
};

export function Header({
  view,
  onView,
  wide,
}: {
  view: View;
  onView: (view: View) => void;
  /** The preview stands next to the rest and is no view of its own. */
  wide: boolean;
}) {
  const draft = useDraft();
  const { small } = useDesigner();
  const detail = useDraftState((s) => s.detail);
  const saving = useDraftState((s) => s.saving);
  const error = useDraftState((s) => s.error);
  const canUndo = useDraftState((s) => s.canUndo);
  const canRedo = useDraftState((s) => s.canRedo);
  const version = detail.latest_version;
  const pending = usePending();
  const status = !pending
    ? `Version ${version}`
    : saving === "saved"
      ? version
        ? `Draft saved, version ${version} is in use`
        : SAVING.saved
      : SAVING[saving];
  return (
    <header className="grid shrink-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 px-2.5 pt-2.5 pb-2 lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
      <div className="flex min-w-0 items-center gap-1">
        <Link
          to="/schemas"
          aria-label="Label schemas"
          title="Label schemas"
          className="grid size-9 shrink-0 place-items-center rounded-sm text-ink-3 hover:bg-hover hover:text-ink pointer-coarse:size-11"
        >
          <ChevronLeft className="size-5" aria-hidden />
        </Link>
        <div className="min-w-0">
          <Name key={detail.name} />
          <p
            role="status"
            title={error ?? undefined}
            data-saving={saving}
            className={cn(
              "truncate px-1.5 text-caption",
              saving === "offline" || saving === "refused" ? "text-bad" : "text-ink-3",
            )}
          >
            {status}
          </p>
        </div>
      </div>
      <div className="max-lg:order-last max-lg:col-span-2 max-sm:[&>*]:flex max-sm:[&>*]:w-full max-sm:[&_button]:flex-1">
        <Segmented
          aria-label="View"
          value={view}
          onChange={onView}
          options={[
            { value: "design", label: "Design" },
            ...(wide ? [] : [{ value: "preview" as const, label: "Preview" }]),
            { value: "versions", label: "Versions" },
            { value: "code", label: "Code" },
          ]}
        />
      </div>
      <div className="flex items-center justify-end gap-1">
        {!draft.readOnly && !small && view !== "versions" && view !== "code" && (
          <>
            <IconButton
              icon={Undo2}
              label="Undo"
              keys="mod+z"
              disabled={!canUndo}
              onClick={() => draft.undo()}
            />
            <IconButton
              icon={Redo2}
              label="Redo"
              keys="mod+shift+z"
              disabled={!canRedo}
              onClick={() => draft.redo()}
            />
          </>
        )}
        {!draft.readOnly && <More pending={pending} />}
        {!draft.readOnly && !small && view !== "versions" && (
          <PublishButton onClick={() => onView("versions")} />
        )}
      </div>
    </header>
  );
}

/** Whether there is something that no version has yet. */
export const usePending = (): boolean =>
  useDraftState((s) => s.detail.has_draft || s.saving !== "saved");

/** Goes to where it says what changes and what is wrong, and where it is published. */
export function PublishButton({ onClick }: { onClick: () => void }) {
  const pending = usePending();
  const problems = useDraftState((s) => s.problems.length);
  return (
    <Button
      variant="primary"
      className="ml-1"
      disabled={!pending}
      title={pending ? undefined : "Nothing changed since the last version"}
      onClick={onClick}
    >
      Publish
      {problems > 0 && <span className="num opacity-70">{problems} to correct</span>}
    </Button>
  );
}

function More({ pending }: { pending: boolean }) {
  const draft = useDraft();
  const go = useNavigate();
  const { create } = useCreate();
  const { modality } = useDesigner();
  const detail = useDraftState((s) => s.detail);
  const version = detail.latest_version;
  return (
    <Menu
      trigger={<IconButton icon={Ellipsis} label="More" />}
      items={[
        version > 0 && {
          label: "New project with it",
          icon: Plus,
          onSelect: () => go(`/projects/new?schema=${detail.id}`),
        },
        {
          label: "Make a copy",
          icon: Copy,
          onSelect: () =>
            void draft
              .flush()
              .then(() => contentsOf(detail.id))
              .then((schema) => create(`Copy of ${detail.name}`, schema, { modality }), toastError),
        },
        version > 0 &&
          pending && {
            label: `Go back to version ${version}`,
            icon: RotateCcw,
            onSelect: () => {
              draft.change(() => complete(draft.latest));
              toast(`The draft is what version ${version} is`, draft.undoLast);
            },
          },
        "line",
        {
          label: "Delete",
          icon: Trash2,
          danger: true,
          onSelect: () =>
            void deleteSchema(detail).then((gone) => {
              if (gone) go("/schemas");
            }),
        },
      ]}
    />
  );
}

function Name() {
  const draft = useDraft();
  const { id, name } = useDraftState((s) => s.detail);
  const [text, setText] = useState(name);
  const save = async () => {
    const next = text.trim();
    if (!next || next === name) return setText(name);
    try {
      await http.PATCH("/ontologies/{ontology_id}", {
        params: { path: { ontology_id: id } },
        body: { name: next },
      });
      draft.described({ name: next });
      void refresh("/orgs/{org_id}/ontologies");
    } catch (error) {
      setText(name);
      toastError(error);
    }
  };
  if (draft.readOnly)
    return <Heading className="truncate px-1.5 font-[620] text-reading">{name}</Heading>;
  return (
    <Heading className="min-w-0">
      <input
        aria-label="Name of the label schema"
        value={text}
        maxLength={200}
        onChange={(e) => setText(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
          if (e.key === "Escape") {
            setText(name);
            requestAnimationFrame(() => (document.activeElement as HTMLElement | null)?.blur());
          }
        }}
        className="field-sizing-content h-6.5 min-w-12 max-w-full truncate rounded-xs border border-transparent bg-transparent px-1.5 font-[620] text-reading outline-none hover:border-line focus:border-accent"
      />
    </Heading>
  );
}

/** What somebody else did to the draft at the same time. */
export function Together() {
  const draft = useDraft();
  const clash = useDraftState((s) => s.clash);
  const news = useDraftState((s) => s.news);
  const error = useDraftState((s) => (s.saving === "refused" ? s.error : null));
  if (!clash && !news && !error) return null;
  return (
    <div className="shrink-0 space-y-2 px-4 pb-2.5">
      {error && (
        <Notice tone="bad" title="The last changes are not saved">
          {error}
        </Notice>
      )}
      {clash && (
        <Notice
          tone="warn"
          title={`${clash.who} changed the same things. Yours are not saved until you decide.`}
          action={
            <span className="flex shrink-0 gap-2">
              <Button size="sm" onClick={() => draft.decide("theirs")}>
                Take theirs
              </Button>
              <Button size="sm" onClick={() => draft.decide("mine")}>
                Keep mine
              </Button>
            </span>
          }
        >
          <ul className="mt-1 space-y-0.5">
            {clash.clashes.slice(0, 6).map((c) => {
              const thing = (c.mine ?? c.theirs)!;
              return (
                <li key={`${c.part} ${c.id}`}>
                  “{"title" in thing ? thing.title : thing.name}”: {differing(c)}
                </li>
              );
            })}
            {clash.clashes.length > 6 && <li>and {clash.clashes.length - 6} more</li>}
          </ul>
        </Notice>
      )}
      {news && !clash && (
        <p className="flex items-center gap-2 text-small">
          <Users className="size-4 shrink-0 text-ink-3" strokeWidth={1.75} aria-hidden />
          <span className="min-w-0">
            {news.who} {news.what.slice(0, 3).join(", ")}
            {news.what.length > 3 && `, and ${news.what.length - 3} more`}. It is part of the draft
            now.
          </span>
          <TextButton onClick={() => draft.dismissNews()}>OK</TextButton>
        </p>
      )}
    </div>
  );
}
