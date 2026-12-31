/**
 * A model of your own from the labels of this project: what there is to learn from, the training
 * itself, and what came out of it.
 */
import { Fragment, useState } from "react";
import { api } from "@/api/client";
import { count, percent, plural } from "@/lib/format";
import { useCan } from "@/shell/me";
import { useProject } from "@/shell/project";
import {
  Button,
  ButtonLink,
  Code,
  Notice,
  Panel,
  Section,
  Skeleton,
  Swatch,
  toastError,
} from "@/ui";
import { KeepTogether } from "../../KeepTogether";
import { eachOf, keepInWords, remedyInWords, willFlatter } from "../../together";
import { Stand } from "../Stand";
import { readAgain, useTraining } from "./data";
import { Learning } from "./Learning";
import { OneModel, Trained } from "./Trained";
import type { Training as Found, Lesson } from "./words";

/** Of one class. The server trains no model with fewer. */
const LEAST_OBJECTS = 5;

export function Training({ found }: { found: Found }) {
  const [newest] = found.models;
  return (
    <section aria-label="A model from your labels">
      {found.failed && !found.now && (
        <Notice tone="bad" className="mb-8" title="The last training gave no model">
          {found.failed.problem}
        </Notice>
      )}
      {found.now ? (
        <>
          <Learning now={found.now} />
          {found.models.length > 0 && (
            <Section title="Models so far">
              <Panel>
                {found.models.map((m) => (
                  <OneModel key={m.id} model={m} />
                ))}
              </Panel>
            </Section>
          )}
        </>
      ) : newest ? (
        <Trained found={found} newest={newest} />
      ) : (
        <Beginning found={found} />
      )}
    </section>
  );
}

/** Has a model trained on everything that is finished by now. */
export function useTrain() {
  const project = useProject();
  const train = api.useMutation("post", "/projects/{project_id}/training", {
    onSuccess: async () => {
      await readAgain();
      document.querySelector("[data-scroll]")?.scrollTo(0, 0); // the progress is at the top
    },
    onError: toastError,
  });
  return {
    isPending: train.isPending,
    /** Without keepTogether, the pictures are divided as the last time. */
    start: (keepTogether?: string) =>
      train.mutate({
        params: { path: { project_id: project.id } },
        body: { keep_together: keepTogether },
      }),
  };
}

function Beginning({ found }: { found: Found }) {
  const project = useProject();
  const train = useTrain();
  const [keep, setKeep] = useState<string>();
  const other = useTraining(project.id, keep !== undefined, keep);
  const lesson = (keep !== undefined && other.data?.lesson) || found.lesson;
  if (!lesson) return <Skeleton className="h-96 w-full rounded-lg" />;
  const pictures = lesson.pictures + lesson.checking;
  const most = Math.max(0, ...lesson.classes.map((c) => c.objects));
  if (pictures < found.needed || most < LEAST_OBJECTS) {
    const [before, number, after] =
      pictures < found.needed
        ? ["Finished with labels", pictures, `of the ${count(found.needed)} pictures`]
        : ["The most labeled class has", most, `of the ${LEAST_OBJECTS} objects`];
    return (
      <Stand
        before={before}
        number={count(number)}
        after={`${after} it takes to train a model on them`}
        aside={<Classes lesson={lesson} title="Labeled so far" />}
      >
        <p className="text-pretty text-body text-ink-2">
          Then one click makes a model that finds the same things in the other pictures. A few
          hundred pictures make a good one.
        </p>
      </Stand>
    );
  }
  const { alike, remedy, keep_together: by } = lesson;
  const isFair = lesson.checking >= 5 && lesson.pictures > 0;
  return (
    <Stand
      before="Train a model on your labels. There are"
      number={count(lesson.objects)}
      after={`${lesson.outlines ? "outlines and boxes" : "labels"} in ${plural(pictures, "finished picture")} to learn from`}
      note={
        <div className="space-y-5">
          <p className="text-pretty text-body text-ink-2">
            It finds the same things in other pictures, runs on your own model server, and is yours
            to take along. {plural(lesson.checking, "picture")}{" "}
            {lesson.from_export
              ? "of the splits in your last export show how good it is."
              : "are kept aside to see how good it is."}
            {lesson.from_export && by && ` There ${eachOf(by)} is kept together, and here too.`}
          </p>
          {!lesson.from_export && (
            <KeepTogether
              value={by}
              onChange={(chosen) => setKeep(chosen ?? "nothing")}
              offered={lesson.choices}
              total={pictures}
              modality="image"
            />
          )}
          {!isFair ? (
            <Notice tone="warn">
              Too few pictures are left to check the model on, or to learn from. Keep something else
              together, or nothing.
            </Notice>
          ) : (
            alike?.is_much && (
              <Notice tone="warn">
                <p>
                  {willFlatter(alike)}
                  {remedy && ` ${remedyInWords(remedy)}`}
                </p>
                {remedy && (
                  <Button size="sm" className="mt-3" onClick={() => setKeep(remedy.by)}>
                    {keepInWords(remedy.by)}
                  </Button>
                )}
              </Notice>
            )
          )}
        </div>
      }
      aside={<Classes lesson={lesson} title="What it learns" hasNotes />}
      action={
        found.servers.length > 0 && (
          <Button
            size="lg"
            variant="primary"
            loading={train.isPending}
            disabled={!isFair}
            onClick={() => train.start(keep)}
          >
            Train a model
          </Button>
        )
      }
    >
      {found.servers.length === 0 && <NoServer />}
    </Stand>
  );
}

/** Nothing here can train: what it takes, instead of a button that does nothing. */
export function NoServer() {
  const mayConnect = useCan("integrations.manage");
  return (
    <div className="space-y-3 border-t pt-5">
      <p className="text-pretty text-body">
        Training needs the model server. Start it next to OpenAnnotate:
      </p>
      <Code>COMPOSE_PROFILES=models docker compose up -d</Code>
      {mayConnect ? (
        <>
          <p className="text-pretty text-body text-ink-2">
            Then connect it with the address <code className="font-mono">http://models:8090</code>.
            If yours is connected already, update it and check it again.
          </p>
          <ButtonLink to="/settings/models?model=new&kind=model-server">
            Connect a model server
          </ButtonLink>
        </>
      ) : (
        <p className="text-pretty text-body text-ink-2">
          Then an owner of your organization connects it.
        </p>
      )}
    </div>
  );
}

const SHOWN = 12;

/** What there is of each class. Rare ones are where more labels help most. */
function Classes({
  lesson,
  title,
  hasNotes = false,
}: {
  lesson: Lesson;
  title: string;
  hasNotes?: boolean;
}) {
  const project = useProject();
  const colors = new Map(project.label_schema.classes?.map((c) => [c.id, c.color]));
  const most = Math.max(lesson.classes[0]?.objects ?? 0, 1);
  const shown = lesson.classes.slice(0, SHOWN);
  const rare = lesson.classes.slice(SHOWN);
  return (
    <>
      <h2 className="mb-3 font-[600] text-heading">{title}</h2>
      <ul>
        {shown.map((c, i) => (
          <Fragment key={c.id}>
            {hasNotes && c.note && c.note !== shown[i - 1]?.note && (
              <li className="pt-4 pb-1 font-[540] text-ink-3 text-small">{c.note}</li>
            )}
            <li className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1.5 py-2.5">
              <span className="flex min-w-0 items-center gap-2">
                <Swatch color={colors.get(c.id) ?? "var(--ink-4)"} />
                <span className="truncate font-[560] text-body">{c.name}</span>
              </span>
              <span className="num text-body">{count(c.objects)}</span>
              <span className="col-span-2 h-1.5 overflow-hidden rounded-full bg-hover" aria-hidden>
                <span
                  className="block h-full rounded-full bg-accent"
                  style={{ width: percent(c.objects / most) }}
                />
              </span>
            </li>
          </Fragment>
        ))}
      </ul>
      {rare.length > 0 && (
        <p className="mt-2 text-ink-3 text-small">
          And {count(rare.length)} classes with {count(rare[0]!.objects)} labels or fewer
        </p>
      )}
    </>
  );
}
