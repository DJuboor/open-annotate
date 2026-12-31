/**
 * The types of openapi-fetch turn tuples such as [x, y] into plain arrays while they look for
 * read-only and write-only fields. This API has no such fields, so here they leave types alone.
 * tsconfig.json puts this file in the place of openapi-typescript-helpers.
 */
export * from "../../node_modules/openapi-typescript-helpers/dist/index.d.mts";
export type Readable<T> = T;
export type Writable<T> = T;
