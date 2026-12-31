/** A group of questions. With points it is a rubric, whose score annotators see while they answer. */
import { ArrowUpRight, X } from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { count } from "@/lib/format";
import { IconButton, Input, Textarea } from "@/ui";
import { AddLine, FormHead, FormPart, ProblemMark, useDesigner, useSettle } from "./designer";
import { problemsAt, useDraft, useDraftState } from "./draft";
import { idsIn, moveBefore, type Question, without } from "./edits";
import { Grip, orderLook, useOrder } from "./order";
import { Weight } from "./QuestionForm";
import { criteriaFrom, TYPES } from "./questions";

export function GroupForm({ id: group }: { id: string }) {
  const draft = useDraft();
  const settle = useSettle();
  const { show, modality } = useDesigner();
  const all = useDraftState((s) => s.schema.questions);
  const problems = useDraftState((s) => s.problems);
  const box = useRef<HTMLDivElement>(null);
  const [name, setName] = useState(group);
  useEffect(() => setName(group), [group]);
  const some = all.filter((q) => q.group === group);
  const best = some.reduce((sum, q) => sum + Math.max(q.weight ?? 0, 0), 0);
  const worst = some.reduce((sum, q) => sum + Math.min(q.weight ?? 0, 0), 0);

  const rename = () => {
    const next = name.trim();
    if (!next || next === group || all.some((q) => q.group === next)) return setName(group);
    draft.change((s) => ({
      ...s,
      questions: s.questions.map((q) => (q.group === group ? { ...q, group: next } : q)),
    }));
    show("group", next);
  };
  const edit = (id: string, part: Partial<Question>, key?: string) =>
    draft.update("questions", id, (t) => ({ ...(t as Question), ...part }), key);
  const add = (text: string) =>
    draft.change((s) => {
      const scope = some[0]?.scope ?? (modality === "chat" ? "response" : "item");
      const made = criteriaFrom(text, idsIn(s), { group, scope });
      const place = s.questions.findLastIndex((q) => q.group === group);
      const at = place < 0 ? s.questions.length : place + 1;
      return { ...s, questions: [...s.questions.slice(0, at), ...made, ...s.questions.slice(at)] };
    });
  const move = (from: number, to: number) => {
    const last = all[all.indexOf(some.at(-1)!) + 1];
    const before = some.filter((_, i) => i !== from)[to] ?? last;
    draft.change((s) => ({
      ...s,
      questions: moveBefore(s.questions, new Set([some[from]!.id]), before?.id ?? null),
    }));
  };
  const order = useOrder(move);
  const onKeyDown = (e: KeyboardEvent<HTMLElement>, i: number) => {
    const step = { ArrowDown: 1, ArrowUp: -1, Enter: 1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const rows = box.current!.querySelectorAll<HTMLTextAreaElement>("[data-row]");
    if (e.altKey && e.key !== "Enter") {
      if (!some[i + step]) return;
      move(i, i + step);
      requestAnimationFrame(() =>
        box.current?.querySelectorAll<HTMLTextAreaElement>("[data-row]")[i + step]?.focus(),
      );
    } else if (rows[i + step]) rows[i + step]!.focus();
    else if (e.key === "Enter") box.current!.querySelector<HTMLElement>("[data-add]")?.focus();
  };

  return (
    <div ref={box}>
      <FormHead>
        <Input
          data-name
          aria-label="Name of the group"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onBlur={rename}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
          }}
          className="font-medium"
        />
        <p className="mt-2 text-ink-3 text-small">
          Give points to what a good answer has, and points below zero to what it must not have.
          People see the score while they answer.
        </p>
      </FormHead>
      <FormPart
        title="Criteria"
        actions={
          (best > 0 || worst < 0) && (
            <span className="num text-ink-2 text-small" data-best>
              {count(best)} points at best
              {worst < 0 && `, up to ${count(-worst)} taken off`}
            </span>
          )
        }
      >
        {some.length > 0 && (
          <ul className="mb-2 space-y-1.5">
            {some.map((q, i) => {
              const problem = problemsAt(problems, `questions.${all.indexOf(q)}`)[0];
              return (
                <li
                  key={i}
                  className={cn(
                    "group/row flex items-start gap-1",
                    orderLook(order, i, some.length),
                  )}
                >
                  <Grip order={order} index={i} />
                  <span className="w-14 shrink-0 [&_input]:px-2">
                    <Weight
                      label={`Points for ${q.title}`}
                      value={q.weight}
                      onChange={(weight) => edit(q.id, { weight }, `weight:${q.id}`)}
                    />
                  </span>
                  <Textarea
                    data-row
                    rows={1}
                    aria-label={`Criterion ${i + 1}`}
                    title={TYPES[q.type].name}
                    value={q.title}
                    onChange={(e) =>
                      edit(q.id, { title: e.target.value }, `name:questions:${q.id}`)
                    }
                    onBlur={() => settle("questions", q.id)}
                    onKeyDown={(e) => onKeyDown(e, i)}
                    className="min-h-8 px-2.5 py-1 text-small"
                  />
                  {problem && <ProblemMark message={problem.message} />}
                  <IconButton
                    icon={ArrowUpRight}
                    size="xs"
                    label="Open the question"
                    onClick={() => show("questions", q.id)}
                  />
                  <IconButton
                    icon={X}
                    size="xs"
                    label={`Remove ${q.title}`}
                    onClick={() => draft.change((s) => without(s, "questions", new Set([q.id])))}
                    className="in-[fieldset:disabled]:hidden opacity-0 focus-visible:opacity-100 group-hover/row:opacity-100 pointer-coarse:opacity-100"
                  />
                </li>
              );
            })}
          </ul>
        )}
        <AddLine
          autoFocus={!some.length}
          aria-label="Add a criterion"
          placeholder="Add a criterion, such as “+5 Names a source”"
          onAdd={add}
          onLines={add}
        />
        <p className="mt-1.5 px-0.5 text-caption text-ink-3">
          Paste a list to add many at once. Points can stand before or after: “-10 Is rude”, “Is
          clear (3)”.
        </p>
      </FormPart>
    </div>
  );
}
