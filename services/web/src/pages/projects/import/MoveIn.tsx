/** Moving in from another tool: say which, drop what it exports, see what it becomes, and go on here. */
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { http, refresh } from "@/api/client";
import { useAddress } from "@/lib/address";
import { bytes, count, date, percent, plural } from "@/lib/format";
import { useLeaving } from "@/lib/leave";
import { labelsAmong, PICTURE } from "@/pages/datasets/add/labels";
import { useBeginning, useMoveIn } from "@/pages/datasets/add/useIntake";
import { isRunning, type Job, JobProgress, useJob } from "@/shell/Jobs";
import { useOrg } from "@/shell/me";
import {
  Button,
  ButtonLink,
  Empty,
  Field,
  FileDrop,
  type FoundFile,
  messageOf,
  Notice,
  Page,
  Spinner,
  Textarea,
  toastError,
} from "@/ui";
import { StepPage } from "../../steps";
import { isCarrying, putDown } from "./carry";
import { DropZone } from "./DropZone";
import { type Export, exportsAmong, filesOf } from "./exports";
import { type Choices, Found, type Preview } from "./Found";
import { type Dropped, LABELS, mediaBytes, mediaNames, send, sendMedia, sort } from "./send";
import { TOOLS } from "./tools";

interface Moving {
  uri: string;
  name: string;
  dropped: Dropped;
  found: Preview;
}
interface Result {
  project_id: string;
  items: number;
  finished: number;
  suggested: number;
  skipped: number;
  labels: number;
  problems: string[];
}

const TITLE = "Bring a project from another tool";
const PROJECTS = { to: "/projects", label: "Projects" };
const STEPS = ["Tool", "Export", "Check"];

export default function MoveIn() {
  if (useMoveIn()) return <Mover />;
  return (
    <Page title={TITLE} back={PROJECTS}>
      <Empty title="You cannot create projects">An administrator can change your role.</Empty>
    </Page>
  );
}

function Mover() {
  const org = useOrg();
  const go = useNavigate();
  const { one, set } = useAddress();
  const files = useRef<FoundFile[]>([]);
  const [config, setConfig] = useState("");
  const [busy, setBusy] = useState<string | null>(isCarrying() ? "Looking at the files" : null);
  // Files that were dropped on another page, where people may have meant them without their labels.
  const [plain, setPlain] = useState<FoundFile[]>([]);
  // Several exports were dropped at once, and each becomes a project of its own.
  const [exports, setExports] = useState<Export[]>([]);
  const beginning = useBeginning();
  const [problem, setProblem] = useState<string | null>(null);
  const [moving, setMoving] = useState<Moving | null>(null);
  const [isSending, setSending] = useState(false);
  const job = useJob(one("job"), (ended) => {
    void refresh("/orgs/{org_id}/projects", "/orgs/{org_id}/datasets", "/orgs/{org_id}/jobs");
    const made = ended.result as Result | null;
    if (made && !made.problems.length) go(`/projects/${made.project_id}`, { replace: true });
  });
  useLeaving(isSending ? "The files are still being sent. Leaving stops it." : null);

  const again = () => {
    files.current = [];
    setPlain([]);
    setExports([]);
    setMoving(null);
    setProblem(null);
    set({ job: null });
  };

  async function look(more: FoundFile[]): Promise<void> {
    // A file that is dropped again replaces the one from before.
    const names = new Set(more.map((f) => f.path));
    files.current = [...files.current.filter((f) => !names.has(f.path)), ...more];
    setProblem(null);
    setBusy("Looking at the files");
    try {
      const several = await exportsAmong(files.current);
      setExports(several);
      if (several.length) return;
      const dropped = await sort(files.current, { config });
      const { labels } = dropped;
      if (!labels) {
        setProblem(
          "These are only pictures or the like. Add the file with the labels as well. If they are masks, add the photos that they belong to.",
        );
        return;
      }
      const uri = await send(org.id, labels.name, labels.blob, {
        onProgress: (n) =>
          setBusy(`Sending ${labels.name}, ${percent(n / Math.max(labels.blob.size, 1))}`),
      });
      setBusy("Reading the file");
      const { data } = await http.POST("/orgs/{org_id}/move-in/preview", {
        params: { path: { org_id: org.id } },
        body: { uri, pictures: mediaNames(dropped) },
      });
      setMoving({ uri, name: labels.title, dropped, found: data! });
    } catch (error) {
      setProblem(messageOf(error));
    } finally {
      setBusy(null);
    }
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: once, for files from another page
  useEffect(() => {
    const carried = putDown();
    if (!carried.length) return;
    void labelsAmong(carried).then((labels) => {
      const others = carried.filter((f) => !labels.includes(f));
      if (others.some((f) => !LABELS.test(f.path))) setPlain(others);
    });
    void look(carried);
  }, []);

  async function make({ uri, dropped }: Moving, choices: Choices): Promise<void> {
    setSending(true);
    const size = mediaBytes(dropped);
    try {
      const media = await sendMedia(org.id, dropped, {
        onProgress: (n) => setBusy(`Sending files, ${bytes(n)} of ${bytes(size)}`),
      });
      const { data } = await http.POST("/orgs/{org_id}/move-in", {
        params: { path: { org_id: org.id } },
        body: { uri, media_uris: media, ...choices },
      });
      setSending(false);
      set({ job: data!.id });
      void refresh("/orgs/{org_id}/jobs");
    } catch (error) {
      toastError(error);
    } finally {
      setSending(false);
      setBusy(null);
    }
  }

  const goPlain = plain.length > 0 && !busy && !one("job") && (
    <Button
      size="sm"
      variant={problem ? "secondary" : "ghost"}
      loading={beginning.isTaking}
      onClick={() => void beginning.take(plain, true)}
    >
      {plain.every((f) => PICTURE.test(f.path))
        ? "Take only the pictures"
        : "Go on without the labels"}
    </Button>
  );
  const page = { title: TITLE, back: PROJECTS, actions: !problem && goPlain };
  if (one("job")) {
    const isOpening = job?.result && !(job.result as unknown as Result).problems.length;
    return job && !isOpening ? <Outcome job={job} onAgain={again} /> : null;
  }
  if (moving && !busy) {
    return (
      <Found
        key={moving.uri}
        page={page}
        steps={STEPS}
        found={moving.found}
        dropped={moving.dropped}
        name={moving.name}
        size={mediaBytes(moving.dropped)}
        problem={problem ?? beginning.problem}
        onFiles={(more) => void look(more)}
        onMake={(choices) => void make(moving, choices)}
        onStep={(step) => {
          if (step === 2) return;
          again();
          if (step === 0) set({ from: null }, { push: true });
        }}
      />
    );
  }
  if (exports.length && !busy) {
    return (
      <StepPage
        {...page}
        steps={STEPS}
        at={1}
        onStep={(step) => {
          again();
          if (step === 0) set({ from: null }, { push: true });
        }}
        question="Which one comes first?"
        description={`These are ${count(exports.length)} exports, and each becomes a project of its own. Drop the files again for the next one.`}
      >
        <ul className="grid gap-2">
          {exports.map((e) => (
            <Offer
              key={e.file.path}
              name={e.file.path.split("/").at(-1)!}
              onClick={async () => {
                files.current = await filesOf(e, exports, files.current);
                void look([]);
              }}
            >
              {[e.items && plural(e.items, "item"), e.at && `last changed ${date(e.at)}`]
                .filter(Boolean)
                .join(", ")}
            </Offer>
          ))}
        </ul>
      </StepPage>
    );
  }
  const tool = TOOLS.find((t) => t.id === one("from"));
  if (!tool && !busy) {
    return (
      <StepPage
        {...page}
        steps={STEPS}
        question="Where are your labels now?"
        description="One export becomes a project here, with its items, its label schema and the labels people made."
      >
        <FileDrop
          page
          hint="Drop to look inside"
          onFiles={(dropped) => {
            set({ from: "folder" }, { push: true });
            void look(dropped);
          }}
        >
          <ul className="grid gap-2 sm:grid-cols-2">
            {TOOLS.map((t) => (
              <Offer key={t.id} name={t.name} onClick={() => set({ from: t.id }, { push: true })}>
                {t.takes}
              </Offer>
            ))}
          </ul>
        </FileDrop>
      </StepPage>
    );
  }
  return (
    <StepPage
      {...page}
      steps={STEPS}
      at={isSending ? 2 : 1}
      onStep={(step) => step === 0 && !busy && set({ from: null }, { push: true })}
      question={busy ?? tool!.question ?? `Export from ${tool!.name}`}
    >
      {busy ? (
        <Spinner className="size-8 text-accent" />
      ) : (
        <>
          <ol className="max-w-[66ch] space-y-4 text-reading text-ink-2">
            {tool!.steps.map((step, i) => (
              <li key={i} className="flex gap-4">
                <span className="num grid size-7 shrink-0 place-items-center rounded-full bg-pressed font-[620] text-ink text-small">
                  {i + 1}
                </span>
                <div className="min-w-0 flex-1">{step}</div>
              </li>
            ))}
          </ol>
          {tool!.hasConfig && (
            <Field label="Labeling configuration" optional className="mt-7 max-w-[66ch]">
              <Textarea
                value={config}
                onChange={(e) => setConfig(e.target.value)}
                placeholder="<View> … </View>"
                className="max-h-52 font-mono text-caption"
              />
            </Field>
          )}
          {(problem ?? beginning.problem) && (
            <Notice
              tone="bad"
              title="This cannot be moved in"
              className="mt-7"
              action={problem && goPlain}
            >
              {problem ?? beginning.problem}
            </Notice>
          )}
          <DropZone title="Add the export" onFiles={(dropped) => void look(dropped)}>
            Files, folders and ZIP archives, several at once. You see what they become before
            anything is made.
          </DropZone>
        </>
      )}
    </StepPage>
  );
}

/** One of the things to go on with, in a list. */
function Offer({
  name,
  onClick,
  children,
}: {
  name: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <li>
      <button
        type="button"
        onClick={onClick}
        className="flex h-full min-h-18 w-full flex-col justify-center rounded-md bg-pressed/60 px-5 py-3.5 text-left transition-colors hover:bg-accent-soft hover:text-accent-ink"
      >
        <span className="font-[620] text-heading [overflow-wrap:anywhere]">{name}</span>
        <span className="num text-small opacity-75">{children}</span>
      </button>
    </li>
  );
}

function Outcome({ job, onAgain }: { job: Job; onAgain: () => void }) {
  const page = { title: TITLE, back: PROJECTS };
  if (isRunning(job)) {
    return (
      <StepPage
        {...page}
        question="Your project is on its way"
        description="It opens when it is ready. This goes on when you leave the page."
      >
        <div className="max-w-xl">
          <JobProgress job={job} />
        </div>
      </StepPage>
    );
  }
  const made = job.result as Result | null;
  if (!made) {
    return (
      <StepPage {...page} question="Moving in did not work">
        <Notice tone="bad" className="mb-6">
          {job.error ?? "It was stopped"}
        </Notice>
        <Button size="lg" variant="primary" onClick={onAgain}>
          Try again
        </Button>
      </StepPage>
    );
  }
  const open = made.items - made.finished - made.skipped;
  return (
    <StepPage
      {...page}
      question={`${plural(made.items, "item")} and ${plural(made.labels, "label")} are here`}
      description={[
        made.finished && `${count(made.finished)} finished`,
        made.suggested && `${count(made.suggested)} with suggestions`,
        made.skipped && `${count(made.skipped)} skipped`,
        open > 0 && `${count(open)} still to label`,
      ]
        .filter(Boolean)
        .join(", ")}
    >
      <Notice tone="warn" title="What is changed or left out">
        <ul className="mt-1 max-h-72 space-y-0.5 overflow-auto [overflow-wrap:anywhere]">
          {made.problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      </Notice>
      <div className="mt-7 flex gap-2 max-sm:flex-col">
        <ButtonLink size="lg" variant="primary" to={`/projects/${made.project_id}`}>
          Open project
        </ButtonLink>
        <Button size="lg" variant="ghost" onClick={onAgain}>
          Move in more
        </Button>
      </div>
    </StepPage>
  );
}
