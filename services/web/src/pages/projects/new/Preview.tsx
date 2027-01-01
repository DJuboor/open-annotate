/** What people will see while they label: the editor with one of the chosen items. It can be tried. */
import { Shuffle } from "lucide-react";
import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { api, type Schemas } from "@/api/client";
import { openTopicOf, readContent } from "@/editor/chat/content";
import { Opening } from "@/editor/chat/Opening";
import { SessionProvider } from "@/editor/context";
import { EDITORS } from "@/editor/EditorPage";
import { type EditorActions, EditorActionsProvider } from "@/editor/Frame";
import { EditorSession } from "@/editor/session";
import type { Workspace } from "@/editor/types";
import { cn } from "@/lib/cn";
import { useMedia } from "@/lib/media";
import { ShortcutScope } from "@/lib/shortcuts";
import { ButtonLink, IconButton, type Modality, Skeleton, Spinner, Waiting } from "@/ui";

type Schema = Schemas["LabelSchema"];
type ItemView = Schemas["ItemView"];
type Choice = { datasetId: string; modality: Modality; filter: Schemas["ItemFilter"] };

const nothing = async () => {};
const actionsFor = (trial: EditorActions["trial"]): EditorActions => ({
  permissions: [],
  leave: null,
  submit: nothing,
  sendBack: nothing,
  skip: nothing,
  claim: nothing,
  takeBack: nothing,
  reload: () => {},
  trial,
});
const BESIDE = actionsFor("beside");
const STACKED = actionsFor("stacked");
const CALM = 300;
/** Kinds with a timeline or several views, which need more room than the page may have. */
const TALL: Modality[] = ["video", "audio", "pointcloud", "series", "volume"];

/** One of the chosen items, or null as long as none is ready. */
export function useExample(chosen: Choice | null, skip = 0) {
  const datasetId = chosen?.datasetId ?? "";
  return api.useQuery(
    "post",
    "/datasets/{dataset_id}/items/example",
    {
      params: { path: { dataset_id: datasetId }, query: { skip } },
      body: { ...chosen?.filter, modality: chosen?.modality },
    },
    {
      enabled: !!chosen,
      // Links to files hold for a while, and another item would take away what people tried.
      staleTime: (q) => (q.state.data ? 600_000 : 0),
      refetchInterval: (q) => (q.state.data ? false : 1500),
      placeholderData: (before, query) =>
        query?.queryKey[2]?.params.path.dataset_id === datasetId ? before : undefined,
    },
  );
}

export function Preview({
  chosen,
  schema,
  total,
  isArriving,
}: {
  chosen: Choice;
  /** Nothing until somebody has chosen one. */
  schema: Schema | null;
  /** How many items there are to choose an example from. */
  total: number;
  /** Files are on their way, and the first may be there in a moment. */
  isArriving: boolean;
}) {
  const [skip, setSkip] = useState(0);
  const box = useRef<HTMLElement>(null); // keys of the editor work while it has the focus
  const { data: item } = useExample(chosen, skip);
  const topic = item?.modality === "chat" ? openTopicOf(readContent(item.content)) : null;
  const isWide = useMedia("(min-width: 1024px)");
  const another = () => setSkip(1 + Math.floor(Math.random() * Math.min(total - 1, 1000)));
  return (
    <section
      ref={box}
      tabIndex={-1}
      aria-label="What people will see"
      className="flex h-full min-h-0 flex-col overflow-hidden rounded-md bg-ground outline-none"
    >
      <header className="flex h-12 shrink-0 items-center gap-2 pr-2 pl-4 text-small">
        <h2 className="min-w-0 flex-1 truncate font-[620]">
          {isWide ? "What people will see" : "One of your items"}
        </h2>
        {total > 1 && <IconButton icon={Shuffle} label="Another item" onClick={another} />}
      </header>
      {topic ? (
        <div className="grid flex-1 place-content-center justify-items-center gap-6 p-6">
          <Opening title={topic}>
            Nobody has talked about this yet, so there is nothing to label.
          </Opening>
          <ButtonLink to={`/projects/new?talk=talk-compare&dataset=${chosen.datasetId}&step=2`}>
            Let people talk with models
          </ButtonLink>
        </div>
      ) : item ? (
        <ShortcutScope value={box}>
          <Attempt key={`${item.id} ${item.beside?.length}`} item={item} schema={schema ?? {}} />
        </ShortcutScope>
      ) : item === null && !total && !isArriving ? (
        <p className="grid flex-1 place-items-center p-6 text-center text-body text-ink-2">
          There is no item to show.
        </p>
      ) : item === null ? (
        <div className="grid flex-1 place-items-center p-6 text-center text-body text-ink-2">
          <p className="flex max-w-72 flex-col items-center gap-3">
            <Spinner className="size-6 text-accent" />
            {isArriving
              ? "The first file is on its way. It appears here as people will see it."
              : "The items are being prepared. The first one appears here."}
          </p>
        </div>
      ) : (
        <Waiting>
          <div className="flex flex-1 gap-2 p-2">
            <Skeleton className="h-full flex-1 rounded-md" />
          </div>
        </Waiting>
      )}
    </section>
  );
}

/** What people see when they talk with models, with a first turn that we made up. */
export function TalkPreview({
  schema,
  rules,
  item,
  turns,
}: {
  schema: Schema;
  rules: Schemas["Talk"];
  item: ItemView;
  turns: Schemas["TurnOut"][];
}) {
  const box = useRef<HTMLElement>(null);
  // Only another kind of task or another number of answers makes another example.
  const kind = `${item.id} ${rules.answers}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: kind says when it is another one
  const example = useMemo(() => ({ item, turns, talk: rules }), [kind]);
  return (
    <section
      ref={box}
      tabIndex={-1}
      aria-label="What people will see"
      className="flex h-full min-h-0 flex-col overflow-hidden rounded-md bg-ground outline-none"
    >
      <h2 className="flex h-12 shrink-0 items-center px-4 font-[620] text-small">
        What people will see, with an invented example
      </h2>
      <ShortcutScope value={box}>
        <Attempt key={kind} schema={schema} {...example} />
      </ShortcutScope>
    </section>
  );
}

/** Editors read the classes once, when they open, so another schema opens it anew. */
function Attempt({
  item,
  schema,
  talk,
  turns,
}: {
  item: ItemView;
  schema: Schema;
  talk?: Schemas["Talk"];
  turns?: Schemas["TurnOut"][];
}) {
  const roomy = useMedia("(min-width: 1680px)");
  const [calm, setCalm] = useState(schema);
  useEffect(() => {
    const timer = setTimeout(() => setCalm(schema), CALM);
    return () => clearTimeout(timer);
  }, [schema]);
  const session = useMemo(() => {
    const workspace = workspaceFor(calm, item);
    workspace.project.workflow.talk = talk;
    return new EditorSession({ ...workspace, turns }, null, true);
  }, [calm, item, talk, turns]);
  useEffect(() => () => void session.close(), [session]);
  const Editor = EDITORS[item.modality];
  const isEmpty = !calm.classes?.length && !calm.questions?.length;
  return (
    <SessionProvider session={session}>
      <EditorActionsProvider value={roomy && !isEmpty ? BESIDE : STACKED}>
        <div className="min-h-0 flex-1 overflow-y-auto" key={JSON.stringify(calm)}>
          <div className={cn("relative h-full", TALL.includes(item.modality) && "min-h-[58rem]")}>
            <Suspense>
              <Editor />
            </Suspense>
            {isEmpty && (
              <p className="absolute inset-x-2 bottom-2 grid h-[calc(54%-1.5rem)] place-items-center rounded-md bg-surface p-6 text-center text-body text-ink-2">
                Classes and questions appear here.
              </p>
            )}
          </div>
        </div>
      </EditorActionsProvider>
    </SessionProvider>
  );
}

const workspaceFor = (label_schema: Schema, item: ItemView): Workspace => ({
  task: { id: "preview", state: "todo", round: 0, batch_name: null, due_at: null },
  project: { id: "preview", name: "", instructions: "", workflow: {} },
  item,
  response_order: [],
  former_parts: [],
  label_schema,
  work: null,
  annotations: [],
  others: [],
  shown: null,
  returned_because: null,
  comments: [],
});
