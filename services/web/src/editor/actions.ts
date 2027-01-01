/** What somebody can do with the task that is open, given by the page that opened it. */
import { createContext, use } from "react";
import type { Permission, Schemas } from "@/api/client";
import type { Stage } from "./types";

export interface EditorActions {
  permissions: Permission[];
  /** Nothing where there is no place to go back to. */
  leave: (() => void) | null;
  submit: () => Promise<void>;
  sendBack: (comment: string, assignmentIds?: string[]) => Promise<void>;
  skip: (reason: string) => Promise<void>;
  claim: (stage: Stage) => Promise<void>;
  takeBack: () => Promise<void>;
  /** What the person finished before this one, while they do one task after the other. */
  before?: { exists: boolean; open: () => Promise<void> };
  /** From something finished back to the task that was open, or the next one. */
  goOn?: () => void;
  /** Loads the task again, for example after a reviewer chose other labels to start from. */
  reload: () => void;
  /** Set where somebody tries a label schema: how the parts are arranged then. */
  trial?: "stacked" | "beside";
  /** Set where the lanes of recordings go into a label schema that somebody is writing. */
  onLanes?: (lanes: Schemas["Lane"][]) => void;
}
export const EditorActionsProvider = createContext<EditorActions | null>(null);

export function useEditorActions(): EditorActions {
  const actions = use(EditorActionsProvider);
  if (!actions) throw new Error("useEditorActions works only inside an editor");
  return actions;
}
