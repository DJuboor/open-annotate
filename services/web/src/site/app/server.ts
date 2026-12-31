/**
 * Answers the app in place of a server, so that people can try all of it on the public site. What
 * was asked while it was recorded is answered from there. Lists, maps and the work on tasks answer
 * themselves, in the files next to this one, and remember what somebody does until they leave.
 * The rest needs an installation, and says so.
 */
import type { Paths } from "@/api/client";
import { answerTo } from "./recording";

type Way = "get" | "post" | "put" | "patch" | "delete";
type Json<T> = T extends { content: { "application/json": infer Body } } ? Body : undefined;
type Sent<Route> = Route extends { requestBody?: infer Body } ? Json<NonNullable<Body>> : undefined;
type Told<Route> = Route extends { responses: infer All }
  ? {
      [Status in keyof All]: Status extends 200 | 201 | 202
        ? Json<All[Status]>
        : Status extends 204
          ? undefined
          : never;
    }[keyof All]
  : never;

export interface Asked<Body = unknown> {
  /** What stands in the address in place of the names in braces. */
  ids: string[];
  query: URLSearchParams;
  body: Body;
  /** The same again, for those that answer whole requests. */
  request: Request;
}
type Act = (asked: Asked<never>) => unknown;

const acts: { way: string; path: RegExp; act: Act }[] = [];

/** Says how a route is answered. undefined is an answer without anything in it. */
export function on<P extends keyof Paths, W extends Way & keyof Paths[P]>(
  way: W,
  path: P,
  act: (
    asked: Asked<Sent<Paths[P][W]>>,
  ) => Promise<Told<Paths[P][W]> | Response> | Told<Paths[P][W]> | Response,
): void {
  const pattern = path.replace(/{\w+}/g, "([^/]+)");
  acts.push({ way, path: new RegExp(`^${pattern}$`), act });
}

/** An answer that something is not possible, as the server gives it. */
export class Refused extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** What people read when they try what the demo cannot do. */
export const NEEDS_SERVER =
  "No server is behind this demo, so this works only in an installation of your own";

export async function answer(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^.*\/api\/v1/, "");
  const way = request.method.toLowerCase();
  try {
    for (const { way: its, path: pattern, act } of acts) {
      const found = way === its && pattern.exec(path);
      if (!found) continue;
      const again = request.clone();
      const body = way === "get" ? undefined : await request.json().catch(() => undefined);
      const ids = found.slice(1).map(decodeURIComponent);
      const asked = { ids, query: url.searchParams, body: body as never, request: again };
      const told = await act(asked);
      if (told instanceof Response) return told;
      return told === undefined ? new Response(null, { status: 204 }) : Response.json(told);
    }
    const known = way === "get" ? await answerTo(path, url.searchParams) : undefined;
    if (typeof known === "string") return new Response(known);
    if (known !== undefined) return Response.json(known);
    if (way === "get") console.warn(`This was not recorded: ${path}${url.search}`);
    throw new Refused(403, "not_in_demo", NEEDS_SERVER);
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    const { status, code, message } = error;
    return Response.json({ code, message, fields: [] }, { status });
  }
}
