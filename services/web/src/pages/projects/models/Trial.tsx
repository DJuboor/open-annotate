/** Trying a model on a few items: which one, on what, what it costs, and what happens next. */
import { useState } from "react";
import { Link } from "react-router";
import { api, refresh, type Schemas } from "@/api/client";
import { compact, count } from "@/lib/format";
import { useMedia } from "@/lib/media";
import { READ_ON } from "@/pages/settings/models/presets";
import { costOf, destination, dollars, isBuiltIn, isNearby } from "@/pages/settings/models/words";
import { useCan } from "@/shell/me";
import { type Project, useProject } from "@/shell/project";
import {
  Button,
  ButtonLink,
  Cover,
  Field,
  Info,
  messageOf,
  Notice,
  Segmented,
  Select,
  Skeleton,
  Waiting,
} from "@/ui";
import { items as itemsOf } from "../workflow";
import { LeftOut, leftOut, Requests } from "./Asked";
import { Names } from "./Names";
import { useItemsForModels } from "./rest";
import { ended, leastSure, mayDiffer } from "./words";

export type ProjectModels = Schemas["ProjectModels"];
type ProjectModel = Schemas["ProjectModel"];
type Items = Schemas["ItemsForModels"];

const THINGS: Partial<Record<Project["modality"], string>> = {
  text: "Texts",
  chat: "Chats",
  image: "Pictures",
};
export const thingsOf = (project: Project): string => THINGS[project.modality] ?? "Items";

/** Ten are enough to look at. How good a model is shows from a hundred on. */
const SIZES = [10, 100, 200, 300, 500];

/** The first of many names. */
const firstOf = (names: string[]): string =>
  names.length > 8
    ? `${names.slice(0, 8).join(", ")} and ${names.length - 8} more`
    : names.join(", ");

/** What a run would cost, in a sentence. */
export function Price({ model, items }: { model: ProjectModel; items: number }) {
  if (isBuiltIn(model)) return "Free";
  const tokens = model.tokens_per_item === null ? null : model.tokens_per_item * items;
  const cost = costOf(model, tokens);
  if (tokens === null) {
    return model.kind === "decision" ? "Price known after the first items" : "Price unknown";
  }
  const read = `About ${compact(Math.round(tokens))} tokens`;
  if (cost === null) return isNearby(model.url) ? read : `${read}, price unknown`;
  return `${read}, ${dollars(cost)} at the price of ${READ_ON}`;
}

export function Trial({ here, onStarted }: { here: ProjectModels; onStarted: () => void }) {
  const project = useProject();
  const mayConnect = useCan("integrations.manage");
  const found = useItemsForModels(project.id);

  if (here.models.every((m) => m.problem)) {
    return (
      <div className="max-w-xl space-y-5 text-body">
        <h2 className="font-[640] text-title">No model fits here</h2>
        <ul className="divide-y divide-line border-y">
          {here.models.map((m) => (
            <li key={m.id} className="py-3">
              <span className="font-[600]">{m.name}</span>
              <span className="block text-ink-2 text-small">{ended(m.problem ?? "")}</span>
            </li>
          ))}
        </ul>
        {mayConnect ? (
          <ButtonLink variant="primary" to="/settings/models?model=new">
            Connect another model
          </ButtonLink>
        ) : (
          <p className="text-ink-2">An owner can connect another one.</p>
        )}
      </div>
    );
  }
  if (!found) {
    return (
      <Waiting>
        <Skeleton className="h-96 max-w-120 rounded-lg" />
      </Waiting>
    );
  }
  return <Wishes models={here.models} found={found} onStarted={onStarted} />;
}

/** Which model, on which items, and on how many. */
function Wishes({
  models,
  found,
  onStarted,
}: {
  models: ProjectModel[];
  found: Items;
  onStarted: () => void;
}) {
  const project = useProject();
  const mayConnect = useCan("integrations.manage");
  const [modelId, setModelId] = useState(models.find((m) => !m.problem)?.id ?? null);
  // Work that is done already gives an answer at once.
  const [which, setWhich] = useState<"open" | "finished">(
    found.finished >= 100 || !found.open ? "finished" : "open",
  );
  // In scans people begin with what a model outlined, because that is most of the work.
  const isHelp = project.modality === "volume" && which === "open";
  const [size, setSize] = useState(isHelp ? Number.POSITIVE_INFINITY : 300);
  const isWide = useMedia("(min-width: 1024px)");
  const [said, setSaid] = useState<Record<string, string[]>>({});
  const model = models.find((m) => m.id === modelId);
  const there = found[which];
  const items = Math.min(size, there);
  const start = api.useMutation("post", "/projects/{project_id}/suggestions", {
    onSuccess: async () => {
      await refresh(
        "/projects/{project_id}/models",
        "/projects/{project_id}",
        "/orgs/{org_id}/jobs",
      );
      onStarted();
    },
  });
  const media = found[`${which}_media`];
  const canAskAny = !!model && leftOut(model, media) < there;
  const sizes = SIZES.filter((s, i) => s < there || (SIZES[i - 1] ?? 0) < there);
  const differ = mayDiffer(items, 0.95);
  const asksQuestions = !model?.needs_people;

  const names = model && model.knows.length > 0 && (
    <Names model={model} said={said} onChange={setSaid} />
  );

  return (
    <form
      className="grid gap-x-16 gap-y-10 lg:grid-cols-[minmax(0,30rem)_minmax(0,1fr)]"
      onSubmit={(e) => {
        e.preventDefault();
        if (!modelId) return;
        start.mutate({
          params: { path: { project_id: project.id } },
          body: {
            model_connection_id: modelId,
            limit: items,
            finished: which === "finished",
            compare: which === "open" && !isHelp,
            names: said,
            min_confidence: leastSure(project),
            resume: false,
            prioritize: false,
          },
        });
      }}
    >
      <div className="space-y-7">
        <h2 className="font-[640] text-title">{isHelp ? "Outline with a model" : "Try a model"}</h2>
        <Field
          label="Model"
          note={
            mayConnect && (
              <Link to="/settings/models?model=new" className="text-accent-ink hover:underline">
                Connect another model
              </Link>
            )
          }
        >
          <Select
            value={modelId}
            onChange={(id) => {
              setModelId(id);
              setSaid({});
            }}
            options={models.map((m) => ({
              value: m.id,
              label: m.name,
              description: m.problem ?? undefined,
              disabled: !!m.problem,
            }))}
          />
        </Field>
        {model && (
          <div className="space-y-3 text-small">
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 [&_dt]:text-ink-3">
              {!model.knows.length && (
                <>
                  <dt>Labels</dt>
                  <dd>{firstOf(model.does)}</dd>
                  {model.left.length > 0 && (
                    <>
                      <dt>Not</dt>
                      <dd>{firstOf(model.left)}</dd>
                    </>
                  )}
                </>
              )}
              {isBuiltIn(model) && (
                <>
                  <dt>Finds</dt>
                  <dd>
                    {project.modality === "series" ? (
                      "Every beat in an ECG"
                    ) : (
                      <>
                        Everyday things <Info>It is weak at small things and crowds.</Info>
                      </>
                    )}
                  </dd>
                </>
              )}
              {model.looks_a_second && (
                <>
                  <dt>Looks</dt>
                  <dd>
                    {model.looks_a_second}× a second{" "}
                    <Info>What it finds is followed in between.</Info>
                  </dd>
                </>
              )}
              {model.needs_people && !isHelp && (
                <>
                  <dt>Then</dt>
                  <dd>
                    People check all <Info>{model.needs_people}.</Info>
                  </dd>
                </>
              )}
            </dl>
            <p className="text-ink-3">
              {isBuiltIn(model) ? "Runs on this server" : destination(model.url, thingsOf(project))}
            </p>
            {model.takes_words && (
              <p>
                <Link
                  to={`/projects/${project.id}/models/words?model=${model.id}`}
                  className="text-accent-ink hover:underline"
                >
                  Try words
                </Link>
              </p>
            )}
          </div>
        )}
        {!isWide && names}
        <Field
          label="Items"
          hint={
            isHelp
              ? "People get these scans with the outlines in them. What somebody works on or finished is left alone."
              : which === "open"
                ? "People get these next, and do not see what the model said. Only then does their agreement mean something."
                : "You see at once how good it is. Nothing about these items changes."
          }
        >
          <Segmented
            aria-label="Items"
            value={which}
            onChange={setWhich}
            className="self-start"
            options={[
              { value: "open", label: `New (${compact(found.open)})` },
              { value: "finished", label: `Finished (${compact(found.finished)})` },
            ]}
          />
        </Field>
        {there > 0 ? (
          <Field
            label="How many"
            hint={
              asksQuestions &&
              (items <= 10
                ? "Enough for a first look. To know how good it is takes at least 100."
                : differ < 0
                  ? "Too few to be sure of anything."
                  : `With ${items}, people may disagree with ${differ || "none"} if you want to be sure of 95 in 100.`)
            }
          >
            <Segmented
              aria-label="How many"
              value={String(sizes.includes(size) ? size : sizes.at(-1))}
              onChange={(v) => setSize(Number(v))}
              className="self-start"
              options={sizes.map((s) => ({
                value: String(s),
                label: s < there ? count(s) : `All ${count(there)}`,
              }))}
            />
          </Field>
        ) : (
          <Notice>
            {which === "open"
              ? "No new items left"
              : "Nobody has finished an item without suggestions yet"}
          </Notice>
        )}
        {model && there > 0 && <LeftOut model={model} media={media} />}
        {start.error != null && <Notice tone="bad">{messageOf(start.error)}</Notice>}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 stays">
          <Button
            type="submit"
            variant="primary"
            size="lg"
            className="max-md:w-full"
            loading={start.isPending}
            disabled={!canAskAny || !!model.problem}
          >
            {isHelp ? "Label" : "Try it on"} {itemsOf(items, project.modality)}
          </Button>
          {model && items > 0 && (
            <p className="min-w-0 flex-1 text-ink-3 text-small max-md:hidden">
              <Requests model={model} />
              <Price model={model} items={items} />
            </p>
          )}
        </div>
      </div>
      {(isWide && names) || (
        <Cover
          looks={project.covers}
          modality={project.modality}
          room={5}
          className="h-full max-h-130 min-h-52 rounded-lg max-lg:hidden"
        />
      )}
    </form>
  );
}
