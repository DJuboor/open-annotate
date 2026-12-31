type Gpu = { requestAdapter(): Promise<{ features: Set<string> } | null> };

/** Whether this browser can run models on the graphics card. */
export async function hasGpu(): Promise<boolean> {
  const { gpu } = navigator as unknown as { gpu?: Gpu };
  const adapter = await gpu?.requestAdapter().catch(() => null);
  return !!adapter?.features.has("shader-f16");
}
