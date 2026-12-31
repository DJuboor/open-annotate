import type { Schemas } from "@/api/client";

type Hook = Schemas["WebhookOut"];

/** Whether the last message got a good answer. */
export const arrived = ({ last_status: status }: Pick<Hook, "last_status">): boolean =>
  !!status && status >= 200 && status < 300;

/** "https://example.com/hooks/a" → example.com and /hooks/a */
export function addressOf(url: string): { host: string; path: string } {
  if (!URL.canParse(url)) return { host: url, path: "" };
  const { host, pathname, search } = new URL(url);
  return { host, path: `${pathname}${search}`.replace(/^\/$/, "") };
}
