/**
 * The model that belongs to the project. It learns while people label and needs nothing: this shows
 * what it learned, how often it was right about what it had not seen, and lets it help.
 */
import { useState } from "react";
import { Link } from "react-router";
import { api, refresh, type Schemas } from "@/api/client";
import { count, plural } from "@/lib/format";
import { useJob } from "@/shell/Jobs";
import { useProject } from "@/shell/project";
import {
  Button,
  Cover,
  Info,
  Notice,
  Panel,
  Section,
  Segmented,
  Select,
  Setting,
  Spinner,
  Switch,
  Thumb,
  toastError,
} from "@/ui";
import { items, things } from "../workflow";
import { LearningCurve } from "./LearningCurve";
import { couldFinish, type Learned, type Question } from "./learning";
import { REFRESH } from "./rest";
import { Stand } from "./Stand";
import type { ProjectModels } from "./Trial";

const SHARES = [5, 10, 20, 50];

export function LearnedModel({
  found,
  below,
}: {
  found: Learned;
  /** Whose answers are shown below in detail: of this model, or of another one. */
  below?: "own" | "other";
}) {
  const [wanted, setWanted] = useState<string | null>(null);
  const q = found.questions.find((x) => x.id === wanted) ?? found.questions[0];
  const helps = found.asks_first || found.proposes;
  const isUseful = found.questions.some((x) => x.is_better);
  return (
    <section aria-label="What this project learned">
      {!q ? (
        <Beginning found={found} />
      ) : (
        <>
          {found.questions.length > 1 && (
            <Questions questions={found.questions} value={q.id} onChange={setWanted} />
          )}
          <Result q={q} found={found} helps={helps} isUseful={isUseful} />
        </>
      )}
      {q && (helps || isUseful) && <Help found={found} below={below} />}
      {q && below !== "own" && <Mixups q={q} />}
    </section>
  );
}

/** Which question the numbers are about: next to each other when there is room for all of them. */
function Questions({
  questions,
  value,
  onChange,
}: {
  questions: Question[];
  value: string;
  onChange: (id: string) => void;
}) {
  if (questions.length <= 3 && questions.every((q) => q.title.length < 24)) {
    return (
      <Segmented
        aria-label="Question"
        className="mb-8 max-sm:w-full"
        value={value}
        onChange={onChange}
        options={questions.map((q) => ({ value: q.id, label: q.title }))}
      />
    );
  }
  return (
    <Select
      aria-label="Question"
      className="mb-8 w-96 max-w-full"
      value={value}
      onChange={onChange}
      options={questions.map((q) => ({
        value: q.id,
        label: q.title,
        description: `Right about ${count(q.right)} of the last ${count(q.compared)}`,
      }))}
    />
  );
}

/** Before it learned anything: what it waits for. */
function Beginning({ found }: { found: Learned }) {
  const project = useProject();
  const isReady = found.finished >= found.needed;
  return (
    <>
      {found.problem && (
        <Notice tone="warn" className="mb-6" title="Cannot learn yet">
          {found.problem}
        </Notice>
      )}
      <Stand
        before="People finished"
        number={count(found.finished)}
        after={
          isReady
            ? things(found.finished, project.modality)
            : `of ${items(found.needed, project.modality)} needed`
        }
        aside={
          <Cover
            looks={project.covers}
            modality={project.modality}
            room={5}
            className="h-52 rounded-lg lg:h-80"
          />
        }
      >
        {found.problem ? null : isReady ? (
          <p className="flex items-center gap-2.5 text-body">
            <Spinner className="shrink-0 text-ink-3" />
            {found.learning ? "Learning" : "Waiting to learn"}
          </p>
        ) : (
          <p className="text-pretty text-body text-ink-2">
            Then a model on your own server proposes the answers.
          </p>
        )}
      </Stand>
    </>
  );
}

function Result({
  q,
  found,
  helps,
  isUseful,
}: {
  q: Question;
  found: Learned;
  helps: boolean;
  isUseful: boolean;
}) {
  const project = useProject();
  const change = useHelp();
  const usual = q.usual !== null && `Always “${q.usual}” would get ${count(q.usual_count)} right.`;
  return (
    <Stand
      before="Learned from your answers, and got right"
      number={count(q.right)}
      after={`of the last ${count(q.compared)} answers`}
      aside={<LearningCurve q={q} />}
      action={
        isUseful &&
        !helps && (
          <Button
            size="lg"
            variant="primary"
            loading={change.isPending}
            onClick={() => change.put({ asks_first: true, proposes: true })}
          >
            Let it help
          </Button>
        )
      }
    >
      <p className="text-pretty text-body text-ink-2">
        {q.is_better ? (
          <>
            From {items(found.learned_from, project.modality)} <Info>{usual}</Info>
          </>
        ) : (
          <>
            No better than always giving the same answer, so it proposes nothing yet.{" "}
            <Info>{usual}</Info>
          </>
        )}
      </p>
      {found.left_out.length > 0 && (
        <p className="text-pretty text-body text-ink-2">
          Not learned: {found.left_out.map((t) => `“${t}”`).join(", ")}{" "}
          <Info>It learns questions about the whole item with fixed answers.</Info>
        </p>
      )}
    </Stand>
  );
}

function useHelp() {
  const project = useProject();
  const change = api.useMutation("patch", "/projects/{project_id}/learned", {
    onSuccess: () =>
      refresh("/projects/{project_id}/learned", "/projects/{project_id}", ...REFRESH),
    onError: toastError,
  });
  const put = (body: Schemas["LearnedHelp"]) =>
    change.mutate({ params: { path: { project_id: project.id } }, body });
  return { isPending: change.isPending, put };
}

/** What it is used for. Each part can be changed by itself. */
function Help({ found, below }: { found: Learned; below?: "own" | "other" }) {
  const project = useProject();
  const change = useHelp();
  const kept = project.workflow.blind_percent ?? 0;
  const helps = found.asks_first || found.proposes;
  const answer = api.useMutation("post", "/projects/{project_id}/learned/suggestions", {
    onSuccess: () => refresh(...REFRESH),
    onError: toastError,
  });
  const running = useJob(answer.data?.id);
  const could = couldFinish(found);
  if (!helps && !could) return null;
  return (
    <Section title="How it helps">
      <Panel>
        {helps && (
          <>
            <Setting
              title="Unsure first"
              about="People get first what it is unsure about, because it learns most from these."
            >
              <Switch
                aria-label="Unsure first"
                checked={found.asks_first}
                disabled={change.isPending}
                onChange={(on) => change.put({ asks_first: on })}
              />
            </Setting>
            <Setting
              title="Propose answers"
              about="Where it is sure, its answer is there when somebody opens the item, and one key confirms it."
            >
              <Switch
                aria-label="Propose answers"
                checked={found.proposes}
                disabled={change.isPending}
                onChange={(on) => change.put({ proposes: on })}
              />
            </Setting>
            {below !== "other" && (
              <Setting
                title="Without suggestions"
                about="They show how good it is, because people tend to agree with what is there. Nobody knows which."
              >
                <Select
                  aria-label="Items without its answer"
                  className="w-32"
                  value={String(kept)}
                  disabled={change.isPending}
                  onChange={(v) => change.put({ blind_percent: Number(v) })}
                  options={[...new Set([...SHARES, kept])]
                    .sort((a, b) => a - b)
                    .map((s) => ({ value: String(s), label: s ? `${s} of 100` : "None" }))}
                />
              </Setting>
            )}
          </>
        )}
        <Setting
          title="Finish by itself"
          about={
            could && found.rest
              ? `People agreed with ${count(found.rest.agreed)} of ${count(found.rest.compared)} it was as sure of.`
              : "Not yet: that takes more items that people answer without seeing what it says."
          }
          note={
            could && found.rest
              ? `About ${count(could)} of ${items(found.rest.open, project.modality)} left`
              : undefined
          }
        >
          <Button
            loading={answer.isPending || running?.state === "queued"}
            disabled={running?.state === "running"}
            onClick={() => answer.mutate({ params: { path: { project_id: project.id } } })}
          >
            Show answers
          </Button>
        </Setting>
      </Panel>
    </Section>
  );
}

/** Connected models that say they can learn: they get the same answers. */
export function Pupils({ found, models }: { found: Learned; models: ProjectModels["models"] }) {
  const change = useHelp();
  const able = models.filter((m) => m.learns || m.id === found.pupil?.id);
  if (!able.length) return null;
  return (
    <Section title="Your own model">
      <Panel>
        {able.map((m) => {
          const pupil = found.pupil?.id === m.id ? found.pupil : null;
          return (
            <Setting
              key={m.id}
              title={m.name}
              about="It gets every item that people finish, and is asked again about open ones."
              note={
                pupil?.problem ? (
                  <span className="text-bad">{pupil.problem}</span>
                ) : (
                  pupil && `${plural(pupil.taught, "item")} so far`
                )
              }
            >
              <Switch
                aria-label={`${m.name} learns along`}
                checked={!!pupil}
                disabled={change.isPending}
                onChange={(on) => change.put({ pupil_id: on ? m.id : null })}
              />
            </Setting>
          );
        })}
      </Panel>
    </Section>
  );
}

function Mixups({ q }: { q: Question }) {
  const project = useProject();
  const most = q.mixups.filter((m) => m.tasks.length).slice(0, 6);
  if (!q.is_better || !most.length) return null;
  return (
    <Section title="What it mixes up" about="Sometimes the answer was wrong, and not the model.">
      <ul className="grid gap-x-8 gap-y-7 sm:grid-cols-2 lg:grid-cols-3">
        {most.map((m) => (
          <li key={`${m.said} ${m.people}`} className="min-w-0">
            <div className="flex items-baseline gap-3">
              <p className="min-w-0 flex-1 truncate font-[580] text-body" title={m.people}>
                {m.people || "No answer"}
              </p>
              <span className="num text-ink-3 text-small">{count(m.count)}×</span>
            </div>
            <p className="truncate text-ink-2 text-small" title={m.said}>
              It said {m.said || "nothing"}
            </p>
            <ul className="mt-2.5 grid grid-cols-4 gap-1.5">
              {m.tasks.map((t) => (
                <li key={t.id}>
                  <Link
                    to={`/tasks/${t.id}`}
                    aria-label={`Open ${t.item_key}`}
                    className="block rounded-[9px] transition-opacity hover:opacity-85"
                  >
                    <Thumb
                      item={{ ...t, modality: project.modality }}
                      className="aspect-square w-full"
                    />
                  </Link>
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </Section>
  );
}
