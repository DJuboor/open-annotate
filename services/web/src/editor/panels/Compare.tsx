/**
 * For reviewers: what people said differently, and who they are. A difference leads to its place,
 * where it is decided, see review/ReviewBar.tsx. A face shows everything that this person labeled.
 */
import { Sparkles } from "lucide-react";
import { type ReactNode, useEffect, useRef } from "react";
import { http, type Schemas } from "@/api/client";
import { duration, plural } from "@/lib/format";
import { Avatar, confirm, Info, Menu, Swatch, TextButton, Tooltip, toastError } from "@/ui";
import { type Author, whoMade } from "../authors";
import { useEditor, useSession, useUndecided } from "../context";
import { useEditorActions, useSmall } from "../Frame";
import { handOver } from "../queue";
import { useReview } from "../review/hooks";
import { askedOf, type Standing, standingOf } from "../review/review";
import { Sign } from "../review/Sign";
import type { Dispute } from "../review/versions";
import { useWorded } from "../review/words";
import { Card } from "./Section";

const FACES = 5; // so many fit beside the title

export function Compare() {
  const session = useSession();
  const { review } = session;
  const { others, work } = useEditor((s) => s.workspace);
  const comparing = useEditor((s) => s.comparing);
  const readOnly = useEditor((s) => s.readOnly);
  const undecided = useUndecided();
  const small = useSmall();
  const state = useReview((s) => s);
  if (!others.length) return null;
  const people = whoMade(others);
  const all = [...people.values()];
  const asked = askedOf(review?.disputes ?? [], state);
  const listed = asked.filter((d) => d.about !== "answer");
  const chosen = others.find((s) => s.assignment_id === comparing);
  const [only] = others.length === 1 ? others : [];
  const show = (id: string | null) => {
    review?.go(null);
    session.compare(id);
  };
  const count = plural(asked.length, "difference");
  const title = review ? (
    !asked.length ? (
      "All agree"
    ) : small && readOnly && !state.open ? (
      <TextButton onClick={() => review.goOn()}>{count}</TextButton>
    ) : (
      count
    )
  ) : only ? (
    <>
      {people.get(only.assignment_id)!.name}
      <span className="num ml-2 font-normal text-ink-3">{amountOf(only)}</span>
    </>
  ) : (
    "Labels of"
  );
  return (
    <Card
      className="shrink-0"
      title={
        undecided && !work ? (
          <span className="flex items-center gap-1.5">
            {title}
            <Info>{`Nobody has decided yet. These are the labels of ${people.get(undecided.assignment_id)!.name}.`}</Info>
          </span>
        ) : (
          title
        )
      }
      actions={
        <span className="flex gap-0.5 pr-1">
          {all.slice(0, all.length > FACES ? FACES - 1 : FACES).map((author) => (
            <Face
              key={author.id}
              author={author}
              isOn={author.id === comparing}
              onClick={() => show(author.id === comparing ? null : author.id)}
            />
          ))}
          {all.length > FACES && (
            <Menu
              trigger={
                <TextButton className="num px-1" aria-label="More people">
                  +{all.length - FACES + 1}
                </TextButton>
              }
              items={all
                .slice(FACES - 1)
                .map(({ id, name }) => ({ label: name, onSelect: () => show(id) }))}
            />
          )}
        </span>
      }
    >
      {chosen && (
        <p className="num flex items-baseline gap-3 px-3.5 pb-2.5 text-ink-2 text-small">
          <span className="min-w-0 flex-1 truncate">
            {!only && `${people.get(chosen.assignment_id)!.short} · ${amountOf(chosen)}`}
          </span>
          {work?.stage === "review" && session.stage === "review" && chosen.stage !== "review" && (
            <UseThese id={chosen.assignment_id} />
          )}
        </p>
      )}
      {/* A single one is in the bar already, and answers have a sign where they are given. */}
      {asked.length > 1 && listed.length > 0 && !chosen && (
        <ul className="max-h-68 space-y-px overflow-y-auto px-1.5 pb-1.5">
          {listed.map((dispute) => (
            <Row
              key={dispute.id}
              dispute={dispute}
              standing={standingOf(dispute, state)}
              isOpen={dispute.id === state.open}
            />
          ))}
        </ul>
      )}
    </Card>
  );
}

/** How much somebody labeled, and in which time. */
const amountOf = ({ annotations, active_ms }: Schemas["LabelSet"]): string =>
  [plural(annotations.length, "label"), active_ms > 0 && duration(active_ms)]
    .filter(Boolean)
    .join(" · ");

function Face({ author, isOn, onClick }: { author: Author; isOn: boolean; onClick: () => void }) {
  return (
    <Tooltip content={isOn ? `Hide ${author.short}` : `Show ${author.name}`}>
      <button
        type="button"
        aria-pressed={isOn}
        aria-label={`Labels of ${author.name}`}
        onClick={onClick}
        className="grid size-7 place-items-center rounded-full outline-offset-0 ring-accent ring-inset transition-shadow hover:bg-hover aria-pressed:ring-2 pointer-coarse:size-11"
      >
        {author.isModel ? (
          <Sparkles className="size-3.5 text-ink-3" aria-hidden />
        ) : (
          <Avatar name={author.name} size="sm" isOnlyName={author.isOnlyName} />
        )}
      </button>
    </Tooltip>
  );
}

/** Begins the review again, with the labels of one person. */
function UseThese({ id }: { id: string }): ReactNode {
  const session = useSession();
  const { reload } = useEditorActions();
  const taskId = useEditor((s) => s.workspace.task.id);
  const start = async () => {
    if (session.state.canUndo) {
      const sure = await confirm({
        title: "Use these labels?",
        body: "What you changed in this review is discarded.",
        action: "Use these",
      });
      if (!sure) return;
    }
    await session.flush();
    const { data } = await http.POST("/tasks/{task_id}/base/{assignment_id}", {
      params: { path: { task_id: taskId, assignment_id: id } },
    });
    handOver(data!, true);
    reload();
  };
  return (
    <Tooltip content="Start the review from these labels">
      <TextButton onClick={() => void start().catch(toastError)}>Use these</TextButton>
    </Tooltip>
  );
}

function Row({
  dispute,
  standing,
  isOpen,
}: {
  dispute: Dispute;
  standing: Standing;
  isOpen: boolean;
}) {
  const { review } = useSession();
  const small = useSmall();
  const { title, thing } = useWorded(review!, dispute);
  const row = useRef<HTMLButtonElement>(null);
  // On a phone the list is in the sheet, which stays where it is.
  useEffect(() => {
    if (isOpen && !small) row.current?.scrollIntoView({ block: "nearest" });
  }, [isOpen, small]);
  const marked = dispute.said.find((v) => v.value !== null)?.by ?? [];
  const isThere = dispute.about === "there";
  const only = isThere
    ? marked.length > 1
      ? `${marked.length} of ${dispute.said.flatMap((v) => v.by).length}`
      : `Only ${review!.namesOf(marked)}`
    : null;
  return (
    <li>
      <button
        ref={row}
        type="button"
        aria-current={isOpen || undefined}
        onClick={() => review!.go(isOpen ? null : dispute.id)}
        className="flex min-h-8 w-full items-center gap-2 rounded-sm px-2 text-left transition-colors hover:bg-hover aria-[current]:bg-accent-soft pointer-coarse:min-h-11"
      >
        <Sign standing={standing} />
        {thing?.color && <Swatch color={thing.color} />}
        <span className="min-w-0 flex-1 truncate">{thing?.name ?? title}</span>
        {thing && <span className="shrink-0 text-ink-2">{only ?? title}</span>}
      </button>
    </li>
  );
}
