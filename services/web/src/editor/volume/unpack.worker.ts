/// <reference lib="webworker" />
import { type Form, unpacked } from "./unpack";

declare const self: DedicatedWorkerGlobalScope;

self.onmessage = async ({
  data: { id, packed, form },
}: MessageEvent<{ id: number; packed: Uint8Array<ArrayBuffer>; form: Form }>) => {
  try {
    const slice = await unpacked(packed, form);
    self.postMessage({ id, slice }, [slice.buffer]);
  } catch {
    self.postMessage({ id });
  }
};
