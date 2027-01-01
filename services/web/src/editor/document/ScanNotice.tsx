/** Says that a page is only a picture, and has a model find its words. */
import { ScanText } from "lucide-react";
import { useState } from "react";
import { useStore } from "zustand";
import { Button, toast, toastError } from "@/ui";
import { useEditor } from "../context";
import { findWords, useWordFinder } from "./readPage";
import type { Viewer } from "./viewer";

export function ScanNotice({ viewer }: { viewer: Viewer }) {
  const page = useStore(viewer.store, (s) => s.page);
  useStore(viewer.store, (s) => s.drawn); // the words of a page come a moment after it
  const taskId = useEditor((s) => s.workspace.task.id);
  const readOnly = useEditor((s) => s.readOnly);
  const canFind = useWordFinder();
  const [busy, setBusy] = useState<number | null>(null);
  const [empty, setEmpty] = useState<ReadonlySet<number>>(new Set());
  const isScan = viewer.words?.length === 0 && !viewer.pages.broken.has(page);
  if (readOnly || !canFind || !isScan || empty.has(page)) return null;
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
  return (
    <div className="-translate-x-1/2 absolute top-3 left-1/2 z-10 flex max-w-[94%] items-center gap-3 rounded-md bg-raised py-1.5 pr-1.5 pl-3.5 text-small shadow-pop">
      <span className="whitespace-nowrap text-ink-2">This page is a scan</span>
      <Button
        size="sm"
        icon={ScanText}
        loading={busy === page}
        onClick={() => void find()}
        className="pointer-coarse:h-11"
      >
        Find its words
      </Button>
    </div>
  );
}
