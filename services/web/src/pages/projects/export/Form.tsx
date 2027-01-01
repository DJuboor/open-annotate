/** Everything there is to choose about an export. The first choices are right most of the time. */
import { api, type Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { momentsInWords, momentsOf } from "@/lib/days";
import { bytes, count, dateTime, listed, plural } from "@/lib/format";
import { type Project, useProject } from "@/shell/project";
import {
  Button,
  Checkbox,
  DaysFields,
  Field,
  Input,
  type Modality,
  MultiCombobox,
  Notice,
  Segmented,
  Select,
} from "@/ui";
import { Disclosure } from "../Disclosure";
import { KeepTogether } from "../KeepTogether";
import { alikeInWords, eachOf, keepInWords, remedyInWords, surprise } from "../together";
import { items } from "../workflow";
import {
  byPurpose,
  type Format,
  needsFiles,
  type Options,
  PARTS,
  partsOf,
  type rank,
  readBy,
} from "./formats";
import { useExports, useShared, useSplits } from "./Preview";
import { SplitBar } from "./Split";

/** Every format this project can fill, by what it is for. */
export function Formats({
  ranked,
  value,
  onChange,
}: {
  ranked: ReturnType<typeof rank>;
  value: string;
  onChange: (id: string) => void;
}) {
  const chosen = ranked.fitting.find((f) => f.format.id === value)!;
  return (
    <fieldset>
      <legend className="mb-1 font-[640] text-title">
        What do you want to do with the labels?
      </legend>
      <div className="divide-y divide-line">
        {byPurpose(ranked.fitting).map(({ name, formats }) => {
          const isHere = formats.includes(chosen);
          return (
            <div
              key={name}
              className="grid gap-x-6 gap-y-2.5 py-4 sm:grid-cols-[11rem_minmax(0,1fr)] sm:items-start"
            >
              <p className={cn("font-[600] text-body sm:pt-1.5", !isHere && "text-ink-2")}>
                {name}
              </p>
              <div className="min-w-0">
                <div className="flex flex-wrap gap-1.5">
                  {formats.map(({ format }) => (
                    <label
                      key={format.id}
                      title={readBy(format)}
                      className={cn(
                        "inline-flex h-8.5 items-center rounded-sm px-3 font-[560] text-small transition-colors has-focus-visible:outline-2 has-focus-visible:outline-accent has-focus-visible:outline-offset-2 pointer-coarse:h-11 pointer-coarse:px-4",
                        format.id === value
                          ? "bg-accent text-on-accent"
                          : "bg-pressed text-ink hover:bg-line-2",
                      )}
                    >
                      <input
                        type="radio"
                        name="format"
                        checked={format.id === value}
                        onChange={() => onChange(format.id)}
                        className="sr-only"
                      />
                      {format.name}
                    </label>
                  ))}
                </div>
                {isHere && (
                  <p className="mt-2.5 text-pretty text-ink-2 text-small">
                    {readBy(chosen.format)}
                    {chosen.fit === "some" && " It holds only a part of these labels."}
                  </p>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {ranked.empty.length > 0 && (
        <p className="pt-3 text-ink-3 text-small">
          No place for the labels of this project: {ranked.empty.map((f) => f.name).join(", ")}
        </p>
      )}
    </fieldset>
  );
}

const DAYS = "days";
type Which = "done" | "review" | "all";
const STATES: Record<Which, Schemas["TaskState"][]> = {
  done: ["done"],
  review: ["done", "review"],
  all: ["done", "review", "todo"],
};
const SPLITS = {
  none: [],
  two: [80, 20],
  three: [80, 10, 10],
} as const;
type Split = keyof typeof SPLITS | "own";

export interface Wanted {
  which: Which;
  /** When an earlier export was made, to take only what changed after it. */
  since: string | null;
  /** The days they were finished on, as lib/days writes them, or null for any. */
  days: string | null;
  /** Null for all. */
  classes: string[] | null;
  batches: string[];
  labels: "final" | "suggestions" | "everybody";
  split: Split | null;
  own: string[];
  together: string | null;
  /** Null while nobody has said it. */
  media: boolean | null;
  gold: boolean;
  canary: boolean;
  /** Of pairs of responses: how many people at least have to prefer the better one. */
  votes: number;
  /** And the question whose yes leaves a pair out. */
  unless: string | null;
  /** The question whose no leaves an episode of a robot out. */
  onlyIf: string | null;
  /** Of documents: headers, footers and page numbers too. */
  edges: boolean;
}
export const USUAL: Wanted = {
  which: "done",
  since: null,
  days: null,
  classes: null,
  batches: [],
  labels: "final",
  split: null,
  own: ["70", "15", "15"],
  together: null,
  media: null,
  gold: false,
  canary: false,
  votes: 0,
  unless: null,
  onlyIf: null,
  edges: false,
};

/** Not the id of a question: those have no spaces. */
const KEEP_ALL = "keep all";

/** Whether a document comes out as one text, where what repeats on every page is in the way. */
const isText = (format: Format): boolean =>
  format.id === "document_markdown" || format.id === "document_html";

const hasPairs = (format: Format): boolean => format.id === "trl_preference";
const hasEpisodes = (format: Format): boolean => format.id === "lerobot";

/** YOLO trainers refuse to start without a part to validate on. */
const splitOf = (wanted: Wanted, format: string): Split =>
  wanted.split ?? (format === "yolo" ? "two" : "none");

const sharesOf = (wanted: Wanted, split: Split): number[] =>
  split === "own" ? wanted.own.map((v) => Number(v) || 0) : [...SPLITS[split]];

export const sharesAreWrong = (wanted: Wanted): boolean =>
  wanted.split === "own" &&
  (sharesOf(wanted, "own").some((s) => s < 0) ||
    Math.abs(sharesOf(wanted, "own").reduce((a, b) => a + b, 0) - 100) > 1e-6);

/** Whether what each person said goes into the file, for formats that have a place for it. */
const isEverybodys = (wanted: Wanted, format: Format): boolean =>
  wanted.labels === "everybody" && format.holds_everybody;

/** What a preview found out about the items. */
export type Files = Pick<
  Schemas["ExportPreview"],
  "items" | "checked" | "empty" | "media_bytes" | "media_is_here"
>;

const MOST = 1e9; // more is not sent along unless somebody asks for it

const withFiles = (wanted: Wanted, format: Format, files: Files | null): boolean =>
  wanted.media ?? (needsFiles(format) && !!files?.media_is_here && files.media_bytes <= MOST);

/** What the API calls these choices. */
export function optionsOf(wanted: Wanted, format: Format, files: Files | null): Options {
  const shares = sharesOf(wanted, splitOf(wanted, format.id));
  const days = momentsOf(wanted.days);
  return {
    // That somebody skipped an item is part of what people said about it.
    states:
      wanted.which === "all" && isEverybodys(wanted, format)
        ? [...STATES.all, "skipped"]
        : STATES[wanted.which],
    batch_ids: wanted.batches,
    finished_since: wanted.since ?? days.since ?? null,
    finished_until: days.until ?? null,
    classes: wanted.classes ?? [],
    splits: shares
      .map((share, i) => ({ name: PARTS[i]!, share: share / 100 }))
      .filter((s) => s.share > 0),
    keep_together: shares.length ? wanted.together : null,
    include_media: withFiles(wanted, format, files),
    all_labels: isEverybodys(wanted, format),
    suggestions: wanted.labels === "suggestions",
    gold: wanted.gold,
    canary: wanted.canary,
    min_votes: hasPairs(format) ? wanted.votes : 0,
    leave_out_if: hasPairs(format) ? wanted.unless : null,
    keep_if: hasEpisodes(format) ? wanted.onlyIf : null,
    page_edges: isText(format) && wanted.edges,
  };
}

/** Texts and chats are in the export themselves. */
export const hasFiles = ({ modality }: Project): boolean => !["text", "chat"].includes(modality);

/** Whether the files come along, and how much that is. */
export function IncludeFiles({
  format,
  wanted,
  files,
  onChange,
}: {
  format: Format;
  wanted: Wanted;
  files: Files | null;
  onChange: (changes: Partial<Wanted>) => void;
}) {
  const { modality } = useProject();
  const isOn = withFiles(wanted, format, files);
  const size = needsFiles(format) && files && files.media_bytes > 0;
  return (
    <Checkbox
      checked={isOn}
      onChange={(media) => onChange({ media })}
      hint={
        isOn && needsFiles(format)
          ? undefined
          : "Otherwise the export has only their names and addresses, and is small."
      }
    >
      Include the files
      {size && (
        <span className="num text-ink-3">
          {" "}
          {items(files.items, modality)}, {bytes(files.media_bytes)}
        </span>
      )}
    </Checkbox>
  );
}

export function Contents({
  format,
  wanted,
  files,
  onChange,
}: {
  format: Format;
  files: Files | null;
  wanted: Wanted;
  onChange: (changes: Partial<Wanted>) => void;
}) {
  const project = useProject();
  const { data: batches = [] } = api.useQuery("get", "/projects/{project_id}/batches", {
    params: { path: { project_id: project.id } },
  });
  const { data: made = [] } = useExports(project.id);
  const earlier = made.filter((e) => e.url);
  const split = splitOf(wanted, format.id);
  const shares = sharesOf(wanted, split);
  const isWrong = sharesAreWrong(wanted);
  const options = optionsOf(wanted, format, files);
  const isDivided = split !== "none" && !isWrong;
  const splits = useSplits(project.id, format, options, isDivided);
  const { data: shared = [] } = useShared(project.id, format, options, split !== "none");
  const { modality } = project;
  const by = wanted.together;
  const { parts, isOff } = partsOf(shares, modality, splits.data?.parts, by);
  const classes = project.label_schema.classes?.filter((c) => c.kinds?.length) ?? [];
  const people = project.workflow.labels_per_item ?? 1;
  const several = people > 1;
  const neither = (project.label_schema.questions ?? []).filter(
    (q) => q.type === "boolean" && (q.scope ?? "item") === "item",
  );
  return (
    <div className="space-y-12">
      <section>
        <h2 className="font-[640] text-title">Which labels?</h2>
        <div className="mt-4 grid gap-x-6 gap-y-5 sm:grid-cols-2">
          <Field
            label="Tasks"
            hint={
              format.counts_votes && wanted.which === "done" && project.progress.review && several
                ? "Tasks that people disagree about can still be in review. Without them the votes look more certain than they are."
                : undefined
            }
          >
            <Select
              value={wanted.days === null ? (wanted.since ?? wanted.which) : DAYS}
              onChange={(value) => {
                const isEarlier = earlier.some((e) => e.created_at === value);
                onChange({
                  which: isEarlier || value === DAYS ? "done" : (value as Which),
                  since: isEarlier ? value : null,
                  days: value === DAYS ? ".." : null,
                });
              }}
              options={[
                { value: "done", label: "Finished tasks" },
                { value: DAYS, label: "Finished on certain days" },
                { value: "review", label: "Finished and in review" },
                {
                  value: "all",
                  label: isEverybodys(wanted, format) ? "All tasks" : "All but skipped ones",
                },
                ...earlier.map((e) => ({
                  value: e.created_at,
                  label: `Changed since ${e.name}`,
                  description: dateTime(e.created_at),
                })),
              ]}
            />
          </Field>
          {wanted.days !== null && (
            <div className="grid grid-cols-2 gap-3">
              <DaysFields value={wanted.days} onChange={(days) => onChange({ days })} />
            </div>
          )}
          {classes.length > 1 && (
            <Field
              label="Classes"
              error={wanted.classes?.length === 0 ? "Tick at least one class." : undefined}
              hint={wanted.classes && files && files.empty > 0 && emptyInWords(files, modality)}
            >
              <MultiCombobox
                value={wanted.classes ?? classes.map((c) => c.id)}
                onChange={(ids) =>
                  onChange({ classes: ids.length === classes.length ? null : ids })
                }
                all={`All ${classes.length} classes`}
                placeholder="None"
                options={classes.map((c) => ({ value: c.id, text: c.name }))}
              />
            </Field>
          )}
          {batches.length > 1 && (
            <Field label="Batches">
              <MultiCombobox
                value={wanted.batches}
                onChange={(chosen) => onChange({ batches: chosen })}
                placeholder="All batches"
                options={batches.map((b) => ({ value: b.id, text: b.name }))}
              />
            </Field>
          )}
          <Field
            label="Labels"
            hint={
              wanted.labels === "suggestions" && wanted.which !== "all"
                ? "Tasks that nobody labeled are not finished. Choose all tasks above to get them."
                : undefined
            }
          >
            <Select
              value={
                wanted.labels === "everybody" && !format.holds_everybody ? "final" : wanted.labels
              }
              onChange={(labels) => onChange({ labels })}
              options={[
                { value: "final", label: "Final labels" },
                {
                  value: "suggestions",
                  label: "Final labels, or suggestions where nobody labeled",
                },
                {
                  value: "everybody",
                  label: "What every person and model said",
                  description: format.holds_everybody
                    ? undefined
                    : "Only in OpenAnnotate JSON Lines and Label Studio",
                  disabled: !format.holds_everybody,
                },
              ]}
            />
          </Field>
          {hasPairs(format) && several && (
            <Field label="Pairs that people disagree about">
              <Select
                value={String(wanted.votes)}
                onChange={(votes) => onChange({ votes: Number(votes) })}
                options={[
                  { value: "0", label: "Keep all" },
                  ...Array.from({ length: people - 1 }, (_, i) => i + 2).map((n) => ({
                    value: String(n),
                    label: `Only if at least ${n} of ${people} people agree`,
                  })),
                ]}
              />
            </Field>
          )}
          {hasPairs(format) && neither.length > 0 && (
            <Field label="Pairs of which neither is good enough">
              <Select
                value={wanted.unless ?? KEEP_ALL}
                onChange={(id) => onChange({ unless: id === KEEP_ALL ? null : id })}
                options={[
                  { value: KEEP_ALL, label: "Keep all" },
                  ...neither.map((q) => ({
                    value: q.id,
                    label: `Leave out if “${q.title}” is yes`,
                  })),
                ]}
              />
            </Field>
          )}
          {hasEpisodes(format) && neither.length > 0 && (
            <Field label="Episodes that are no good example">
              <Select
                value={wanted.onlyIf ?? KEEP_ALL}
                onChange={(id) => onChange({ onlyIf: id === KEEP_ALL ? null : id })}
                options={[
                  { value: KEEP_ALL, label: "Keep all" },
                  ...neither.map((q) => ({
                    value: q.id,
                    label: `Leave out if “${q.title}” is no`,
                  })),
                ]}
              />
            </Field>
          )}
        </div>
        {hasFiles(project) && !needsFiles(format) && !hasEpisodes(format) && (
          <div className="mt-5">
            <IncludeFiles {...{ format, wanted, files, onChange }} />
          </div>
        )}
        {isText(format) && (
          <div className="mt-5">
            <Checkbox
              checked={wanted.edges}
              onChange={(edges) => onChange({ edges })}
              hint="They stand between the end of one page and the start of the next, so a text reads better without them."
            >
              Include headers, footers and page numbers
            </Checkbox>
          </div>
        )}
        <Disclosure title="Gold tasks and leak detection" className="mt-4">
          <div className="space-y-3">
            <Checkbox
              checked={wanted.gold}
              onChange={(gold) => onChange({ gold })}
              hint="Tasks with a known answer that check people's work. Keep the list away from them."
            >
              Include gold tasks that are still in use
            </Checkbox>
            <Checkbox
              checked={wanted.canary}
              onChange={(canary) => onChange({ canary })}
              hint="Every record gets a string that is nowhere else. Search for it later to find out whether a model or a public dataset contains this data."
            >
              Mark the records
            </Checkbox>
          </div>
        </Disclosure>
      </section>
      <section>
        <h2 className="mb-4 font-[640] text-title">Split for training?</h2>
        <Segmented
          aria-label="Split for training"
          value={split}
          onChange={(v) => onChange({ split: v })}
          options={[
            { value: "none", label: "No" },
            { value: "two", label: "80 / 20" },
            { value: "three", label: "80 / 10 / 10" },
            { value: "own", label: "Other" },
          ]}
        />
        {isDivided && (
          <div className="mt-5">
            <SplitBar
              parts={parts}
              onChange={(moved) =>
                onChange({ split: "own", own: PARTS.map((p) => String(moved[p] ?? 0)) })
              }
            />
          </div>
        )}
        {split === "own" && (
          <div className="mt-4 flex gap-3">
            {PARTS.map((part, i) => (
              <Field key={part} label={`${part} %`} className="w-20">
                <Input
                  inputMode="decimal"
                  className="num"
                  value={wanted.own[i]}
                  onChange={(e) =>
                    onChange({ own: wanted.own.map((v, n) => (n === i ? e.target.value : v)) })
                  }
                />
              </Field>
            ))}
          </div>
        )}
        {split !== "none" && (
          <p className={cn("mt-3 text-small", isWrong ? "text-bad" : "text-ink-3")}>
            {isWrong
              ? "The three shares have to add up to 100."
              : isOff && by
                ? "What is kept together stays whole, so the parts are as close to these shares as they can be."
                : isOff
                  ? "An item stays in its part when more are added, so few items do not divide exactly."
                  : "An item is in the same part every time, also when more are added."}
          </p>
        )}
        {isDivided && (
          <div className="mt-6 space-y-5">
            <KeepTogether
              value={by}
              onChange={(together) => onChange({ together })}
              offered={shared}
              total={splits.data?.parts.reduce((sum, p) => sum + p.items, 0) ?? 0}
              modality={modality}
            />
            {splits.data && (
              <Fairness
                found={splits.data}
                by={by}
                isOld={splits.isPlaceholderData}
                onKeep={(together) => onChange({ together })}
              />
            )}
          </div>
        )}
      </section>
    </div>
  );
}

/** Says when a part is not what it seems to be, with the way out where there is one. */
function Fairness({
  found: { alike, remedy, parts, largest },
  by,
  isOld,
  onKeep,
}: {
  found: Schemas["Fairness"];
  by: string | null;
  isOld: boolean;
  onKeep: (by: string) => void;
}) {
  const { modality } = useProject();
  const odd = surprise(parts, largest, by, modality);
  return (
    <div
      aria-live="polite"
      className={cn("space-y-3 empty:hidden", isOld && "opacity-60 transition-opacity delay-150")}
    >
      {odd && <Notice tone="warn">{odd}</Notice>}
      {alike?.is_much && (
        <Notice tone="warn">
          <p>
            {alikeInWords(alike, parts, modality)}
            {remedy && ` ${remedyInWords(remedy)}`}
          </p>
          {remedy && (
            <Button size="sm" className="mt-3" disabled={isOld} onClick={() => onKeep(remedy.by)}>
              {keepInWords(remedy.by)}
            </Button>
          )}
        </Notice>
      )}
    </div>
  );
}

const WHICH: [Which, string][] = [
  ["all", "all but skipped tasks"],
  ["review", "finished tasks and those in review"],
  ["done", "finished tasks"],
];
/** The items that stay in an export although nothing in them was chosen. */
function emptyInWords({ empty, checked, items: all }: Files, modality: Modality): string {
  const of =
    checked < all
      ? `${count(empty)} of the first ${items(checked, modality)}`
      : items(empty, modality);
  return `${of} ${empty === 1 && checked === all ? "has" : "have"} no labels of these classes. They stay in the export, because models learn from them too.`;
}

/** The choices of an earlier export in a few words. */
export function describe(options: Options, schema: Schemas["LabelSchema"]): string {
  const states = options.states ?? [];
  const { finished_since: since, finished_until: until } = options;
  const parts = [
    until
      ? `tasks finished ${momentsInWords(since, until)}`
      : (WHICH.find(([w]) => STATES[w].every((s) => states.includes(s)))?.[1] ?? "chosen tasks"),
  ];
  if (since && !until) parts.push(`changed ${momentsInWords(since)}`);
  if (options.classes?.length) {
    const names = new Map(schema.classes?.map((c) => [c.id, c.name]));
    parts.push(`only ${listed(options.classes.map((id) => names.get(id) ?? id))}`);
  }
  if (options.batch_ids?.length)
    parts.push(`of ${plural(options.batch_ids.length, "batch", "batches")}`);
  if (options.all_labels) parts.push("what everybody said");
  if (options.suggestions) parts.push("suggestions where nobody labeled");
  if (options.splits?.length) {
    parts.push(options.splits.map((s) => `${s.name} ${Math.round(s.share * 100)}%`).join(", "));
    if (options.keep_together) parts.push(`${eachOf(options.keep_together)} in one part`);
  }
  if (options.min_votes) parts.push(`pairs on which at least ${options.min_votes} people agree`);
  if (options.leave_out_if) {
    const asked = schema.questions?.find((q) => q.id === options.leave_out_if);
    parts.push(`without those where “${asked?.title ?? options.leave_out_if}” is yes`);
  }
  if (options.keep_if) {
    const asked = schema.questions?.find((q) => q.id === options.keep_if);
    parts.push(`without those where “${asked?.title ?? options.keep_if}” is no`);
  }
  if (options.page_edges) parts.push("with headers and footers");
  if (options.include_media) parts.push("with files");
  if (options.gold) parts.push("with gold tasks");
  const text = parts.join("; ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}
