/** Files that were dropped on another page, until the page that they belong to has opened. */
import type { FoundFile } from "@/ui";

let carried: FoundFile[] = [];

export const carry = (files: FoundFile[]): void => {
  carried = files;
};
export const isCarrying = (): boolean => carried.length > 0;
/** Hands them over, once. */
export function putDown(): FoundFile[] {
  const files = carried;
  carried = [];
  return files;
}
