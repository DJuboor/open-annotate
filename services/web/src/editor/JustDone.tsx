/**
 * What somebody just did with the task before this one, with its Undo. It stands in the bar at the
 * top, where nothing is worked on, until something changes in the task that is open now.
 */
import { Check, CloudOff } from "lucide-react";
import { useLocation } from "react-router";
import { create, useStore } from "zustand";
import { pathNow } from "@/lib/address";
import { announce, TextButton } from "@/ui";
import { waiting } from "./later";

interface Done {
  taskId: string;
  /** "Submitted", "Sent back to Omar". */
  text: string;
  undo: () => void;
  /** The path of the page that opened then. Nowhere else is it news. */
  at: string;
}

const useDone = create<{ done: Done | null }>()(() => ({ done: null }));

export function justDid(done: Done): void {
  useDone.setState({ done });
  announce(`${done.text} Undo`);
}

export const forgetDone = (): void => useDone.setState({ done: null });

/** The page that waited for the next task opens it. */
export const carryDone = (at: string): void =>
  useDone.setState(({ done }) => ({ done: done && { ...done, at } }));

/** When a page is left: what was done stays only where it was meant to be seen. */
export function leaveDone(): void {
  if (useDone.getState().done?.at !== pathNow()) forgetDone();
}

export function useDoneHere(): Done | null {
  const { pathname } = useLocation();
  const done = useDone((s) => s.done);
  return done?.at === pathname ? done : null;
}

export function JustDone() {
  const done = useDoneHere();
  const waits = useStore(waiting, (tasks) => !!done && tasks.has(done.taskId));
  if (!done) return null;
  const Icon = waits ? CloudOff : Check;
  return (
    <span className="flex min-w-0 items-center gap-1 whitespace-nowrap text-caption text-ink-3 leading-4">
      <Icon className="size-3.5 shrink-0" aria-hidden />
      <span className="truncate">{waits ? `${done.text}, not sent yet` : done.text}</span>
      <TextButton
        aria-label={`Undo: ${done.text}`}
        className="relative ml-1 shrink-0 font-[600] after:absolute after:-inset-x-2 after:-inset-y-2 pointer-coarse:after:-inset-y-3.5"
        onClick={() => {
          forgetDone();
          done.undo();
        }}
      >
        Undo
      </TextButton>
    </span>
  );
}
