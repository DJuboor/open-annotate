/** Trying a model on a few items: which one, on what, what it costs, and what happens next. */
import { useState } from "react";
import { Link } from "react-router";
import { api, refresh, type Schemas } from "@/api/client";
import { compact, count, listed, plural } from "@/lib/format";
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
  messageOf,
  Notice,
  Segmented,
  Select,
  Skeleton,
  Waiting,
} from "@/ui";
import { items as itemsOf, things } from "../workflow";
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

/** What a run would cost, in a sentence. */
export function Price({ model, items }: { model: ProjectModel; items: number }) {
  if (isBuiltIn(model)) return "It costs nothing.";
  const tokens = model.tokens_per_item === null ? null : model.tokens_per_item * items;
  const cost = costOf(model, tokens);
  if (tokens === null) {
    return model.kind === "decision"
      ? "The price is not known before it has read the first items."
      : "What it costs depends on the service or machine behind it.";
  }
  const read = `It reads about ${compact(Math.round(tokens))} tokens${model.measured ? "" : ", estimated from some of your items"}`;
  if (cost === null)
    return `${read}.${isNearby(model.url) ? "" : " No price is known for this address."}`;
  return `${read}. That costs ${dollars(cost)} at the price of ${READ_ON}.`;
}

export function Trial({ here, onStarted }: { here: ProjectModels; onStarted: () => void }) {
  const project = useProject();
  const mayConnect = useCan("integrations.manage");
  const found = useItemsForModels(project.id);

  if (here.models.every((m) => m.problem)) {
    return (
      <div className="max-w-xl space-y-5 text-body">
        <h2 className="font-[640] text-title">None of your models can help here</h2>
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
          <p className="text-ink-2">An owner of your organization can connect another one.</p>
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
        <h2 className="font-[640] text-title">
          {isHelp
            ? "Let a model outline what it knows"
            : `Try a model on a few ${things(2, project.modality)}`}
        </h2>
        <Field
          label="Model"
          hint={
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
          <div className="space-y-1 text-small">
            {!model.knows.length && (
              <p>
                It labels {listed(model.does.slice(0, 8).map((n) => `“${n}”`))}
                {model.does.length > 8 && ` and ${model.does.length - 8} more`}.
              </p>
            )}
            {model.left.length > 0 && !model.knows.length && (
              <p>
                Left to people: {listed(model.left.slice(0, 8).map((n) => `“${n}”`))}
                {model.left.length > 8 && ` and ${model.left.length - 8} more`}.
              </p>
            )}
            {model.needs_people && !isHelp && (
              <p className="text-ink-2">{model.needs_people}. It can still help them.</p>
            )}
            {model.looks_a_second && (
              <p className="text-ink-2">
                It looks at {plural(model.looks_a_second, "picture")} of every second, and what it
                finds is followed in between.
              </p>
            )}
            {isBuiltIn(model) && (
              <p className="text-ink-2">
                {project.modality === "series"
                  ? "It marks every beat it finds in an ECG. People change those that are not normal, and get the ones that look least like the others first."
                  : "It is good at everyday things and weak at small ones, crowds and dancers."}
              </p>
            )}
            {model.takes_words && (
              <p className="pt-1">
                <Link
                  to={`/projects/${project.id}/models/words?model=${model.id}`}
                  className="text-accent-ink hover:underline"
                >
                  See what it finds, and try other words
                </Link>
              </p>
            )}
            <p className="text-ink-3">
              {isBuiltIn(model)
                ? "It runs on this server, and nothing is sent anywhere."
                : destination(model.url, thingsOf(project))}
            </p>
          </div>
        )}
        {!isWide && names}
        <Field
          label={isHelp ? "Label" : "Try it on"}
          hint={
            isHelp
              ? "People get these scans with the outlines already in them, and correct what is wrong. Scans that somebody works on or finished are left alone."
              : which === "open"
                ? "People get these items next, and do not see what the model said until you allow it. Only then does their agreement mean something."
                : "You see at once how good it is. Nothing about these items changes."
          }
        >
          <Segmented
            aria-label={isHelp ? "Label" : "Try it on"}
            value={which}
            onChange={setWhich}
            className="self-start"
            options={[
              { value: "open", label: `New items (${compact(found.open)})` },
              { value: "finished", label: `Items people finished (${compact(found.finished)})` },
            ]}
          />
        </Field>
        {there > 0 ? (
          <Field
            label="How many"
            hint={
              asksQuestions &&
              (items <= 10
                ? "Enough to look at what it says. To know how good it is, you need at least 100."
                : differ < 0
                  ? `${plural(items, "item is", "items are")} too few to be sure of anything. It gives a first impression.`
                  : differ === 0
                    ? `With ${items}, people must agree with every answer before you can be sure of 95 in 100.`
                    : `With ${items}, people may disagree with at most ${differ} before you can no longer be sure of 95 in 100.`)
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
              ? "There is no item left that nobody has started."
              : "Nobody has finished an item here without help yet."}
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
