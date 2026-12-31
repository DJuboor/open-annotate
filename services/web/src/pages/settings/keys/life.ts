/** What kind of API key it is, and how long it still works. */
import type { Schemas } from "@/api/client";
import { date, plural } from "@/lib/format";

type Key = Pick<Schemas["ApiKeyOut"], "expires_at">;

/** Whether it acts as a person. Any other key has a role, and an account, of its own. */
export const isPersonal = (key: Pick<Schemas["ApiKeyOut"], "acts_as">): boolean =>
  !key.acts_as.email.endsWith("@service.invalid");

const DAY = 86_400_000;
const SOON = 14; // days

const daysLeft = (key: Key) =>
  key.expires_at ? (new Date(key.expires_at).getTime() - Date.now()) / DAY : Infinity;

export const isOver = (key: Key): boolean => daysLeft(key) <= 0;
export const isEnding = (key: Key): boolean => !isOver(key) && daysLeft(key) < SOON;

/** "Never expires", "Expires in 9 days", "Expired Mar 4" */
export function endOf(key: Key): string {
  if (!key.expires_at) return "Never expires";
  if (isOver(key)) return `Expired ${date(key.expires_at)}`;
  const days = Math.floor(daysLeft(key));
  if (!isEnding(key)) return `Expires ${date(key.expires_at)}`;
  return days ? `Expires in ${plural(days, "day")}` : "Expires within a day";
}
