/** Moving projects to another version of their label schema, with what that does to the labels. */
import { TriangleAlert } from "lucide-react";
import { useState } from "react";
import { api, http, refresh, type Schemas } from "@/api/client";
import { count, plural } from "@/lib/format";
import { Button, Dialog, LoadError, Select, Skeleton, toast, toastError, Waiting } from "@/ui";
import { tasksChanged } from "../tasks/data";

type Project = Pick<Schemas["ProjectOut"], "id" | "name">;
type Version = Pick<Schemas["VersionOut"], "id" | "version">;

const PATH = "/projects/{project_id}/ontology/{ontology_version_id}";
const ALL = "/ontologies/{ontology_id}/versions/{ontology_version_id}/projects";
type Answer = { confirm?: boolean; moves?: string[] };

/** Refused with labels_do_not_fit when labels would not fit, unless they were confirmed. */
export async function moveTo(project: Project, to: Version, query: Answer = {}): Promise<void> {
  const path = { project_id: project.id, ontology_version_id: to.id };
  await http.POST(PATH, { params: { path, query } });
  toast(`People label with version ${to.version} in “${project.name}” now`);
  versionsChanged();
}

/** After projects moved: they are in many lists, and their labels may have changed. */
export function versionsChanged(): void {
  void tasksChanged();
  void refresh(
    "/projects/{project_id}/ontology",
    "/ontologies/{ontology_id}/versions",
    "/orgs/{org_id}/ontologies",
  );
}

/** Starts moving all projects at an earlier version. Refused as moveTo is, once for all. */
export async function moveAllTo(
  ontologyId: string,
  to: Version,
  query: Answer = {},
): Promise<Schemas["JobOut"]> {
  const path = { ontology_id: ontologyId, ontology_version_id: to.id };
  const { data } = await http.POST(ALL, { params: { path, query } });
  return data!;
}

const SHOWN = 12;
/** No id has a colon in it. */
const LEAVE = ":";

/** What gets the labels of each thing that is gone, by its path. */
type Takers = Record<string, string>;
const movesOf = (takers: Takers): string[] =>
  Object.entries(takers)
    .filter(([, id]) => id !== LEAVE)
    .map(([path, id]) => `${path}:${id}`);

export function Move({
  project,
  to,
  onClose,
}: {
  project: Project;
  to: Version;
  onClose: () => void;
}) {
  const [takers, setTakers] = useState<Takers>({});
  const { data: move, error } = api.useQuery(
    "get",
    PATH,
    {
      params: {
        path: { project_id: project.id, ontology_version_id: to.id },
        query: { moves: movesOf(takers) },
      },
    },
    { staleTime: 0, placeholderData: (before) => before },
  );
  return (
    <Decide
      title={`Use version ${to.version} in “${project.name}”`}
      of="this project"
      {...{ to, move, error, takers, setTakers, onClose }}
      onGo={(answer) => moveTo(project, to, answer)}
    />
  );
}

/** The same question for all projects at an earlier version, with one answer. */
export function MoveAll({
  ontologyId,
  count: projects,
  to,
  onStart,
  onClose,
}: {
  ontologyId: string;
  count: number;
  to: Version;
  onStart: (job: Schemas["JobOut"]) => void;
  onClose: () => void;
}) {
  const [takers, setTakers] = useState<Takers>({});
  const { data: move, error } = api.useQuery(
    "get",
    ALL,
    {
      params: {
        path: { ontology_id: ontologyId, ontology_version_id: to.id },
        query: { moves: movesOf(takers) },
      },
    },
    { staleTime: 0, placeholderData: (before) => before },
  );
  return (
    <Decide
      title={`Use version ${to.version} in all ${count(projects)} projects`}
      of="these projects"
      {...{ to, move, error, takers, setTakers, onClose }}
      onGo={async (answer) => onStart(await moveAllTo(ontologyId, to, answer))}
    />
  );
}

function Decide({
  title,
  of,
  to,
  move,
  error,
  takers,
  setTakers,
  onGo,
  onClose,
}: {
  title: string;
  /** Whose labels they are, in words. */
  of: string;
  to: Version;
  move: Schemas["SchemaMove"] | undefined;
  error: unknown;
  takers: Takers;
  setTakers: (takers: Takers) => void;
  onGo: (answer: Answer) => Promise<void>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const isLost = (c: Schemas["MoveChange"]) => c.breaking && c.label_count > 0;
  // Those with labels to decide about come first, so that none is among the "more changes".
  const changes = move?.changes.toSorted((a, b) => Number(isLost(b)) - Number(isLost(a))) ?? [];
  const shown = Math.max(SHOWN, changes.filter(isLost).length);
  const go = async () => {
    setBusy(true);
    try {
      await onGo({ confirm: !!move?.misfits, moves: movesOf(takers) });
      onClose();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={title}
      onSubmit={() => move && void go()}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            type="submit"
            variant={move?.misfits ? "danger" : "primary"}
            disabled={!move}
            loading={busy}
          >
            {move?.misfits ? "Use it anyway" : `Use version ${to.version}`}
          </Button>
        </>
      }
    >
      {error ? (
        <LoadError error={error} />
      ) : !move ? (
        <Waiting>
          <div className="space-y-3">
            <Skeleton className="w-3/4" />
            <Skeleton className="w-1/2" />
          </div>
        </Waiting>
      ) : (
        <div className="space-y-4 text-body">
          {changes.length === 0 ? (
            <p>Both versions ask people for the same things.</p>
          ) : (
            <ul className="space-y-1.5">
              {changes.slice(0, shown).map((c) => (
                <li key={`${c.path} ${c.message}`} className="flex gap-2.5">
                  {isLost(c) && (takers[c.path] ?? LEAVE) === LEAVE ? (
                    <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden />
                  ) : (
                    <span className="w-4 shrink-0 text-center text-ink-4">–</span>
                  )}
                  <div className="min-w-0 flex-1">
                    <p>
                      {c.message}
                      {isLost(c) && (
                        <span className="num text-ink-3">
                          {" · "}
                          {!c.exact && "up to "}
                          {plural(c.label_count, "label")}
                        </span>
                      )}
                    </p>
                    {isLost(c) && c.takers.length > 0 && (
                      <Select
                        size="sm"
                        aria-label={`What becomes of its labels: ${c.message}`}
                        className="mt-2 mb-3 w-full max-w-72"
                        value={takers[c.path] ?? LEAVE}
                        onChange={(id) => setTakers({ ...takers, [c.path]: id })}
                        options={[
                          { value: LEAVE, label: "Leave its labels as they are" },
                          ...c.takers.map((t) => ({
                            value: t.id,
                            label: `Give its labels to “${t.name}”`,
                          })),
                        ]}
                      />
                    )}
                  </div>
                </li>
              ))}
              {changes.length > shown && (
                <li className="pl-6.5 text-ink-3">{count(changes.length - shown)} more changes</li>
              )}
            </ul>
          )}
          <p className="text-ink-2">
            {move.misfits
              ? `${plural(move.misfits, "label")} of ${of} ${move.misfits === 1 ? "does" : "do"} not fit version ${to.version}. ${move.misfits === 1 ? "It stays as it is" : "They stay as they are"} until somebody opens the task and corrects ${move.misfits === 1 ? "it" : "them"}.`
              : `All labels of ${of} fit. Finished work stays finished.`}
          </p>
        </div>
      )}
    </Dialog>
  );
}
