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
        <Notice tone="warn" className="mb-6" title="This project cannot learn yet">
          {found.problem}
        </Notice>
      )}
      <Stand
        before="People finished"
        number={count(found.finished)}
        after={
          isReady
            ? things(found.finished, project.modality)
            : `of the ${count(found.needed)} ${things(found.needed, project.modality)} it takes until this project learns from them`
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
            {found.learning
              ? "Learning from them now. This takes a few seconds."
              : "It learns from them next. Other work in the background comes first."}
          </p>
        ) : (
          <p className="text-pretty text-body text-ink-2">
            Then it can propose the answers, and you see here how often it is right. It runs on your
            own server and needs no key.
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
  const usual =
    q.usual !== null &&
    `Always saying “${q.usual}” would be right about ${count(q.usual_count)} of them.`;
  return (
    <Stand
      before="This project learned from your answers. It was right about"
      number={count(q.right)}
      after={`of the last ${count(q.compared)} answers it had not seen`}
      aside={<LearningCurve q={q} />}
      action={
        isUseful &&
        !helps && (
          <>
            <Button
              size="lg"
              variant="primary"
              loading={change.isPending}
              onClick={() => change.put({ asks_first: true, proposes: true })}
            >
              Let it help
            </Button>
            <p className="mt-3 text-pretty text-ink-2 text-small max-md:-mt-4">
              People get first what it is unsure about, and see its answer where it is sure.
            </p>
          </>
        )
      }
    >
      <p className="text-pretty text-body text-ink-2">
        {q.is_better ? (
          <>
            It learned from {items(found.learned_from, project.modality)}. {usual}
          </>
        ) : (
          <>
            That is no better than always giving the same answer. {usual} So it proposes nothing for
            this question, and tries again when there are more answers.
          </>
        )}
      </p>
      {found.left_out.length > 0 && (
        <p className="text-pretty text-body text-ink-2">
          People answer {found.left_out.map((t) => `“${t}”`).join(", ")} themselves. It only learns
          questions about the whole item with fixed answers.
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
    <Section title={helps ? "How it helps" : "What else it can do"}>
      <Panel>
        {helps && (
          <>
            <Setting
              title="Ask people first what it is unsure about"
              description="It learns most from these. Other items are mixed in, so that nothing rare is missed."
            >
              <Switch
                aria-label="Ask people first what it is unsure about"
                checked={found.asks_first}
                disabled={change.isPending}
                onChange={(on) => change.put({ asks_first: on })}
              />
            </Setting>
            <Setting
              title="Propose the answer when it is sure"
              description="It is there when somebody opens the item. One key says that it is right."
            >
              <Switch
                aria-label="Propose the answer when it is sure"
                checked={found.proposes}
                disabled={change.isPending}
                onChange={(on) => change.put({ proposes: on })}
              />
            </Setting>
            {below !== "other" && (
              <Setting
                title="Keep some items without its answer"
                description="People do not know which. Only these show how good it is, because people tend to agree with what is already there."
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
          title="Finish what it is sure of"
          description={
            could && found.rest
              ? `It could finish about ${count(could)} of the ${items(found.rest.open, project.modality)} that are left. People agreed with ${count(found.rest.agreed)} of ${count(found.rest.compared)} it was as sure of. You see its answers before it finishes any.`
              : "It is not certain yet that people would agree with 95 of 100. That takes more items that they answer without seeing what it says. You can look at its answers, and at what it could finish with a lower goal."
          }
        >
          <Button
            loading={answer.isPending || running?.state === "queued"}
            disabled={running?.state === "running"}
            onClick={() => answer.mutate({ params: { path: { project_id: project.id } } })}
          >
            See its answers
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
              title={`${m.name} learns along`}
              description={
                pupil?.problem ? (
                  <span className="text-bad">{pupil.problem}</span>
                ) : pupil ? (
                  `It got ${plural(pupil.taught, "finished item")} so far, and is asked about open ones again when it has learned more.`
                ) : (
                  "It gets every item that people finish, with their labels, and is asked about open ones again."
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
    <Section
      title="What it mixes up"
      description="Sometimes it is the answer that was wrong. Open some to see."
    >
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
