/** The way on for an archive that has labels, which a dataset cannot hold. */
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { type FoundFile, TextButton } from "@/ui";
import { usageOf } from "../changes";
import { type Dataset, mainKind } from "../words";
import { arrive } from "./intake";
import { areExported } from "./labels";
import { useMoveIn } from "./useIntake";

export function LabelsToo({ dataset, file }: { dataset: Dataset; file: FoundFile }) {
  const go = useNavigate();
  const moveIn = useMoveIn();
  const { data: projects } = useQuery({
    queryKey: ["labels-too", dataset.id, file.path, file.file.size],
    queryFn: async () =>
      (await areExported([file])) ? (await usageOf(dataset.id, { filter: {} })).projects : null,
  });
  if (!projects) return null;
  const modality = mainKind(dataset) ?? "image";
  const add = (projectId: string) => {
    // The project takes the new items first, and then the labels of this file.
    arrive({ datasetId: dataset.id, kinds: {}, modality, looks: [], left: [], labels: [file] });
    go(`/projects/${projectId}?add=${dataset.id}`);
  };
  return (
    <p className="mt-3 text-pretty text-body">
      The file has labels too.{" "}
      {projects.length
        ? projects.slice(0, 3).map((p) => (
            <TextButton key={p.id} onClick={() => add(p.id)} className="mr-3">
              Bring them into {p.name}
            </TextButton>
          ))
        : moveIn && (
            <TextButton onClick={() => moveIn([file])}>
              Make a project with these files and their labels
            </TextButton>
          )}
    </p>
  );
}
