/** Addresses that open a task to work on it at once. EditorPage reads them. */
import type { Stage } from "./types";

export const inGroup = (group?: string | null) => (group ? `&group=${group}` : "");

/**
 * Takes a task and opens it, for people who may work on it. When it is one of a group that needs
 * somebody to decide, the next one of the group comes after it.
 */
export const workAt = (taskId: string, stage: Stage, group?: string | null): string =>
  `/tasks/${taskId}?take=${stage}${inGroup(group)}`;

/** Opens a finished task to change it. */
export const changeAt = (taskId: string): string => `/tasks/${taskId}?take=again`;
