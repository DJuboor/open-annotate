/** What a file becomes, and what is wrong with it, before anything is made. */
import { type ReactNode, useEffect, useState } from "react";
import type { Schemas } from "@/api/client";
import { bytes, count, plural } from "@/lib/format";
import {
  Button,
  chooseFiles,
  Field,
  type FoundFile,
  Input,
  ItemName,
  Notice,
  Section,
  Segmented,
  Thumb,
} from "@/ui";
import { StepPage } from "../../steps";
import { type LabelSchema, SchemaEditor } from "./Schema";
import { type Dropped, fileOf } from "./send";
import { type Said, Who } from "./Who";

export type Preview = Schemas["MoveInPreview"];
export interface Choices {
  name: string;
  label_schema: LabelSchema;
  left_out: string[];
  empty: "todo" | "done";
  labeled: "todo" | "done";
  people: Said;
}

/** "Table of answers (Excel, CSV …)" → "a table of answers". Tools keep their names. */
const inSentence = (name: string): string =>
  /^(Table|Folder) /.test(name)
    ? `a ${name[0]!.toLowerCase()}${name.slice(1).replace(/ \(.*/, "")}`
    : name;

export function Found({
  page,
  steps,
  found,
  dropped,
  name: suggested,
  size,
  problem,
  onFiles,
  onMake,
  onStep,
}: {
  page: { title: string; back: { to: string; label: string }; actions?: ReactNode };
  steps: string[];
  found: Preview;
  dropped: Dropped;
  name: string;
  /** Bytes of the files that are sent when people go on. */
  size: number;
  /** Why files that were added since could not be read. */
  problem: string | null;
  /** More files, for example pictures that were missing. */
  onFiles: (files: FoundFile[]) => void;
  onMake: (choices: Choices) => void;
  onStep: (step: number) => void;
}) {
  const [name, setName] = useState(suggested);
  const [schema, setSchema] = useState(found.label_schema);
  const [leftOut, setLeftOut] = useState<ReadonlySet<string>>(new Set());
  // Nobody knows whether a picture is complete when its labels came with a map.
  const [open, setOpen] = useState<"empty" | "none" | "all">(found.at_places ? "all" : "empty");
  const [people, setPeople] = useState<Said>({});
  const counts = new Map(found.counts.map((c) => [c.id, c.count]));
  // The files say nothing about these, so somebody has to.
  const unknown = found.empty_items + found.unlisted;
  const isAsked = unknown > 0 || (found.finished > 0 && !found.has_talk);
  const parts = [
    found.finished && `${count(found.finished)} labeled by people`,
    found.checked && `${count(found.checked)} with nothing in them`,
    found.suggested && `${count(found.suggested)} with suggestions of a model`,
    found.at_places &&
      `${plural(found.at_places, "label")} for the pictures that show their places`,
    found.skipped && `${count(found.skipped)} skipped`,
    unknown && !found.at_places && `${count(unknown)} without labels`,
  ].filter(Boolean);
  const isUnnamed = [
    ...(schema.classes ?? []).map((c) => [c.id, c.name]),
    ...(schema.questions ?? []).flatMap((q) => [
      [q.id, q.title],
      ...(q.options ?? []).map((option) => [q.id, option.name]),
    ]),
  ].some(([id, text]) => !leftOut.has(id!) && !text!.trim());
  const add = async (folder: boolean) => {
    const files = await chooseFiles({ multiple: true, folder });
    if (files.length) onFiles(files);
  };
  const more = (
    <div className="flex gap-2">
      <Button size="xs" onClick={() => void add(false)}>
        Add files
      </Button>
      <Button size="xs" onClick={() => void add(true)}>
        Add a folder
      </Button>
    </div>
  );
  const onWeb = found.addresses - found.buckets.reduce((sum, b) => sum + b.count, 0);
  return (
    <StepPage
      {...page}
      steps={steps}
      at={2}
      onStep={onStep}
      question={`${plural(found.items, "item")} and ${plural(found.labels, "label")}${found.complete ? "" : ", so far"}`}
      description={`From ${inSentence(found.format_name)}${parts.length ? `: ${parts.join(", ")}` : ""}.${found.complete ? "" : " The file is large. This is what its first part has."}`}
      preview={found.items > 0 && <Examples found={found} dropped={dropped} />}
      previewTitle="The first items"
      note={
        size > 0
          ? `${bytes(size)} of files are sent first.`
          : found.addresses > 0
            ? "Files stay at their addresses."
            : null
      }
      buttons={
        <>
          <Button size="lg" variant="ghost" onClick={() => onStep(1)}>
            Start over
          </Button>
          {found.items > 0 && (
            <Button
              size="lg"
              variant="primary"
              disabled={!name.trim() || isUnnamed}
              onClick={() =>
                onMake({
                  name: name.trim(),
                  label_schema: schema,
                  left_out: [...leftOut],
                  empty: open === "none" ? "done" : "todo",
                  labeled: open === "all" ? "todo" : "done",
                  people,
                })
              }
            >
              Create project
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-4">
        {problem && <Notice tone="bad">{problem}</Notice>}
        {found.missing > 0 && (
          <Notice
            tone={found.items ? "warn" : "bad"}
            title={`${plural(found.missing, "file")} missing`}
            action={more}
          >
            The labels are about {found.missing_examples.join(", ")}
            {found.missing > found.missing_examples.length && " and others"}. Without the file, an
            item and its labels are left out.
          </Notice>
        )}
        {found.buckets
          .filter((b) => !b.connection)
          .map((b) => (
            <Notice
              key={b.address}
              tone="warn"
              title={`${b.address} is not connected`}
              action={more}
            >
              {plural(b.count, "item is", "items are")} in this bucket. Connect it in Settings,
              Storage, first, or add the files here. Otherwise they cannot be opened.
            </Notice>
          ))}
        {onWeb > 0 && (
          <Notice title={`${plural(onWeb, "file")} on the web`} action={more}>
            They stay at their addresses. If those open only for people who are signed in, as in
            many exports of Labelbox, add the files here.
          </Notice>
        )}
      </div>
      {found.items > 0 && (
        <>
          <Field label="Name of the project" className="mt-8 max-w-md first:mt-0">
            <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={200} />
          </Field>
          {isAsked && (
            <div className="mt-6">
              <p className="mb-1.5 font-[560] text-small">What is still to label?</p>
              <Segmented
                aria-label="What is still to label?"
                value={unknown || open === "all" ? open : "none"}
                onChange={setOpen}
                className="max-sm:flex max-sm:flex-col max-sm:[&>button]:flex-none"
                options={[
                  ...(unknown
                    ? [
                        {
                          value: "empty" as const,
                          label: found.at_places
                            ? "Pictures without labels"
                            : `${count(unknown)} without labels`,
                        },
                      ]
                    : []),
                  { value: "none", label: "Nothing" },
                  ...((found.finished || found.at_places) && !found.has_talk
                    ? [{ value: "all" as const, label: "All, starting from these labels" }]
                    : []),
                ]}
              />
            </div>
          )}
          {found.people.length > 0 && (
            <Section
              title="Who labeled"
              description="What a member labeled counts as theirs, in later files too, and they are added to the project. Everybody else stays a name, which takes no seat. You can also say this later, in the settings of the project under People."
              className="mt-10"
            >
              <Who
                people={found.people}
                total={found.people_count}
                said={people}
                onSay={setPeople}
              />
            </Section>
          )}
          <Section
            title="Label schema"
            description={
              found.has_own_schema
                ? undefined
                : "The file has no setup, so this is what its labels say. Correct what is wrong."
            }
            className="mt-10"
          >
            <SchemaEditor
              schema={schema}
              counts={counts}
              leftOut={leftOut}
              onChange={setSchema}
              onLeaveOut={setLeftOut}
            />
          </Section>
          {found.problems.length > 0 && (
            <Section title="What is changed or left out" className="mt-10">
              <ul className="space-y-1 text-body text-ink-2 [overflow-wrap:anywhere]">
                {found.problems.map((problem) => (
                  <li key={problem}>{problem}</li>
                ))}
              </ul>
            </Section>
          )}
        </>
      )}
    </StepPage>
  );
}

/** The first items, as pictures where they were dropped with the labels. */
function Examples({ found, dropped }: { found: Preview; dropped: Dropped }) {
  const [pictures, setPictures] = useState<Record<string, string>>({});
  useEffect(() => {
    if (found.modality !== "image") return;
    const made: string[] = [];
    let isOver = false;
    for (const { key } of found.examples) {
      void fileOf(dropped, key)?.then((file) => {
        if (isOver) return;
        const url = URL.createObjectURL(file);
        made.push(url);
        setPictures((others) => ({ ...others, [key]: url }));
      });
    }
    return () => {
      isOver = true;
      made.forEach(URL.revokeObjectURL);
    };
  }, [found, dropped]);
  const hidden = found.items - found.examples.length;
  return (
    <section
      aria-label="The first items"
      className="h-full overflow-y-auto rounded-md bg-ground p-4"
    >
      <h2 className="mb-3 font-[620] text-small max-lg:hidden">The first items</h2>
      <ul className="grid grid-cols-2 gap-x-3 gap-y-4">
        {found.examples.map((e) => (
          <li key={e.key} className="min-w-0">
            <Thumb
              item={{
                modality: found.modality,
                thumb_url: pictures[e.key] ?? null,
                preview: e.preview || null,
              }}
              className="aspect-3/2 w-full rounded-sm bg-surface"
            />
            <ItemName name={e.key} className="mt-1.5 font-[560] text-small" />
            {(e.labels > 0 || !found.at_places) && (
              <p className="num text-ink-3 text-small">{plural(e.labels, "label")}</p>
            )}
          </li>
        ))}
      </ul>
      {hidden > 0 && <p className="num mt-4 text-ink-2 text-small">and {count(hidden)} more</p>}
    </section>
  );
}
