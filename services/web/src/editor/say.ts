import type { ReactNode } from "react";
import { toast } from "@/ui";
import type { EditorSession } from "./session";

/**
 * Says something about the labels on the screen. It goes as soon as somebody changes any of them or
 * leaves the task, so it is always true, and its Undo takes back this and nothing else.
 */
export function say(
  session: EditorSession,
  text: ReactNode,
  { undo = false, tone }: { undo?: boolean; tone?: "bad" } = {},
): void {
  const dismiss = toast(
    text,
    undo ? { label: "Undo", run: () => session.undo() } : undefined,
    tone,
  );
  const gone = () => {
    dismiss();
    stop();
    session.onClose.delete(gone);
  };
  const stop = session.store.subscribe((now, before) => {
    if (now.labels !== before.labels && !session.goingOn) gone();
  });
  session.onClose.add(gone);
}
