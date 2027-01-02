/**
 * How to label in this project. The first time, and whenever it changed, people read it before they
 * begin. After that it opens over the work, beside what it is about.
 */
import { X } from "lucide-react";
import { useLayoutEffect } from "react";
import { create } from "zustand";
import { cn } from "@/lib/cn";
import { PHONE, useMedia } from "@/lib/media";
import { useShortcuts } from "@/lib/shortcuts";
import { Button, Dialog, IconButton, Markdown, Sheet } from "@/ui";
import { useEditor } from "../context";

/** Whose instructions are open, and whether they opened by themselves. They stay for the next task. */
const useOpen = create<{ project: string | null; isNew: boolean; isOnDemand: boolean }>()(() => ({
  project: null,
  isNew: false,
  isOnDemand: false,
}));
export const closeInstructions = () => useOpen.setState({ project: null });
/** For the demo, where people look around and do not begin to work. */
export const openInstructionsOnlyOnDemand = () => useOpen.setState({ isOnDemand: true });

export function useInstructions() {
  const id = useEditor((s) => s.workspace.project.id);
  const isOpen = useOpen((s) => s.project === id);
  return {
    isOpen,
    toggle: () => useOpen.setState({ project: isOpen ? null : id, isNew: false }),
  };
}

/** A short fingerprint of a text, to notice that it changed. */
function fingerprint(text: string): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
  return hash.toString(36);
}

/** Remembers which instructions somebody has seen. Returns whether these are new to them. */
export function markRead(project_id: string, instructions: string): boolean {
  const key = `oa-read-${project_id}`;
  const now = fingerprint(instructions);
  const isNew = localStorage.getItem(key) !== now;
  localStorage.setItem(key, now);
  return isNew;
}

/** Examples of right and wrong stand side by side also where there is little room. */
const PAIRS =
  "[&_p:has(>[data-picture]~[data-picture])]:grid-cols-2 [&_p:has(>[data-picture]~[data-picture])]:gap-3";

/** A laptop at 200%, or a phone held sideways: what lies over the work there cannot be read. */
const LOW = "(max-height: 499.98px)";

export function Instructions() {
  const { project, work } = useEditor((s) => s.workspace);
  const { id, instructions } = project;
  const labeling = work !== null;
  const { isOpen } = useInstructions();
  const isNew = useOpen((s) => s.isNew);
  const phone = useMedia(PHONE);
  const sheet = useMedia(LOW) || phone;
  // Before anything is painted, so that the work gets its size once.
  const isOnDemand = useOpen((s) => s.isOnDemand);
  useLayoutEffect(() => {
    if (!isOnDemand && instructions && labeling && markRead(id, instructions))
      useOpen.setState({ project: id, isNew: true });
  }, [id, instructions, labeling, isOnDemand]);
  useShortcuts([{ keys: "escape", run: closeInstructions }], isOpen && !sheet, true);
  const text = (
    <Markdown className={cn("text-body", PAIRS)}>
      {instructions || "This project has no instructions yet."}
    </Markdown>
  );
  const start = isNew && (
    <Button
      variant="primary"
      size={phone ? "lg" : "md"}
      className="max-sm:w-full"
      onClick={closeInstructions}
    >
      {work?.stage === "review"
        ? "Start reviewing"
        : `Start ${project.workflow.talk ? "talking" : "labeling"}`}
    </Button>
  );
  if (sheet) {
    return (
      <Sheet
        open={isOpen}
        onOpenChange={closeInstructions}
        title="Instructions"
        className="max-sm:h-auto max-sm:max-h-[75dvh]!"
        footer={start}
      >
        {text}
      </Sheet>
    );
  }
  if (!isOpen) return null;
  if (isNew)
    return (
      <Dialog open onOpenChange={closeInstructions} title="Instructions" size="md" footer={start}>
        {text}
      </Dialog>
    );
  return (
    <section
      aria-label="Instructions"
      className="absolute top-0 right-0 z-30 flex max-h-full w-88 max-w-full animate-fade flex-col overflow-hidden rounded-md bg-raised shadow-dialog"
    >
      <header className="flex h-12 shrink-0 items-center pr-1.5 pl-4">
        <h2 className="flex-1 font-[620] text-body">Instructions</h2>
        <IconButton icon={X} label="Close" keys="escape" size="sm" onClick={closeInstructions} />
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">{text}</div>
    </section>
  );
}
