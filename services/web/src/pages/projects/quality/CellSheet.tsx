/** The tasks in which people said one thing and a model another. */
import { api, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { titlesOf } from "@/lib/labels";
import { useProject } from "@/shell/project";
import { LoadError, Sheet } from "@/ui";
import { Said } from "./Mixed";
import { NOTHING, type Use } from "./mixups";
import { IN_SHEET, PictureLink, PictureSkeletons } from "./shared";

const MOST = 30;

export function CellSheet({
  origin,
  iou,
  confidence,
  uses,
}: {
  origin: string;
  iou: number;
  confidence: number;
  uses: Use[];
}) {
  const project = useProject();
  const { one, closePanel } = useAddress();
  const [question = "", truth = "", said = ""] = one("cell")?.split("|") ?? [];
  const isOpen = !!truth && !!said;
  const { data, error, refetch } = api.useQuery(
    "get",
    "/projects/{project_id}/evaluation/tasks",
    {
      params: {
        path: { project_id: project.id },
        query: {
          origin,
          iou,
          min_confidence: confidence,
          truth,
          said,
          question_id: question || undefined,
        },
      },
    },
    { enabled: isOpen },
  );
  const find = (id: string) => uses.find((u) => (u.question_id ?? "") === question && u.id === id);
  const name = (id: string) => (id === NOTHING ? null : (find(id)?.name ?? "something else"));
  const isRight = truth === said;
  const title = isRight
    ? `${name(truth)}, and the model agrees`
    : `${name(truth) ?? "Nothing"}, the model says ${name(said) ?? "nothing"}`;
  return (
    <Sheet
      open={isOpen}
      onOpenChange={(open) => !open && closePanel({ cell: null })}
      title={title}
      className="w-[min(38rem,100vw)]"
    >
      <p className="mb-5 text-pretty text-body text-ink-2">
        {question && <>{titlesOf(project.label_schema).get(question)} </>}
        People say <Said name={name(truth)} color={find(truth)?.color} />, the model{" "}
        <Said name={name(said)} color={find(said)?.color} />. Each task opens with both.
      </p>
      {error && <LoadError error={error} retry={refetch} />}
      {data?.length === 0 && <p className="text-body">This does not happen at this confidence.</p>}
      <ul className={IN_SHEET}>
        {!data && !error && <PictureSkeletons />}
        {data?.map(({ task, count: n }) => (
          <PictureLink
            key={task.id}
            task={task}
            to={modelLink(task, origin, confidence)}
            aside={n > 1 && `${n} times`}
          />
        ))}
      </ul>
      {data?.length === MOST && (
        <p className="mt-4 text-caption text-ink-3">The {MOST} tasks where it happens most.</p>
      )}
    </Sheet>
  );
}

/** The editor with the final labels, and what a model suggested on top, if it was sure enough. */
export const modelLink = (
  task: Pick<Schemas["TaskRow"], "id">,
  origin: string,
  sure: number,
): string =>
  `/tasks/${task.id}?compare=${encodeURIComponent(origin)}${sure > 0 ? `&sure=${sure}` : ""}`;
