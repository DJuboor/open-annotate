/**
 * Names in texts as boxes, so that they are counted and compared like things in pictures: as wide as
 * the words, and in a row for each text of a chat.
 */
import type { Schemas } from "@/api/client";
import type { Box, Rules } from "./score";

/** A name has to be exactly right to stay as it is, and two of one class never share a word. */
export const FOR_NAMES: Rules = { close: 1, same: 0 };

const rows: (string | null)[] = [];

export function boxOf({ start, end, target = null }: Schemas["Span"]): Box {
  if (!rows.includes(target)) rows.push(target);
  return [start, rows.indexOf(target), end - start, 1];
}

/** Which of the texts of an item a box is about. */
export const targetOf = (box: Box): string | null => rows[box[1]] ?? null;
