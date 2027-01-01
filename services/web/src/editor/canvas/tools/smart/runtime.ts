/// <reference lib="webworker" />
/** What every worker that runs a model needs: its files, and the program that runs them. */
import gpuCode from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url";
import gpuBinary from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url";
import wasmCode from "onnxruntime-web/ort-wasm-simd-threaded.mjs?url";
import wasmBinary from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import { hasGpu } from "@/lib/gpu";

declare const self: DedicatedWorkerGlobalScope;

export type Ort = typeof import("onnxruntime-web");

const CACHE = "oa-models";

/** Downloads files and says how far it is. Those with a checksum in the address are kept. */
export function downloader(tellAll: (share: number, size: number) => void) {
  const parts: { got: number; all: number }[] = [];
  const tell = () => {
    const sum = (key: "got" | "all") => parts.reduce((n, p) => n + p[key], 0);
    const size = sum("all");
    if (parts.every((p) => p.all)) tellAll(Math.min(1, sum("got") / size), size);
  };
  return async (address: string, keep: boolean): Promise<Uint8Array<ArrayBuffer>> => {
    const part = { got: 0, all: 0 };
    parts.push(part);
    // Browsers have no such cache for pages without HTTPS. Then their usual one has to do.
    const cache = keep && "caches" in self ? await caches.open(CACHE).catch(() => null) : null;
    const known = await cache?.match(address);
    const response = known ?? (await fetch(address));
    if (!response.ok) throw new Error(`The server answered with an error (${response.status})`);
    const length = Number(response.headers.get("Content-Length")) || 1;
    // The length of a compressed file says how much is sent. These shrink to about a quarter.
    part.all = response.headers.get("Content-Encoding") === "gzip" ? length * 4 : length;
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    for (let reader = response.body!.getReader(); ; ) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      part.got += value.length;
      tell();
    }
    part.all = part.got;
    const whole = new Uint8Array(await new Blob(chunks).arrayBuffer());
    if (cache && !known) await store(cache, address, whole).catch(() => {});
    return whole;
  };
}

/** Keeps a file, and forgets older versions of it. */
async function store(cache: Cache, address: string, content: Uint8Array<ArrayBuffer>) {
  const path = new URL(address, self.location.href).pathname;
  for (const old of await cache.keys())
    if (new URL(old.url).pathname === path) await cache.delete(old);
  const headers = { "Content-Length": String(content.length) };
  await cache.put(address, new Response(content, { headers }));
}

/** The public site has the larger runtime packed, because its host takes no file over 25 MB. */
async function unpacked(file: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  if (file[0] !== 0x1f) return file; // gzip begins with this, and WASM with a zero
  const stream = new Blob([file]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Gets what runs models, on the graphics card where that is possible. */
export async function openRuntime(
  download: ReturnType<typeof downloader>,
): Promise<{ ort: Ort; gpu: boolean }> {
  const gpu = await hasGpu();
  const absolute = (address: string) => new URL(address, self.location.href).href;
  const [ort, binary] = await Promise.all([
    gpu ? import("onnxruntime-web/webgpu") : import("onnxruntime-web/wasm"),
    download(absolute(gpu ? gpuBinary : wasmBinary), false).then(unpacked),
  ]);
  ort.env.logLevel = "error";
  ort.env.wasm.wasmBinary = binary;
  ort.env.wasm.wasmPaths = { mjs: absolute(gpu ? gpuCode : wasmCode) };
  ort.env.wasm.numThreads =
    !gpu && self.crossOriginIsolated
      ? Math.min(4, Math.ceil(navigator.hardwareConcurrency / 2))
      : 1;
  return { ort, gpu };
}
