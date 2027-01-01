/** What people should say about the data: a template, a label schema that exists, or an empty one. */
import { Plus, X } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { api, type Schemas } from "@/api/client";
import { count, plural } from "@/lib/format";
import { markable } from "@/lib/labels";
import { modalityOf, SchemaPicture } from "@/pages/schemas/SchemaPicture";
import { useCan, useOrg } from "@/shell/me";
import {
  Button,
  Checkbox,
  Empty,
  Field,
  Input,
  LoadError,
  type Modality,
  Popover,
  SearchInput,
  Skeleton,
  Swatch,
  Tabs,
  TextButton,
  Waiting,
} from "@/ui";
import { PictureChoices, PictureTile } from "../../steps";
import { items, things } from "../workflow";
import {
  addClasses,
  addQuestion,
  answersFromTags,
  areFolders,
  COLORS,
  changeClass,
  changeQuestion,
  fitsData,
  fitTogether,
  isEmpty,
  listed,
  schemaFromTags,
  TAGS,
  usualClass,
  withoutClass,
  withoutQuestion,
  writtenAnswers,
} from "./draft";

type Schema = Schemas["LabelSchema"];

export type SchemaChoice =
  | { kind: "template"; id: string; schema: Schema }
  | { kind: "existing"; id: string | null }
  | { kind: "empty"; schema: Schema };

/** What most people come for, before the others in the order of the alphabet. */
const FIRST = [
  "object-detection",
  "image-classification",
  "instance-segmentation",
  "named-entities",
  "chat-quality",
  "pairwise-preference",
  "speech-transcription",
  "words-and-sounds",
  "organs-and-lesions",
];
const rank = (id: string) => (FIRST.includes(id) ? FIRST.indexOf(id) : FIRST.length);

/** The templates for a kind of data: the one that fits best, if that is known, then the usual ones. */
export function useTemplates(modality: Modality | undefined, best?: string) {
  const { data, error, refetch } = api.useQuery(
    "get",
    "/schema-templates",
    {},
    { staleTime: Number.POSITIVE_INFINITY },
  );
  const templates = data
    ?.filter((t) => t.modality === modality && !t.talk)
    .toSorted((a, b) => Number(b.id === best) - Number(a.id === best) || rank(a.id) - rank(b.id));
  return { templates, error, refetch };
}

const useSchemas = () =>
  api.useQuery("get", "/orgs/{org_id}/ontologies", { params: { path: { org_id: useOrg().id } } });

export const useSchema = (id: string | null) =>
  api.useQuery(
    "get",
    "/ontologies/{ontology_id}",
    { params: { path: { ontology_id: id ?? "" } } },
    { enabled: !!id },
  );

const GRID =
  "grid grid-cols-2 items-start gap-x-4 gap-y-6 sm:grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] sm:gap-x-5";

export function SchemaQuestion({
  modality,
  tags,
  photo,
  best,
  choice,
  onChange,
  designFirst,
  onDesignFirst,
}: {
  modality: Modality;
  /** The tags of the data, or its folders, when these tell its items apart. */
  tags?: Schemas["SelectionTags"];
  /** Of the data, with the first of the tags. */
  photo?: string | null;
  /** The template that fits the data best. */
  best?: string;
  choice: SchemaChoice;
  onChange: (choice: SchemaChoice) => void;
  designFirst: boolean;
  onDesignFirst: (on: boolean) => void;
}) {
  const canWrite = useCan("ontology.write");
  const { templates, error, refetch } = useTemplates(modality, best);
  const { data: schemas } = useSchemas();
  const beginnings = templates && [
    ...(tags
      ? [
          {
            id: TAGS,
            name: areFolders(tags) ? "Your folders" : "Your tags",
            note: areFolders(tags)
              ? `${plural(tags.tags.length, "folder")} with ${items(tags.tagged, modality)}`
              : `${plural(tags.tags.length, "tag")} on ${items(tags.tagged, modality)}`,
            label_schema: schemaFromTags(tags, modality),
          },
        ]
      : []),
    ...templates.map((t) => ({ ...t, note: undefined })),
  ];
  if (error && !templates) return <LoadError error={error} retry={refetch} className="py-6" />;
  const existing = (
    <Existing
      id={choice.kind === "existing" ? choice.id : null}
      schemas={schemas}
      modality={modality}
      onPick={(id) => onChange({ kind: "existing", id })}
    />
  );
  if (!canWrite) return existing;
  const show = (kind: SchemaChoice["kind"]) => {
    if (kind === "existing") onChange({ kind, id: null });
    else if (kind === "empty") onChange({ kind, schema: {} });
    else if (templates?.[0])
      onChange({ kind, id: templates[0].id, schema: templates[0].label_schema });
  };
  const chosen = choice.kind === "template" ? choice : null;
  const design = (
    <Checkbox
      checked={designFirst}
      onChange={onDesignFirst}
      hint="For attributes, descriptions, keys and more"
      className="mt-8"
    >
      Open the schema designer afterwards
    </Checkbox>
  );
  return (
    <Tabs
      value={choice.kind}
      onChange={show}
      tabs={[
        {
          value: "template",
          label: "Templates",
          content: (
            <>
              {beginnings ? (
                <PictureChoices label="Templates" className={GRID}>
                  {beginnings.map((t) => (
                    <PictureTile
                      key={t.id}
                      name={t.name}
                      note={t.note}
                      on={t.id === chosen?.id}
                      onPick={() =>
                        t.id !== chosen?.id &&
                        onChange({ kind: "template", id: t.id, schema: t.label_schema })
                      }
                    >
                      <SchemaPicture
                        modality={modality}
                        schema={t.id === chosen?.id ? chosen.schema : t.label_schema}
                        photo={t.id === TAGS ? photo : undefined}
                        className="rounded-md"
                      />
                    </PictureTile>
                  ))}
                </PictureChoices>
              ) : (
                <Pictures />
              )}
              {chosen && (
                <QuickEdit
                  key={chosen.id}
                  modality={modality}
                  schema={chosen.schema}
                  original={beginnings?.find((t) => t.id === chosen.id)?.label_schema}
                  tags={chosen.id === TAGS ? tags : undefined}
                  onChange={(schema) =>
                    onChange({
                      ...chosen,
                      schema:
                        chosen.id === TAGS && tags ? fitTogether(schema, tags, modality) : schema,
                    })
                  }
                />
              )}
              {design}
            </>
          ),
        },
        { value: "existing", label: "One you have", content: existing },
        {
          value: "empty",
          label: "Empty",
          content: choice.kind === "empty" && (
            <>
              <QuickEdit
                modality={modality}
                schema={choice.schema}
                onChange={(schema) => onChange({ kind: "empty", schema })}
              />
              {design}
            </>
          ),
        },
      ]}
    />
  );
}

const Pictures = () => (
  <Waiting>
    <div className={GRID}>
      {[0, 1, 2].map((i) => (
        <Skeleton key={i} className="aspect-[320/190] h-auto rounded-md" />
      ))}
    </div>
  </Waiting>
);

/** The classes and questions to begin with, those of a template or none, to change on the spot. */
function QuickEdit({
  modality,
  schema,
  original,
  tags,
  onChange,
}: {
  modality: Modality;
  schema: Schema;
  /** What the template has. */
  original?: Schema;
  /** Those that the answers to the first question come from. */
  tags?: Schemas["SelectionTags"];
  onChange: (schema: Schema) => void;
}) {
  const [text, setText] = useState("");
  const classes = markable(schema);
  const questions = schema.questions ?? [];
  // The classes for a layout keep no words, but others that take their place do.
  const isOwn = !original || modality === "document";
  const like = classes[0] ?? (isOwn ? usualClass(modality) : markable(original)[0]);
  const add = () => {
    const names = listed(text);
    if (like && names.length) onChange(addClasses(schema, names, like));
    setText("");
  };
  return (
    <div className="mt-8 space-y-6">
      {like && (
        <section>
          <Heading
            title={classes.length ? plural(classes.length, "class", "classes") : "Classes"}
            onClear={
              classes.length > 1
                ? () => onChange({ ...schema, classes: [], relations: [] })
                : undefined
            }
          />
          <div className="flex flex-wrap gap-1.5">
            {classes.map((c) => (
              <Chip
                key={c.id}
                name={c.name}
                onRemove={() => onChange(withoutClass(schema, c.id))}
                edit={(close) => (
                  <EditClass
                    name={c.name}
                    color={c.color}
                    onChange={(change) => onChange(changeClass(schema, c.id, change))}
                    onDone={close}
                  />
                )}
              >
                <Swatch color={c.color} />
                <span className="truncate">{c.name}</span>
              </Chip>
            ))}
            <Input
              size="sm"
              className="w-56"
              aria-label="Add classes"
              placeholder="Add classes: bus, tram"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onBlur={add}
              onKeyDown={(e) => {
                if (e.key !== "Enter") return;
                e.preventDefault();
                add();
              }}
            />
          </div>
        </section>
      )}
      <section>
        <Heading title={questions.length ? plural(questions.length, "question") : "Questions"} />
        <div className="flex flex-wrap gap-1.5">
          {questions.map((q) => (
            <QuestionChip
              key={q.id}
              question={q}
              onRemove={() => onChange(withoutQuestion(schema, q.id))}
              onChange={(title, answers) => onChange(changeQuestion(schema, q.id, title, answers))}
            />
          ))}
          <NewQuestion onAdd={(title, answers) => onChange(addQuestion(schema, title, answers))} />
        </div>
      </section>
      {tags && questions[0] && !!questions[0].options?.length && (
        <TagAnswers
          schema={schema}
          question={questions[0]}
          tags={tags}
          modality={modality}
          onChange={(answers) =>
            onChange(changeQuestion(schema, questions[0]!.id, questions[0]!.title, answers))
          }
        />
      )}
      {original && JSON.stringify(original) !== JSON.stringify(schema) && (
        <p className="text-body text-ink-2">
          {isEmpty(schema) && "Nothing is left to label. Add a class or a question, or "}
          <TextButton onClick={() => onChange(original)}>
            {isEmpty(schema) ? "bring the template back" : "Bring the template back"}
          </TextButton>
          {isEmpty(schema) && "."}
        </p>
      )}
    </div>
  );
}

/** The answers that were tags or folders, each to take out. */
function TagAnswers({
  schema,
  question,
  tags,
  modality,
  onChange,
}: {
  schema: Schema;
  question: Schemas["Question"];
  tags: Schemas["SelectionTags"];
  modality: Modality;
  onChange: (answers: string[]) => void;
}) {
  const options = question.options!;
  const names = options.map((o) => o.name);
  const answers = answersFromTags(tags, modality, schema);
  const many = new Map(tags.tags.map(([tag, n]) => [answers[tag], n]));
  return (
    <section>
      <Heading title={plural(names.length, "answer")} />
      <ul className="flex flex-wrap gap-1.5">
        {options.map(({ id, name }) => (
          <li
            key={id}
            className="inline-flex h-8.5 max-w-full items-center rounded-sm bg-pressed pl-3 text-small pointer-coarse:h-11"
          >
            <span className="truncate">{name}</span>
            <span className="num ml-2 text-ink-3">
              {count(many.get(`${question.id}:${id}`) ?? 0)}
            </span>
            {names.length > 1 && (
              <RemoveButton name={name} onClick={() => onChange(names.filter((n) => n !== name))} />
            )}
          </li>
        ))}
      </ul>
      <p className="mt-3 max-w-prose text-body text-ink-2">
        Each of the {things(2, modality)} begins with its {areFolders(tags) ? "folder" : "tag"} as
        the suggested answer. People submit it or choose another one.
      </p>
    </section>
  );
}

const RemoveButton = ({ name, onClick }: { name: string; onClick: () => void }) => (
  <button
    type="button"
    aria-label={`Remove ${name}`}
    onClick={onClick}
    className="grid h-full w-7 shrink-0 place-items-center rounded-r-sm text-ink-3 hover:bg-hover hover:text-ink pointer-coarse:w-10"
  >
    <X className="size-3.5" aria-hidden />
  </button>
);

const Heading = ({ title, onClear }: { title: string; onClear?: () => void }) => (
  <div className="mb-2.5 flex items-baseline gap-4">
    <h2 className="flex-1 font-[620] text-body">{title}</h2>
    {onClear && (
      <TextButton className="text-small" onClick={onClear}>
        Remove all
      </TextButton>
    )}
  </div>
);

/** Something in the schema: click it to change it, or take it out. */
function Chip({
  name,
  onRemove,
  onOpenChange,
  edit,
  children,
}: {
  name: string;
  onRemove: () => void;
  onOpenChange?: (open: boolean) => void;
  edit: (close: () => void) => ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const show = (next: boolean) => {
    setOpen(next);
    onOpenChange?.(next);
  };
  return (
    <span className="inline-flex h-8.5 max-w-full items-center rounded-sm bg-pressed text-small pointer-coarse:h-11">
      <Popover
        open={open}
        onOpenChange={show}
        className="w-80"
        trigger={
          <button
            type="button"
            title={`Change ${name}`}
            className="flex h-full min-w-0 items-center gap-2 rounded-l-sm pr-1 pl-3 font-[540] hover:bg-hover"
          >
            {children}
          </button>
        }
      >
        {edit(() => show(false))}
      </Popover>
      <RemoveButton name={name} onClick={onRemove} />
    </span>
  );
}

function EditClass({
  name,
  color,
  onChange,
  onDone,
}: {
  name: string;
  color: string;
  onChange: (change: { name?: string; color?: string }) => void;
  onDone: () => void;
}) {
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onDone();
      }}
    >
      <Field label="Name">
        <Input
          size="sm"
          autoFocus
          value={name}
          onChange={(e) => e.target.value && onChange({ name: e.target.value })}
        />
      </Field>
      <div role="radiogroup" aria-label="Color" className="grid grid-cols-5 gap-1.5">
        {COLORS.map((c) => (
          <button
            key={c}
            type="button"
            role="radio"
            aria-checked={c.toUpperCase() === color.toUpperCase()}
            aria-label={c}
            onClick={() => onChange({ color: c })}
            className="grid h-9 place-items-center rounded-sm hover:bg-hover aria-checked:bg-pressed pointer-coarse:h-11"
          >
            <Swatch color={c} className="size-5 rounded-[6px]" />
          </button>
        ))}
      </div>
    </form>
  );
}

/** The words of a question and its answers. Enter goes from one to the other, and then on. */
function QuestionForm({
  title,
  onTitle,
  answers,
  onAnswers,
  action,
  onDone,
}: {
  title: string;
  onTitle: (title: string) => void;
  /** Null when people do not choose from a list. */
  answers: string | null;
  onAnswers: (answers: string) => void;
  action: string;
  onDone: () => void;
}) {
  const second = useRef<HTMLInputElement>(null);
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        e.stopPropagation(); // the page is a form of its own
        if (title.trim()) onDone();
      }}
    >
      <Field label="Question">
        <Input
          size="sm"
          autoFocus
          maxLength={200}
          value={title}
          onChange={(e) => onTitle(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || answers !== "") return;
            e.preventDefault();
            second.current?.focus();
          }}
        />
      </Field>
      {answers !== null && (
        <Field
          label="Answers"
          hint="With commas between them, or 1 to 5 for a rating. Without any, it is yes or no."
        >
          <Input
            ref={second}
            size="sm"
            value={answers}
            onChange={(e) => onAnswers(e.target.value)}
          />
        </Field>
      )}
      <Button type="submit" size="sm" disabled={!title.trim()} className="w-full">
        {action}
      </Button>
    </form>
  );
}

/** A question of the schema. What was typed counts however the form is closed. */
function QuestionChip({
  question,
  onRemove,
  onChange,
}: {
  question: Schemas["Question"];
  onRemove: () => void;
  onChange: (title: string, answers: string[] | null) => void;
}) {
  const [title, setTitle] = useState("");
  const [answers, setAnswers] = useState<string | null>(null);
  const names = (question.options ?? []).map((o) => o.name);
  return (
    <Chip
      name={question.title}
      onRemove={onRemove}
      onOpenChange={(open) => {
        if (!open)
          return onChange(
            title.trim() || question.title,
            answers === null ? null : listed(answers, names),
          );
        setTitle(question.title);
        setAnswers(writtenAnswers(question));
      }}
      edit={(close) => (
        <QuestionForm
          title={title}
          onTitle={setTitle}
          answers={answers}
          onAnswers={setAnswers}
          action="Done"
          onDone={close}
        />
      )}
    >
      <span className="truncate">
        {question.title}
        {question.explain && <span className="font-normal text-ink-3"> (with a reason)</span>}
      </span>
    </Chip>
  );
}

function NewQuestion({ onAdd }: { onAdd: (title: string, answers: string[]) => void }) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [answers, setAnswers] = useState("");
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      className="w-80"
      trigger={
        <Button size="sm" variant="ghost" icon={Plus}>
          Add a question
        </Button>
      }
    >
      <QuestionForm
        title={title}
        onTitle={setTitle}
        answers={answers}
        onAnswers={setAnswers}
        action="Add"
        onDone={() => {
          onAdd(title.trim(), listed(answers));
          setTitle("");
          setAnswers("");
          setOpen(false);
        }}
      />
    </Popover>
  );
}

/** The label schemas of the organization as pictures, those for this kind of data first. */
function Existing({
  id,
  schemas,
  modality,
  onPick,
}: {
  id: string | null;
  schemas: Schemas["OntologyOut"][] | undefined;
  modality: Modality;
  onPick: (id: string) => void;
}) {
  const [words, setWords] = useState("");
  const { data: chosen } = useSchema(id);
  if (!schemas) return <Pictures />;
  if (!schemas.length) return <Empty title="Your organization has no label schemas yet" />;
  const kindOf = (s: Schemas["OntologyOut"]) => modalityOf(s.beginning);
  const fits = (s: Schemas["OntologyOut"]) => Number(kindOf(s) === modality);
  const found = schemas
    .filter((s) => s.name.toLowerCase().includes(words.trim().toLowerCase()))
    .toSorted((a, b) => fits(b) - fits(a));
  return (
    <>
      {schemas.length > 8 && (
        <SearchInput
          value={words}
          onChange={setWords}
          placeholder="Search label schemas"
          className="mb-5 max-sm:w-full"
        />
      )}
      <PictureChoices label="Label schemas" className={GRID}>
        {found.map((s) => (
          <PictureTile
            key={s.id}
            name={s.name}
            on={s.id === id}
            disabled={s.latest_version === 0}
            onPick={() => onPick(s.id)}
            note={
              s.latest_version
                ? [
                    s.class_count > 0 && plural(s.class_count, "class", "classes"),
                    s.question_count > 0 && plural(s.question_count, "question"),
                  ]
                    .filter(Boolean)
                    .join(", ")
                : "Not published"
            }
          >
            <SchemaPicture schema={s.beginning} className="rounded-md" />
          </PictureTile>
        ))}
      </PictureChoices>
      {!found.length && <Empty title={`No label schema is called “${words.trim()}”`} />}
      {chosen?.latest && !fitsData(chosen.latest.label_schema, modality) && (
        <p className="mt-6 text-body text-ink">
          The classes of “{chosen.name}” cannot be marked on {things(2, modality)}. Choose another
          label schema.
        </p>
      )}
      {chosen?.latest && (
        <p className="mt-6 text-body text-ink-2">
          Version {chosen.latest.version}
          {chosen.project_count > 0 && `, used by ${plural(chosen.project_count, "project")}`}.
          {chosen.has_draft && " It has changes that are not published; they are not used."}
        </p>
      )}
    </>
  );
}
