/** What a picture looks like from far away: whether it is a photo, or drawn in a few colors. */

const SIDE = 256;

/** Red, green, blue and alpha of some of its pixels, or null where the browser cannot open it. */
export async function pixelsOf(file: Blob): Promise<Uint8ClampedArray | null> {
  try {
    const picture = await createImageBitmap(file);
    const [width, height] = [Math.min(picture.width, SIDE), Math.min(picture.height, SIDE)];
    const ctx = new OffscreenCanvas(width, height).getContext("2d")!;
    ctx.imageSmoothingEnabled = false; // which would make new colors
    ctx.drawImage(picture, 0, 0, width, height);
    picture.close();
    return ctx.getImageData(0, 0, width, height).data;
  } catch {
    return null;
  }
}

/** Whether these are the few colors of a mask, or black and white with soft edges. */
export function areFew(pixels: Uint8ClampedArray): boolean {
  const colors = new Set<number>();
  let ends = 0;
  for (let at = 0; at < pixels.length; at += 4) {
    const [r, g, b] = [pixels[at]!, pixels[at + 1]!, pixels[at + 2]!];
    colors.add((r << 16) | (g << 8) | b);
    const [low, high] = [Math.min(r, g, b), Math.max(r, g, b)];
    if (high <= 16 || low >= 239) ends++;
  }
  return colors.size <= 64 || ends >= pixels.length * 0.2; // 8 of 10 pixels
}
