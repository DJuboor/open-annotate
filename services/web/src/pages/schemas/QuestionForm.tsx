/** One question, or several at once: its wording, how it is answered, about what, and when. */
import { Copy, Ellipsis, Trash2 } from "lucide-react";
import { useMemo } from "react";
import { ChoiceButton } from "@/editor/panels";
import { cn } from "@/lib/cn";
import { listed, plural } from "@/lib/format";
import { answersOf, comparedInWords, comparisons } from "@/lib/labels";
import {
  Button,
  Checkbox,
  Combobox,
  Field,
  IconButton,
  Input,
  Menu,
  Segmented,
  Select,
  Textarea,
} from "@/ui";
import {
  Fold,
  FormHead,
  FormPart,
  Tools,
  useDesigner,
  useProblem,
  useRemove,
  useSettle,
  Wrong,
} from "./designer";
import { publishedBelow, useDraft, useDraftState } from "./draft";
import { idFor, idsIn, moveValues, type Question } from "./edits";
import { OptionList, ShownWhen, whenOf } from "./fields";
import { TYPES } from "./questions";

type Type = Question["type"];
type Scope = NonNullable<Question["scope"]>;

/** What is asked once about a whole conversation. */
const ABOUT_ALL: Type[] = ["preference", "ranking", "rubric"];
const SCOPES: { value: Scope; label: string }[] = [
  { value: "item", label: "The whole conversation" },
  { value: "message", label: "Each message" },
  { value: "response", label: "Each response" },
  { value: "context", label: "Each context document" },
  { value: "criterion", label: "Each criterion of its rubric" },
];

export function QuestionForm({ ids }: { ids: ReadonlySet<string> }) {
  const all = useDraftState((s) => s.schema.questions);
  const chosen = useMemo(() => all.filter((q) => ids.has(q.id)), [all, ids]);
  const first = chosen[0];
  if (!first) return null;
  if (chosen.length > 1) return <Many questions={chosen} ids={ids} />;
  return <One item={first} index={all.indexOf(first)} />;
}

function One({ item: q, index }: { item: Question; index: number }) {
  const draft = useDraft();
  const settle = useSettle();
  const { modality, show } = useDesigner();
  const remove = useRemove();
  const all = useDraftState((s) => s.schema.questions);
  const at = `questions.${index}`;
  const titleProblem = useProblem(`${at}.title`);
  const idProblem = useProblem(`${at}.id`);
  const optionsProblem = useProblem(`${at}.options`, true);
  const scaleProblem = useProblem(`${at}.max`);
  const scopeProblem = useProblem(`${at}.scope`);
  const whenProblem = useProblem(`${at}.show_if`, true);
  const scope = q.scope ?? "item";
  const edit = (part: Partial<Question>, key?: string) =>
    draft.update("questions", q.id, (t) => ({ ...(t as Question), ...part }), key);
  const chat = modality === "chat" || scope !== "item";
  const types = (Object.keys(TYPES) as Type[]).filter(
    (t) => chat || !ABOUT_ALL.includes(t) || t === q.type,
  );
  const others = all.filter(
    (o) => o.id !== q.id && ((o.scope ?? "item") === "item" || o.scope === scope),
  );
  const list = q.type === "select" || q.type === "multiselect";

  const insert = (made: Question) => {
    draft.change((s) => {
      const place = s.questions.findIndex((t) => t.id === q.id) + 1;
      return {
        ...s,
        questions: [...s.questions.slice(0, place), made, ...s.questions.slice(place)],
      };
    });
    show("questions", made.id);
  };
  const followUp = (value: boolean) => {
    insert({
      id: idFor(value ? "What exactly" : "What is wrong", idsIn(draft.schema)),
      title: value ? "What exactly?" : "What is wrong?",
      type: "text",
      required: true,
      group: q.group,
      scope,
      show_if: { field: q.id, any_of: [value] },
    });
    requestAnimationFrame(() => document.querySelector<HTMLInputElement>("[data-name]")?.select());
  };

  return (
    <>
      <FormHead>
        <div className="flex items-start gap-2">
          <Textarea
            data-name
            rows={1}
            aria-label="Question"
            aria-invalid={!!(titleProblem ?? idProblem) || undefined}
            placeholder="What do you want to know?"
            value={q.title}
            onChange={(e) =>
              edit({ title: e.target.value.replace(/\n/g, " ") }, `name:questions:${q.id}`)
            }
            onKeyDown={(e) => {
              if (e.key === "Enter") e.preventDefault();
            }}
            onBlur={() => settle("questions", q.id)}
            className="min-h-9 py-1.5 font-medium"
          />
          <Menu
            trigger={<IconButton icon={Ellipsis} size="md" label="More for this question" />}
            items={[
              {
                label: "Duplicate",
                icon: Copy,
                onSelect: () =>
                  insert({
                    ...q,
                    id: idFor(`${q.title} copy`, idsIn(draft.schema)),
                    title: `${q.title} copy`,
                  }),
              },
              {
                label: "Remove",
                icon: Trash2,
                danger: true,
                onSelect: () => remove("questions", new Set([q.id])),
              },
            ]}
          />
        </div>
        <Wrong>{titleProblem ?? idProblem}</Wrong>
      </FormHead>
      <FormPart title="Answer" note={TYPES[q.type].note}>
        <div className="mb-3.5">
          <Tools
            label="Kind of answer"
            isOn={(t) => q.type === t}
            onPick={(t) =>
              edit({
                type: t,
                stop_after: [],
                ...(ABOUT_ALL.includes(t) && { scope: "item" as const }),
                ...(t === "rubric" && { explain: false, group: null, weight: null }),
                ...(t === "rating" && { min: 1, max: 5 }),
                ...((t === "number" || t === "preference") && { min: null, max: null }),
              })
            }
            options={types.map((t) => ({ value: t, ...TYPES[t] }))}
          />
        </div>
        {list && (
          <OptionList
            label="Answer"
            digits
            several={q.type === "multiselect"}
            options={q.options ?? []}
            published={publishedBelow(draft.published, q.id)}
            problem={optionsProblem}
            onChange={(options, moved) =>
              draft.change((s) => {
                const known = new Set<unknown>(options.map((o) => o.id));
                const stop_after = q.stop_after
                  ?.map((v) => moved?.get(String(v)) ?? v)
                  .filter((v) => known.has(v));
                const questions = s.questions.map((t) =>
                  t.id === q.id ? { ...t, options, stop_after } : t,
                );
                return { ...s, questions: moved ? moveValues(questions, q.id, moved) : questions };
              }, `options:${q.id}`)
            }
          />
        )}
        {(q.type === "rating" || q.type === "number") && (
          <Range
            from={q.min}
            to={q.max}
            open={q.type === "number"}
            problem={scaleProblem}
            onChange={(part) => edit(part, `scale:${q.id}`)}
          />
        )}
        {q.type === "preference" && (
          <>
            <Segmented
              aria-label="How much better"
              value={String(q.max ?? 3)}
              onChange={(max) => edit({ max: Number(max), min: -Number(max) })}
              options={[
                { value: "1", label: "Only which" },
                { value: "2", label: "Two steps" },
                { value: "3", label: "Three steps" },
              ]}
            />
            <p className="mt-2 text-ink-3 text-small first-letter:uppercase">
              {listed(
                comparisons(q)
                  .filter((v) => v > 0)
                  .map((v) => comparedInWords(q, v, ["A", "B"]).replace("B is ", "")),
              )}
            </p>
          </>
        )}
        <div className="mt-3.5 space-y-2 pointer-coarse:space-y-3">
          {q.type === "preference" && (
            <Checkbox checked={q.tie ?? true} onChange={(tie) => edit({ tie })}>
              <span className="text-small">Both can be equally good</span>
            </Checkbox>
          )}
          <Checkbox checked={q.required ?? false} onChange={(required) => edit({ required })}>
            <span className="text-small">Has to be answered</span>
          </Checkbox>
          {chat && q.type === "text" && scope !== "context" && (
            <Checkbox checked={q.rewrites ?? false} onChange={(rewrites) => edit({ rewrites })}>
              <span className="text-small">This is a better answer, to train models with</span>
            </Checkbox>
          )}
          {q.type !== "rubric" && (
            <Checkbox checked={q.explain ?? false} onChange={(explain) => edit({ explain })}>
              <span className="text-small">Ask for a reason in writing</span>
            </Checkbox>
          )}
        </div>
      </FormPart>
      {chat && !ABOUT_ALL.includes(q.type) && (
        <Fold
          title="About"
          value={SCOPES.find((s) => s.value === scope)?.label}
          empty={false}
          problem={scopeProblem}
        >
          <Select
            size="sm"
            aria-label="About"
            value={scope}
            onChange={(next) => edit({ scope: next })}
            options={SCOPES}
          />
          <Wrong>{scopeProblem}</Wrong>
          {scope === "message" && <StopsAfter question={q} onChange={edit} />}
          {scope === "criterion" && (
            <div className="mt-2 space-y-3">
              <p className="text-ink-2 text-small">
                Each conversation brings its own criteria, in a field called rubric. People answer
                this about each of them, for every response.
              </p>
              <Checkbox
                checked={q.show_points ?? false}
                onChange={(show_points) => edit({ show_points })}
              >
                <span className="text-small">Show what each one counts, and the score</span>
              </Checkbox>
            </div>
          )}
        </Fold>
      )}
      {(others.length > 0 || q.show_if || q.type === "boolean") && (
        <Fold
          title="Asked"
          value={q.show_if ? whenOf(q.show_if, others) : "Always"}
          empty={!q.show_if}
          problem={whenProblem}
        >
          <div className="space-y-3">
            <ShownWhen
              value={q.show_if}
              others={others}
              problem={whenProblem}
              onChange={(show_if) => edit({ show_if })}
            />
            {q.type === "boolean" && (
              <div className="flex flex-wrap items-center gap-1.5 text-small">
                <span className="mr-1 text-ink-2">Ask something more after</span>
                <Button size="xs" onClick={() => followUp(true)}>
                  Yes
                </Button>
                <Button size="xs" onClick={() => followUp(false)}>
                  No
                </Button>
              </div>
            )}
          </div>
        </Fold>
      )}
      <Fold title="Help" value={q.help || "None"} empty={!q.help}>
        <Textarea
          rows={3}
          aria-label="Help"
          placeholder="How to decide, for the people who label"
          value={q.help ?? ""}
          onChange={(e) => edit({ help: e.target.value || null }, `help:${q.id}`)}
          className="px-2.5 py-1.5 text-small"
        />
      </Fold>
      {scope !== "criterion" && q.type !== "rubric" && (
        <Fold
          title="Group"
          value={
            q.group
              ? `${q.group}${q.weight == null ? "" : `, ${plural(q.weight, "point")}`}`
              : "On its own"
          }
          empty={!q.group}
        >
          <div className={cn("grid gap-2", q.group && "grid-cols-[1fr_6rem]")}>
            <Field label="Together with">
              <GroupChoice value={q.group} onChange={(group) => edit({ group })} />
            </Field>
            {q.group && (
              <Field label="Points">
                <Weight
                  value={q.weight}
                  label="Points"
                  onChange={(weight) => edit({ weight }, `weight:${q.id}`)}
                />
              </Field>
            )}
          </div>
          {q.group && q.weight != null && !scored(q) && (
            <p className="mt-2 text-ink-2 text-small">
              Points count only for yes or no, ratings, and numbers with a lowest and a highest
              answer. This question does not change the score.
            </p>
          )}
        </Fold>
      )}
    </>
  );
}

/** Answers after which the messages that follow are not asked about, such as the first mistake. */
function StopsAfter({
  question,
  onChange,
}: {
  question: Question;
  onChange: (part: Pick<Question, "stop_after">) => void;
}) {
  const answers = answersOf(question);
  const chosen = question.stop_after ?? [];
  if (!answers.length) return null;
  return (
    <div className="mt-3 flex flex-wrap items-center gap-1.5 text-small">
      <p className="basis-full text-ink-2">Stop at the first message that is</p>
      {answers.map(({ value, name }) => (
        <ChoiceButton
          key={String(value)}
          pressed={chosen.includes(value)}
          onClick={() =>
            onChange({
              stop_after: chosen.includes(value)
                ? chosen.filter((v) => v !== value)
                : [...chosen, value],
            })
          }
        >
          {name}
        </ChoiceButton>
      ))}
    </div>
  );
}

const scored = (q: Question): boolean =>
  q.type === "boolean" ||
  ((q.type === "rating" || q.type === "number") && q.min != null && q.max != null);

function GroupChoice({
  value,
  onChange,
}: {
  value: string | null | undefined;
  onChange: (group: string | null) => void;
}) {
  const groups = new Set(useDraftState((s) => s.schema.questions).flatMap((q) => q.group ?? []));
  return (
    <Combobox
      aria-label="Group"
      className="h-9 text-small"
      value={value ?? "none"}
      onChange={(group) => onChange(group === "none" ? null : group)}
      onCreate={(group) => onChange(group.trim())}
      options={[
        { value: "none", text: "No group" },
        ...[...groups].map((group) => ({ value: group, text: group })),
      ]}
    />
  );
}

/** Points of a criterion. Below zero for what should not be there. */
export function Weight({
  value,
  onChange,
  label,
}: {
  value: number | null | undefined;
  onChange: (weight: number | null) => void;
  label: string;
}) {
  return (
    <Input
      type="number"
      step="any"
      size="sm"
      aria-label={label}
      placeholder="None"
      value={value ?? ""}
      onChange={(e) => onChange(e.target.value === "" ? null : e.target.valueAsNumber)}
      className="num"
    />
  );
}

function Range({
  from,
  to,
  open,
  problem,
  onChange,
}: {
  from: number | null | undefined;
  to: number | null | undefined;
  /** Both ends can be left out. */
  open: boolean;
  problem?: string;
  onChange: (part: Pick<Question, "min" | "max">) => void;
}) {
  const value = (text: string) => (text === "" ? null : Number(text));
  return (
    <div>
      <div className="flex items-center gap-2 text-small">
        <span className="text-ink-3">From</span>
        <Input
          type="number"
          size="xs"
          aria-label="Lowest"
          placeholder={open ? "Any" : "1"}
          value={from ?? ""}
          onChange={(e) => onChange({ min: value(e.target.value) })}
          className="num w-20"
        />
        <span className="text-ink-3">to</span>
        <Input
          type="number"
          size="xs"
          aria-label="Highest"
          aria-invalid={!!problem || undefined}
          placeholder={open ? "Any" : "5"}
          value={to ?? ""}
          onChange={(e) => onChange({ max: value(e.target.value) })}
          className="num w-20"
        />
      </div>
      <Wrong>{problem}</Wrong>
    </div>
  );
}

function Many({ questions, ids }: { questions: Question[]; ids: ReadonlySet<string> }) {
  const draft = useDraft();
  const { modality } = useDesigner();
  const remove = useRemove();
  const edit = (part: Partial<Question>) =>
    draft.update("questions", ids, (t) => ({ ...(t as Question), ...part }));
  const all = (test: (q: Question) => boolean | undefined) => questions.every(test);
  const groups = new Set(questions.map((q) => q.group ?? null));
  const scopes = new Set(questions.map((q) => q.scope ?? "item"));
  return (
    <>
      <FormHead>
        <div className="flex items-start gap-2">
          <h2 className="min-w-0 flex-1 font-[620] text-heading">
            {plural(questions.length, "question")}
          </h2>
          <IconButton icon={Trash2} label="Remove them" onClick={() => remove("questions", ids)} />
        </div>
        <p className="mt-1 line-clamp-2 text-ink-3 text-small">
          {questions.map((q) => q.title).join(", ")}
        </p>
      </FormHead>
      <FormPart title="Answers">
        <div className="space-y-1.5">
          <Checkbox checked={!!all((q) => q.required)} onChange={(required) => edit({ required })}>
            <span className="text-small">All have to be answered</span>
          </Checkbox>
          <Checkbox checked={!!all((q) => q.explain)} onChange={(explain) => edit({ explain })}>
            <span className="text-small">Ask for a reason in writing</span>
          </Checkbox>
        </div>
      </FormPart>
      <FormPart title="Together">
        <div className="space-y-3">
          {modality === "chat" && (
            <Field label="About">
              <Select
                size="sm"
                placeholder="Different things"
                value={scopes.size === 1 ? [...scopes][0]! : null}
                onChange={(scope) => edit({ scope })}
                options={SCOPES}
              />
            </Field>
          )}
          <Field label="Group">
            <GroupChoice
              value={groups.size === 1 ? [...groups][0] : null}
              onChange={(group) => edit({ group })}
            />
          </Field>
        </div>
      </FormPart>
    </>
  );
}
