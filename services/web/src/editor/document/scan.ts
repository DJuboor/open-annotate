/** Pages that are only pictures: a model finds their words. */
import { useState } from "react";
import { toast, toastError } from "@/ui";
import { useEditor } from "../context";
import { findWords, useWordFinder } from "./readPage";
import { useStateOf } from "./state";
import type { Viewer } from "./viewer";

/** Finds the words of the open page. Null where it has some, or nothing can find them. */
export function useScan(viewer: Viewer | null): { isBusy: boolean; find: () => void } | null {
  const page = useStateOf(viewer, (s) => s.page, 0);
  useStateOf(viewer, (s) => s.drawn, 0); // the words of a page come a moment after it
  const taskId = useEditor((s) => s.workspace.task.id);
  const readOnly = useEditor((s) => s.readOnly);
  const canFind = useWordFinder();
  const [busy, setBusy] = useState<number | null>(null);
  const [empty, setEmpty] = useState<ReadonlySet<number>>(new Set());
  const isScan = viewer?.words?.length === 0 && !viewer.pages.broken.has(page);
  if (!viewer || readOnly || !canFind || !isScan || empty.has(page)) return null;
  const find = async () => {
    setBusy(page);
    try {
      if (!(await findWords(viewer, taskId))) {
        setEmpty(new Set([...empty, page]));
        toast("There are no words on this page");
      }
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(null);
    }
  };
  return { isBusy: busy === page, find: () => void find() };
}
