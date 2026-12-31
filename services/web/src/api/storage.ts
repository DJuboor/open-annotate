/** Sends files straight to the storage, which often is a bucket on another host. */
import { ApiError, errorFrom, http, offline } from "./client";

export interface Sending {
  signal?: AbortSignal;
  /** Called with the bytes that are sent. */
  onProgress?: (sent: number) => void;
}

/** Where files are that were sent already, for pages that go on with the same file. */
export const sentAs = new WeakMap<Blob, string>();

export function put(
  target: { url: string; headers: Record<string, string> },
  blob: Blob,
  { signal, onProgress }: Sending = {},
): Promise<void> {
  return new Promise((done, fail) => {
    const request = new XMLHttpRequest();
    request.open("PUT", target.url);
    for (const [name, value] of Object.entries(target.headers)) {
      request.setRequestHeader(name, value);
    }
    request.upload.onprogress = (e) => onProgress?.(e.loaded);
    request.onload = () => {
      if (request.status < 300) return done();
      void errorFrom(new Response(request.responseText, { status: request.status })).then(fail);
    };
    request.onerror = async () =>
      fail((await isServerThere()) ? new ApiError(0, ...REFUSED) : offline());
    request.onabort = () => fail(new DOMException("Stopped", "AbortError"));
    signal?.addEventListener("abort", () => request.abort());
    request.send(blob);
  });
}

/**
 * Tells a lost connection from a bucket that refuses this page. Browsers do not say which it was,
 * only that nothing came of the request.
 */
export const isServerThere = (): Promise<boolean> =>
  http.GET("/auth/status").then(
    () => true,
    () => false,
  );

const REFUSED = [
  "storage_refused",
  "This browser cannot send files to the storage. Its bucket needs a CORS rule that allows PUT from this page, and an address that browsers reach. Or whoever runs this server turns on OA_STORAGE_PROXY",
] as const;
