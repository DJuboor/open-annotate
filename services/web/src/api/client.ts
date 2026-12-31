/**
 * The API, typed from its OpenAPI document (`just api-types`).
 *
 *   const { data } = api.useQuery("get", "/projects/{project_id}", { params: { path: { project_id } } });
 *   const save = api.useMutation("patch", "/projects/{project_id}", { onError: toastError });
 *
 * Every failure is an ApiError with a message for people and a code for programs.
 */
import { type Query, QueryClient } from "@tanstack/react-query";
import createFetchClient, { type Middleware } from "openapi-fetch";
import createQueryClient from "openapi-react-query";
import type { components, paths } from "./schema";

const PREFIX = `${window.location.origin}/api/v1`;

/** The paths of the API without their common prefix. */
export type Paths = {
  [P in keyof paths as P extends `/api/v1${infer Rest}` ? Rest : never]: paths[P];
};
export type Schemas = components["schemas"];
export type Permission = Schemas["P"];

export class ApiError extends Error {
  constructor(
    readonly status: number,
    /** Stable, such as "version_conflict"; "offline" when the server cannot be reached. */
    readonly code: string,
    message: string,
    /** Which fields of a request were wrong. */
    readonly fields: Schemas["FieldError"][] = [],
  ) {
    super(message);
    this.name = "ApiError";
  }

  /** What is wrong with one field of the request, to show next to it. */
  field(path: string): string | undefined {
    return this.fields.find((f) => f.path === path)?.message;
  }
}

export async function errorFrom(response: Response): Promise<ApiError> {
  const body = await response.json().catch(() => null);
  if (body?.code) return new ApiError(response.status, body.code, body.message, body.fields);
  const message =
    response.status >= 502 && response.status <= 504
      ? "The server is not answering right now"
      : `The server answered with an error (${response.status})`;
  return new ApiError(response.status, "error", message);
}

export const offline = (): ApiError =>
  new ApiError(0, "offline", "The server cannot be reached. Check your connection");

/** Whether the server could not be reached, so that asking for the same again later may help. */
export const isAway = (error: unknown): boolean =>
  error instanceof ApiError && [0, 429, 502, 503, 504].includes(error.status);

// The session has ended, or the organization asks for more since a moment ago.
const MAY_NOT_STAY = ["not_signed_in", "two_step_required", "sso_required"];

const failLoudly: Middleware = {
  async onResponse({ response, schemaPath }) {
    if (response.ok) return;
    const error = await errorFrom(response);
    // The page about that comes with /me.
    if (MAY_NOT_STAY.includes(error.code) && schemaPath !== "/me") void refresh("/me");
    throw error;
  },
  onError({ error }) {
    if (
      error instanceof ApiError ||
      (error instanceof DOMException && error.name === "AbortError")
    ) {
      return error;
    }
    return offline();
  },
};

/** For calls outside of React: `const { data } = await http.GET("/me")`. */
export const http = createFetchClient<Paths>({
  baseUrl: PREFIX,
  credentials: "same-origin",
  fetch: (request) => globalThis.fetch(request),
});
http.use(failLoudly);

/** For components: api.useQuery, api.useMutation, api.useInfiniteQuery, api.queryOptions. */
export const api = createQueryClient(http);

export const queries = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 5_000,
      retry: (failures, error) =>
        failures < 2 && error instanceof ApiError && (error.status === 0 || error.status >= 500),
    },
    mutations: { retry: false },
  },
});

/** Marks everything read from these paths as out of date, for example after a change. */
export async function refresh(...parts: (keyof Paths)[]): Promise<void> {
  const isMeant = ({ queryKey }: Query) => parts.some((p) => queryKey[1] === p);
  // A first answer that is on its way may be from before the change, but the library takes it for
  // a new one. So these are asked for once more when they are there.
  const early = queries
    .getQueryCache()
    .findAll({ predicate: isMeant, fetchStatus: "fetching" })
    .filter(({ state }) => state.data === undefined);
  const again = early.map(async ({ queryKey }) => {
    await queries.refetchQueries({ queryKey, exact: true });
    await queries.invalidateQueries({ queryKey, exact: true });
  });
  await Promise.all([queries.invalidateQueries({ predicate: isMeant }), ...again]);
}
