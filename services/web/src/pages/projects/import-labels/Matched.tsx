/** Some items of the project with the labels of the file on them, so that a wrong match is seen. */
import { api, type Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { useProject } from "@/shell/project";
import { ItemName, Skeleton, Swatch } from "@/ui";
import { Preview } from "../../datasets/preview/Preview";
import { summarize } from "../tasks/words";

type Example = Schemas["ImportExample"];

const usePictures = () => ["image", "video"].includes(useProject().modality);

export function Matched({ examples }: { examples: Example[] }) {
  const isPicture = usePictures();
  return (
    <section>
      <h3 className="mb-2 font-[600] text-body">On your data</h3>
      <ul className={cn("grid gap-x-3 gap-y-4", isPicture && "grid-cols-2")}>
        {examples.slice(0, 4).map((e) => (
          <OneItem key={e.task_id} example={e} />
        ))}
      </ul>
    </section>
  );
}

function OneItem({ example }: { example: Example }) {
  const { label_schema: schema, modality } = useProject();
  const isPicture = usePictures();
  const shape = isPicture ? "aspect-4/3" : "h-64";
  const { data } = api.useQuery("get", "/tasks/{task_id}", {
    params: { path: { task_id: example.task_id } },
  });
  const { marks, answers } = summarize(example.labels, schema);
  // Pages, point clouds and measurements open in the editor only. What was found says enough here.
  const isShown = !["document", "pointcloud", "series"].includes(modality);
  return (
    <li className="min-w-0">
      {!isShown ? (
        <ItemName name={data?.item.key ?? "…"} className="font-[560] text-body" />
      ) : data ? (
        <div className={cn("relative overflow-auto rounded-md border bg-stage", shape)}>
          <Preview small item={data.item} drawn={{ labels: example.labels, schema }} />
        </div>
      ) : (
        <Skeleton className={cn("w-full rounded-md", shape)} />
      )}
      <p className="mt-2 flex flex-wrap gap-x-3 gap-y-0.5 text-ink-2 text-small">
        {marks.map((m) => (
          <span key={m.id} className="num flex items-center gap-1.5">
            <Swatch color={m.color ?? "var(--ink-4)"} />
            {m.name} {m.count}
          </span>
        ))}
        {answers.map((x) => (
          <span key={x.id}>{x.text}</span>
        ))}
      </p>
    </li>
  );
}
