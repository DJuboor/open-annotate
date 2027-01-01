/** Runs the two parts of the small tracker, on the graphics card or without one. */
import type { InferenceSession, Tensor } from "onnxruntime-web";
import type { openRuntime } from "../../canvas/tools/smart/runtime";
import type { Network } from "./tracker";

export async function networkFrom(
  { ort, gpu }: Awaited<ReturnType<typeof openRuntime>>,
  files: { template: Uint8Array; search: Uint8Array },
): Promise<Network> {
  const open = (file: Uint8Array): Promise<InferenceSession> =>
    ort.InferenceSession.create(file, {
      executionProviders: [gpu ? "webgpu" : "wasm"],
      logSeverityLevel: 3, // it warns about things that are as they should be
    });
  const template = await open(files.template);
  const search = await open(files.search);
  const tensor = (data: Float32Array, ...dims: number[]): Tensor =>
    new ort.Tensor("float32", data, dims);
  return {
    async template(pixels, covered, objects) {
      const said = await template.run({
        pixels: tensor(pixels, objects, 3, 112, 112),
        covered: tensor(covered, objects, 49, 1),
      });
      return said.look_for!.data as Float32Array;
    },
    async search(pixels, lookFor, objects) {
      const said = await search.run({
        pixels: tensor(pixels, objects, 3, 224, 224),
        look_for: tensor(lookFor, objects, 49, 384),
      });
      return { score: said.score!.data as Float32Array, boxes: said.boxes!.data as Float32Array };
    },
  };
}
