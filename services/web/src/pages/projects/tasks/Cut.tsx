/** Cutting very large pictures into pieces, so that several people can share them. */
import { useState } from "react";
import { api, type Schemas } from "@/api/client";
import { count, plural } from "@/lib/format";
import { useProject } from "@/shell/project";
import { Button, Dialog, Field, messageOf, Segmented, Skeleton } from "@/ui";
import { type TasksChosen, useTaskCounts } from "./data";

type Size = Schemas["CutInto"];
type Side = NonNullable<Schemas["Cut"]["side"]>;

/** How many pieces pictures make, and which of them are so large that people should share them. */
export const useCutChoices = (projectId: string, chosen: TasksChosen, enabled = true) =>
  api.useQuery(
    "post",
    "/projects/{project_id}/pieces/count",
    { params: { path: { project_id: projectId } }, body: chosen },
    { enabled },
  );

/** 12 pieces of 2,000 × 2,000 pixels */
const inWords = ({ side, pieces, width, height }: Size): string =>
  `${plural(pieces, "piece")} of ${
    width && height ? `${count(width)} × ${count(height)}` : `about ${count(side)} × ${count(side)}`
  } pixels`;

/** What came of it, once the job has ended. */
export function cutInWords(result: Schemas["JobOut"]["result"]): string {
  const { pieces = 0, left = [] } = (result ?? {}) as { pieces?: number; left?: string[] };
  const done = pieces ? [`Cut into ${plural(pieces, "piece")}`] : [];
  const more = left.length > 1 ? [`${count(left.length - 1)} more stayed whole`] : [];
  return [...done, ...left.slice(0, 1), ...more].join(". ") || "Nothing was left to cut";
}

export function Cut({
  chosen,
  onJob,
  onClose,
}: {
  chosen: TasksChosen;
  onJob: (job: Schemas["JobOut"]) => void;
  onClose: () => void;
}) {
  const project = useProject();
  const { data, error } = useCutChoices(project.id, chosen);
  const done = useTaskCounts(project.id, chosen).data?.done ?? 0;
  const [picked, setPicked] = useState<Side | null>(null);
  const possible = data?.sizes.filter((s) => s.pieces > 0) ?? [];
  const size =
    possible.find((s) => s.side === (picked ?? 2048)) ?? (picked ? undefined : possible[0]);
  const each = project.workflow.labels_per_item ?? 1;
  const pictures = Math.max(0, ...possible.map((s) => s.pictures));
  const cut = api.useMutation("post", "/projects/{project_id}/pieces", { onSuccess: onJob });
  const problem = error ?? cut.error;
  const start = () =>
    size &&
    cut.mutate({
      params: { path: { project_id: project.id } },
      body: { ...chosen, side: size.side as Side },
    });
  return (
    <Dialog
      open
      onOpenChange={(on) => !on && onClose()}
      title={
        pictures > 1
          ? `Cut ${plural(pictures, "picture")} into pieces`
          : "Cut the picture into pieces"
      }
      description="Each piece becomes a picture with a task of its own, so several people can share the work."
      onSubmit={start}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={!size} loading={cut.isPending}>
            {size ? `Cut into ${plural(size.pieces, "piece")}` : "Cut into pieces"}
          </Button>
        </>
      }
    >
      {data ? (
        <Field label="Size of a piece, in pixels">
          <Segmented
            aria-label="Size of a piece, in pixels"
            className="w-full"
            value={String(size?.side ?? picked ?? "")}
            onChange={(side) => setPicked(Number(side) as Side)}
            options={data.sizes.map(({ side }) => ({ value: String(side), label: count(side) }))}
          />
        </Field>
      ) : (
        !error && <Skeleton className="h-16 w-full" />
      )}
      {data && (
        <p className="num mt-3 text-body" role="status">
          {size
            ? `${inWords(size)}${size.pictures < pictures ? `, from ${count(size.pictures)} of ${count(pictures)}` : ""}`
            : possible.length
              ? "The picture is not larger than one piece of this size"
              : "The picture is not larger than one piece"}
        </p>
      )}
      <p className="mt-3 text-pretty text-ink-3 text-small">
        Labels go along, cut at the edges.{" "}
        {pictures > 1 ? "The whole pictures leave" : "The whole picture leaves"} this project, with
        what people wrote about {pictures > 1 ? "them, and stay in their" : "it, and stays in its"}{" "}
        dataset.
      </p>
      {each > 1 && (
        <p className="mt-3 text-pretty text-small text-warn">
          {count(each)} people label every item of this project, so also every piece. For one person
          a piece, set People per item to 1 in the settings first.
        </p>
      )}
      {done > 0 && (
        <p className="mt-3 text-pretty text-small text-warn">
          Pieces of a finished picture are finished too. If there is more to label, open it again
          first.
        </p>
      )}
      {problem && (
        <p className="mt-3 text-bad text-small" role="alert">
          {messageOf(problem)}
        </p>
      )}
    </Dialog>
  );
}
