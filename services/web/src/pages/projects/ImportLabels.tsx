/** Labels made elsewhere: predictions of a model, finished work, or known answers. */
import { useQuery } from "@tanstack/react-query";
import { CircleAlert } from "lucide-react";
import { useEffect, useState } from "react";
import { api, http, type Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { bytes, count, listed, percent, plural } from "@/lib/format";
import { useJob } from "@/shell/Jobs";
import { useOrg } from "@/shell/me";
import { useCanInProject, useProject } from "@/shell/project";
import {
  Button,
  Checkbox,
  Code,
  Empty,
  Field,
  type FoundFile,
  Input,
  Meter,
  messageOf,
  Page,
  Segmented,
  Select,
  Skeleton,
  toastError,
  Waiting,
} from "@/ui";
import { Disclosure } from "./Disclosure";
import { isFor } from "./export/formats";
import { ExchangeTabs } from "./export/Tabs";
import { putDown } from "./import/carry";
import { DropZone } from "./import/DropZone";
import { send, sort } from "./import/send";
import { type Said, Who } from "./import/Who";
import { inAnswers, Outcome } from "./import-labels/Everybody";
import { Matched } from "./import-labels/Matched";
import { type Maps, Names } from "./import-labels/Names";
import { Pictures } from "./import-labels/Pictures";
import { Problems, Result, type UseAs } from "./import-labels/Result";

interface Sent {
  name: string;
  uri: string;
}

export default function ImportLabels() {
  const canImport = useCanInProject("project.manage");
  return (
    <Page title="Export" tabs={<ExchangeTabs />}>
      {canImport ? (
        <Importer />
      ) : (
        <Empty title="You cannot import labels into this project">
          A manager can do it for you, or change your role.
        </Empty>
      )}
    </Page>
  );
}

function Importer() {
  const org = useOrg();
  const project = useProject();
  const { data: formats = [] } = api.useQuery("get", "/formats", {}, { staleTime: 3_600_000 });
  const readable = formats.filter((f) => f.can_import && isFor(f, project));
  const [file, setFile] = useState<Sent | null>(null);
  const [sending, setSending] = useState<{ name: string; size: number; sent: number } | null>(null);
  async function take(files: FoundFile[]): Promise<void> {
    try {
      const { labels } = await sort(files, { areLabels: true });
      if (!labels) throw new Error("There are no labels in these files, only pictures or the like");
      const { name, blob } = labels;
      setSending({ name, size: blob.size, sent: 0 });
      const uri = await send(org.id, name, blob, {
        onProgress: (sent) => setSending({ name, size: blob.size, sent }),
      });
      setFile({ name, uri });
    } catch (error) {
      toastError(error);
    } finally {
      setSending(null);
    }
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, for files from another page
  useEffect(() => {
    const files = putDown();
    if (files.length) void take(files);
  }, []);
  if (file) return <Matching key={file.uri} file={file} onAgain={() => setFile(null)} />;
  return (
    <>
      <div className="grid items-center gap-x-16 gap-y-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,34rem)]">
        <div>
          <h2 className="text-balance font-[680] text-display">Bring labels that exist already</h2>
          <p className="mt-4 max-w-[46ch] text-pretty text-body text-ink-2">
            Predictions of a model, or labels made elsewhere for items that are in this project. You
            see what is in the file, and what it would change, before anything happens.
          </p>
        </div>
        {sending ? (
          <div role="status" className="num rounded-lg bg-surface px-6 py-16 shadow-card">
            <p className="truncate font-[600] text-heading">{sending.name}</p>
            <Meter value={sending.sent / Math.max(sending.size, 1)} className="mt-4" />
            <p className="mt-2 text-ink-2 text-small">
              Sending {percent(sending.sent / Math.max(sending.size, 1))} of {bytes(sending.size)}
            </p>
          </div>
        ) : (
          <DropZone title="Add a file with labels" onFiles={(files) => void take(files)}>
            {readable.length > 0 &&
              `Reads ${listed(readable.map((f) => f.name.replace(/ \(.*\)/, "")))}.`}
          </DropZone>
        )}
      </div>
      <FromCode />
    </>
  );
}

function FromCode() {
  const project = useProject();
  return (
    <Disclosure title="Do this from code" className="mt-12 max-w-3xl">
      <p className="mb-3 text-ink-2 text-small">
        Send the predictions of a model each time it was trained. Newer ones replace those of the
        same name.
      </p>
      <Code>
        {`import openannotate as oa\n\nproject = oa.Client().projects.get("${project.id}")\nproject.import_labels("predictions.json", source="my-model-v3", format="coco")`}
      </Code>
    </Disclosure>
  );
}

const USES: { value: UseAs; label: string; hint: string }[] = [
  {
    value: "everybody",
    label: "Everybody’s labels",
    hint: "What each person said is kept apart. Tasks finish, go to review or wait for more people, as if they had labeled here.",
  },
  {
    value: "suggestions",
    label: "Suggestions",
    hint: "People see them in their tasks and correct them. Nothing counts as finished.",
  },
  {
    value: "final",
    label: "Finished labels",
    hint: "The tasks are done, as if somebody had labeled them here.",
  },
  {
    value: "gold",
    label: "Known answers",
    hint: "The tasks become gold tasks: people label them like any other, and are compared with these.",
  },
];

function Uses({
  value,
  hasPeople,
  onChange,
}: {
  value: UseAs;
  /** The file says who made its labels. */
  hasPeople: boolean;
  onChange: (value: UseAs) => void;
}) {
  return (
    <fieldset
      aria-label="What these labels are"
      className={cn("grid gap-2", hasPeople ? "sm:grid-cols-2" : "sm:grid-cols-3")}
    >
      {USES.filter((use) => hasPeople || use.value !== "everybody").map((use) => (
        <label
          key={use.value}
          className={cn(
            "block rounded-md px-4 py-3.5 transition-colors has-focus-visible:outline-2 has-focus-visible:outline-accent has-focus-visible:outline-offset-2",
            use.value === value ? "bg-accent-soft" : "bg-pressed/60 hover:bg-pressed",
          )}
        >
          <span className="flex items-center gap-2.5 font-[600] text-body">
            <input
              type="radio"
              name="use"
              checked={use.value === value}
              onChange={() => onChange(use.value)}
              className="size-4 accent-accent outline-none"
            />
            {use.label}
          </span>
          <span className="mt-1.5 block text-pretty text-ink-2 text-small">{use.hint}</span>
        </label>
      ))}
    </fieldset>
  );
}

type Found = Schemas["openannotate_server__label_imports__ImportPreview"];

const OFF = [0, 1, 2, 5];

/** Trackers write a box for every frame, and correcting one of those moves a single frame. */
function Positions({
  found,
  value,
  isBusy,
  onChange,
}: {
  found: Found;
  /** How many pixels a box may be off. */
  value: number;
  isBusy: boolean;
  onChange: (value: number) => void;
}) {
  const [all, kept] = [found.positions!, found.kept_positions!];
  return (
    <section>
      <h3 className="font-[640] text-title">How exact do tracks have to be?</h3>
      <p className="mt-1.5 max-w-[58ch] text-pretty text-body text-ink-2">
        With fewer positions, one correction moves the frames around it too. Boxes in between are
        worked out.
      </p>
      <Segmented
        aria-label="How far a box may be off"
        className="mt-4"
        value={String(value)}
        onChange={(off) => onChange(Number(off))}
        options={OFF.map((off) => ({
          value: String(off),
          label: off ? `${off} px` : "As in the file",
        }))}
      />
      <p
        aria-live="polite"
        className={cn("num mt-3 text-body", isBusy && "opacity-60 transition-opacity delay-150")}
      >
        {kept < all
          ? `Keeps ${count(kept)} of ${plural(all, "position")}`
          : `Keeps ${all === 1 ? "the position" : `all ${count(all)} positions`}`}
        {!found.complete && " in this part of the file"}
      </p>
    </section>
  );
}

/** What happens to the tasks: one, several. */
const CHANGES: Record<Exclude<UseAs, "everybody">, [string, string]> = {
  suggestions: ["gets these suggestions", "get these suggestions"],
  final: ["becomes finished", "become finished"],
  gold: ["becomes a gold task", "become gold tasks"],
};

function changes(data: Found, use: keyof typeof CHANGES): string {
  const say = (n: number, as: keyof typeof CHANGES) =>
    `${plural(n, "task")} ${CHANGES[as][n === 1 ? 0 : 1]}`;
  if (use === "suggestions" || !data.suggested_items) return say(data.changes!, use);
  const suggested = say(data.suggested_items, "suggestions");
  return data.finished ? `${say(data.finished, use)}, and ${suggested}` : suggested;
}

function Matching({ file, onAgain }: { file: Sent; onAgain: () => void }) {
  const project = useProject();
  const canChangeSchema = useCanInProject("ontology.write");
  const [format, setFormat] = useState("auto");
  const [picked, setPicked] = useState<UseAs | null>(null);
  // Several people labeled the same items, and any other use would keep only one of them.
  const [isShared, setShared] = useState(false);
  // It also has results of a model, which finished labels take in as suggestions.
  const [isMixed, setMixed] = useState(false);
  const useAs = picked ?? (isShared ? "everybody" : isMixed ? "final" : "suggestions");
  const [origin, setOrigin] = useState(() =>
    file.name
      .split("/")
      .at(-1)!
      .replace(/\.\w+$/, ""),
  );
  const [maps, setMaps] = useState<Maps>({ class_map: {}, value_map: {} });
  const [isAdding, setAdding] = useState(false);
  const [skipEmpty, setSkipEmpty] = useState(true);
  const [pixelsOff, setPixelsOff] = useState(0);
  // Of those that show the same places on the earth. At first the server chooses.
  const [pictures, setPictures] = useState<string[] | null>(null);
  // Who the people in the file are, as far as somebody said it here.
  const [people, setPeople] = useState<Said>({});
  const [jobId, setJobId] = useState<string | null>(null);
  const job = useJob(jobId);
  const { data: formats = [] } = api.useQuery("get", "/formats", {}, { staleTime: 3_600_000 });
  const params = { path: { project_id: project.id } };
  const body: Schemas["LabelImport"] = {
    uri: file.uri,
    format,
    use_as: useAs,
    origin: origin.trim() || "import",
    add_classes: isAdding,
    // Somebody who labeled nothing in an item said that there is nothing.
    skip_empty: useAs !== "everybody" && skipEmpty,
    pixels_off: pixelsOff,
    pictures,
    people,
    ...maps,
  };
  const {
    data: found,
    error,
    isPlaceholderData,
  } = useQuery({
    queryKey: ["label-import", project.id, body],
    queryFn: async ({ signal }) => {
      const { data } = await http.POST("/projects/{project_id}/label-imports/preview", {
        params,
        body,
        signal,
      });
      return { data: data!, usedAs: useAs };
    },
    placeholderData: (before) => before,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const isSettled = !!picked || isShared || isMixed;
  const isChanging = !isSettled && !!(found?.data.shared_items || found?.data.suggested_items);
  useEffect(() => {
    if (!isChanging) return;
    if (found?.data.shared_items) setShared(true);
    else setMixed(true);
  }, [isChanging, found]);
  const start = api.useMutation("post", "/projects/{project_id}/label-imports", {
    onSuccess: (made) => setJobId(made.id),
    onError: toastError,
  });
  if (job) return <Result job={job} useAs={useAs} origin={body.origin!} onAgain={onAgain} />;

  const data = found?.data;
  const readable = formats.filter((f) => f.can_import && isFor(f, project));
  const head = (
    <div className="mb-10 flex flex-wrap items-center gap-2 max-md:mb-7">
      <h2 className="mr-auto min-w-0 truncate font-[640] text-title max-sm:w-full">{file.name}</h2>
      <Select
        aria-label="Format of the file"
        className="w-52 max-sm:min-w-0 max-sm:flex-1"
        value={format === "auto" ? (data?.format ?? "auto") : format}
        onChange={setFormat}
        options={[
          ...(data ? [] : [{ value: "auto", label: "Find out the format" }]),
          ...readable.map((f) => ({ value: f.id, label: f.name })),
        ]}
      />
      <Button onClick={onAgain}>Other file</Button>
    </div>
  );
  if (error) {
    return (
      <>
        {head}
        <div className="max-w-2xl">
          <h3 className="flex items-center gap-2.5 font-[640] text-title">
            <CircleAlert className="size-6 shrink-0 text-bad" aria-hidden />
            This file cannot be read
          </h3>
          <p className="mt-3 text-pretty text-body">{messageOf(error)}</p>
          <p className="mt-2 text-pretty text-body text-ink-2">
            Choose its format above if you know it, or take another file. Nothing in the project
            changed.
          </p>
        </div>
      </>
    );
  }
  // What stands on the right belongs to the use that it was asked for.
  const isAboutPeople = found?.usedAs === "everybody";
  if (!data || isChanging || ((isShared || isMixed) && !picked && found.usedAs !== useAs)) {
    return (
      <>
        {head}
        <Waiting>
          <Skeleton className="h-24 w-64" />
          <Skeleton className="mt-8 h-64 w-full" />
        </Waiting>
      </>
    );
  }
  const isNowhere = pictures?.length === 0 && !data.matched_items;
  const isSaid = Object.keys(people).length > 0;
  const newClasses = data.unknown_classes.length;
  const missing = data.rows - data.matched_items;
  const isBusy = isPlaceholderData && "opacity-60 transition-opacity delay-150";
  const part = data.complete ? "" : ` in the first ${count(data.rows)} items`;
  const kept = data.changes == null ? 0 : data.matched_items - data.changes;
  return (
    <>
      {head}
      {/* On phones: what was found, the choices, then what they would change. */}
      <div className="flex flex-col gap-x-16 gap-y-10 lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(0,30rem)]">
        <div className="space-y-12 max-lg:order-1">
          <section>
            <h3 className="mb-4 font-[640] text-title">What are these labels?</h3>
            <Uses value={useAs} hasPeople={!!data.people_count} onChange={setPicked} />
            {(useAs === "suggestions" || (useAs !== "everybody" && data.suggested_items! > 0)) && (
              <Field
                label="Name of the model"
                hint="Suggestions of the same name are replaced. Compare models by it later."
                className="mt-5 max-w-sm"
              >
                <Input value={origin} onChange={(e) => setOrigin(e.target.value)} maxLength={200} />
              </Field>
            )}
            {(useAs === "final" || useAs === "gold") && data.empty_items > 0 && (
              <Checkbox
                checked={!skipEmpty}
                onChange={(done) => setSkipEmpty(!done)}
                className="mt-5"
                hint="Otherwise they stay as they are."
              >
                {plural(data.empty_items, "item")} without labels in the file: there is nothing to
                label in them
              </Checkbox>
            )}
          </section>
          {data.pictures && data.pictures.length > 0 && (
            <Pictures all={data.pictures} chosen={pictures} onChange={setPictures} />
          )}
          {data.positions! > 0 && (
            <Positions
              found={data}
              value={pixelsOff}
              isBusy={isPlaceholderData}
              onChange={setPixelsOff}
            />
          )}
          {data.names.length > 0 && (
            <section>
              <h3 className="mb-3 font-[640] text-title">Do the names mean the same?</h3>
              {data.numbers_from && (
                <p className="mb-3 text-pretty text-body text-ink-2">{data.numbers_from}.</p>
              )}
              <Names
                names={data.names}
                project={project}
                maps={maps}
                isAdding={isAdding}
                onChange={setMaps}
              />
              {(newClasses > 0 || isAdding) && canChangeSchema && (
                <Checkbox
                  checked={isAdding}
                  onChange={setAdding}
                  className="mt-4"
                  hint="This makes a new version of the label schema for this project."
                >
                  Add classes that this project does not have
                </Checkbox>
              )}
            </section>
          )}
        </div>
        <section
          aria-label="What would change"
          className="flex min-w-0 flex-col gap-6 max-lg:contents lg:sticky lg:top-6 lg:self-start"
        >
          <p aria-live="polite" className={cn("num", isBusy)}>
            <span className="block font-[680] text-[4rem] leading-[0.9] tracking-[-0.05em] sm:text-[5.5rem]">
              {count(isAboutPeople ? data.answers! : data.annotations)}
            </span>
            <span className="mt-3 block text-pretty font-[600] text-heading">
              {isAboutPeople
                ? inAnswers(data, part)
                : isNowhere
                  ? "labels. Choose a picture that gets them"
                  : !data.labels
                    ? `labels${part}. ${data.problems.length ? "What is left out, and why, is below" : "The file says only which items there are"}`
                    : data.annotations === data.labels
                      ? `${data.labels === 1 ? "label" : "labels"}${part}. ${data.labels === 1 ? "It fits" : "All of them fit"}`
                      : `of ${plural(data.labels, "label")}${part} fit`}
            </span>
            {!isNowhere && (
              <span className="mt-1 block text-body text-ink-2">
                {missing
                  ? `${count(data.matched_items)} of ${plural(data.rows, "item")} are in this project`
                  : `${data.rows === 1 ? "The item is" : `All ${count(data.rows)} items are`} in this project`}
              </span>
            )}
          </p>
          <div className="stays max-lg:order-3">
            <Button
              variant="primary"
              size="lg"
              className="max-md:w-full"
              loading={start.isPending}
              disabled={
                isPlaceholderData ||
                !data.matched_items ||
                (isAboutPeople
                  ? !data.changed_answers && !isSaid
                  : !data.changes && (data.complete || !data.annotations))
              }
              onClick={() => start.mutate({ params: { path: params.path }, body })}
            >
              {!data.complete
                ? "Import all labels"
                : isAboutPeople
                  ? data.changed_answers || !isSaid
                    ? `Import ${plural(data.changed_answers!, "answer")}`
                    : "Save who labeled"
                  : `Import labels for ${plural(data.changes!, "task")}`}
            </Button>
          </div>
          <div className={cn("space-y-6 max-lg:order-2", isBusy)}>
            {isAboutPeople && data.answers! > 0 && (
              <>
                <Outcome found={data} />
                <div>
                  <h3 className="mb-2 font-[600] text-body">Who labeled</h3>
                  <Who
                    people={data.people!}
                    total={data.people_count!}
                    said={people}
                    onSay={setPeople}
                  />
                </div>
              </>
            )}
            {!isAboutPeople && data.changes != null && data.matched_items > 0 && (
              <div className="text-pretty text-body">
                <h3 className="font-[600]">What changes</h3>
                <p className="num mt-1 text-ink-2">
                  {changes(data, found.usedAs as keyof typeof CHANGES)}
                  {!data.complete && " in this part of the file"}.
                  {kept > 0 &&
                    ` ${count(kept)} ${kept === 1 ? "stays as it is" : "stay as they are"}.`}
                </p>
                {!!data.first_keys?.length && (
                  <p className="num mt-1 text-ink-2 [overflow-wrap:anywhere]">
                    {data.first_keys.length < data.changes
                      ? `${data.first_keys.join(", ")} and ${count(data.changes - data.first_keys.length)} more`
                      : listed(data.first_keys)}
                  </p>
                )}
              </div>
            )}
            {data.problems.length > 0 && <Problems problems={data.problems} />}
            {data.examples && data.examples.length > 0 && <Matched examples={data.examples} />}
          </div>
        </section>
      </div>
    </>
  );
}
