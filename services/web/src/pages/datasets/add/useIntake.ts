import { useState } from "react";
import { useNavigate } from "react-router";
import { carry } from "@/pages/projects/import/carry";
import { useCan, useOrg } from "@/shell/me";
import type { FoundFile } from "@/ui";
import { messageOf } from "@/ui";
import { opened } from "./archives";
import { intake, type Tables } from "./intake";
import { areExported, labelsAmong } from "./labels";
import { areAnswered } from "./tables";

/**
 * Takes files that belong to no dataset yet. `onDataset` gets the one that was made from them, and
 * `onTables` tables or an archive, which NewFromTable makes one from. Pictures with their labels, and
 * what other tools export, go to `onLabeled` before anything is made. Without it, the labels are
 * left out. `isForProject` says that files with a table of answers go there too: in a dataset, the
 * answers become tags.
 */
export function useIntake(
  onDataset: (datasetId: string) => void,
  onTables: (tables: Tables) => void,
  onLabeled?: (files: FoundFile[], labels: FoundFile[]) => void,
  isForProject = false,
) {
  const org = useOrg();
  const [isTaking, setTaking] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  /** With `isPlain`, somebody wants the files as data, whatever labels they have. */
  const take = async (dropped: FoundFile[], isPlain = false) => {
    setTaking(true);
    setProblem(null);
    try {
      const files = await opened(dropped);
      const labels = await labelsAmong(files);
      const areLabeled = async () =>
        labels.length > 0 ||
        (await areExported(files)) ||
        (isForProject && (await areAnswered(files)));
      if (onLabeled && !isPlain && (await areLabeled())) return onLabeled(files, labels);
      const others = new Set(labels);
      const found = await intake(
        org.id,
        files.filter((f) => !others.has(f)),
        labels,
      );
      if ("tables" in found) onTables(found.tables);
      else onDataset(found.datasetId);
    } catch (error) {
      setProblem(messageOf(error));
    } finally {
      setTaking(false);
    }
  };
  return { take, isTaking, problem };
}

/** Opens the page that makes a project from pictures and their labels, for those who may do that. */
export function useMoveIn(): ((files: FoundFile[]) => void) | undefined {
  const go = useNavigate();
  const can = [useCan("project.create"), useCan("data.write"), useCan("ontology.write")];
  if (!can.every(Boolean)) return undefined;
  return (files) => {
    carry(files);
    go("/projects/import?from=folder");
  };
}

/** Takes files on a page that is about something else, and goes on with a new project for them. */
export function useBeginning() {
  const go = useNavigate();
  return useIntake(
    (id) => go(`/projects/new?dataset=${id}`),
    (tables) => go("/projects/new", { state: { tables } }),
    useMoveIn(),
    true,
  );
}
