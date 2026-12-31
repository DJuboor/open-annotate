import type { ReactNode } from "react";
import { Button } from "@/ui";
import { useEditor } from "./context";
import { useEditorActions } from "./Frame";
import { Preparing } from "./Preparing";

/**
 * Says that a file is not there, readable on top of whatever is shown of it already. While the
 * server still prepares it, it waits for that instead.
 *
 * @param retry How to load it again. Without it the task is opened again, with new links to files.
 */
export function NotLoaded({ children, retry }: { children: ReactNode; retry?: () => void }) {
  const { reload } = useEditorActions();
  const isPrepared = useEditor((s) => s.workspace.item.state !== "processing");
  if (!isPrepared) return <Preparing />;
  return (
    <div
      role="alert"
      className="pointer-events-auto absolute inset-x-4 top-1/3 z-10 mx-auto w-fit max-w-md rounded-md bg-raised p-5 text-center text-ink-2 shadow-pop"
    >
      <p className="mb-3 text-pretty">{children}</p>
      <Button onClick={retry ?? reload}>Try again</Button>
    </div>
  );
}
