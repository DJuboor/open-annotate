/** The colors of the map, from the tokens of the theme. */
import { cssColor } from "@/lib/theme";

export interface Colors {
  dark: boolean;
  /** The ground without points, with few and with many, and its outlines. */
  map: string;
  low: string;
  high: string;
  line: string;
  /** Points without a color of their own. */
  point: string;
  need: string;
  accent: string;
  ink: string;
  /** Of cards. */
  sheet: string;
}

/** Reads the colors of the current theme. */
export function readColors(): Colors {
  return {
    dark: document.documentElement.dataset.theme === "dark",
    map: cssColor("map"),
    low: cssColor("map-low"),
    high: cssColor("map-high"),
    line: cssColor("map-line"),
    point: cssColor("map-point"),
    need: cssColor("need"),
    accent: cssColor("accent"),
    ink: cssColor("ink"),
    sheet: cssColor("raised"),
  };
}

/** Colors for points may be tokens of the theme, such as "var(--need)". */
export function resolveColors(host: HTMLElement, colors: readonly string[]): string[] {
  const style = getComputedStyle(host);
  return colors.map((color) => {
    const token = /^var\((--[\w-]+)\)$/.exec(color)?.[1];
    return token ? style.getPropertyValue(token).trim() : color;
  });
}

/** Any CSS colors as bytes of red, green, blue and alpha. */
export function toBytes(colors: readonly string[]): Uint8Array<ArrayBuffer> {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(colors.length, 1);
  canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  colors.forEach((color, i) => {
    ctx.fillStyle = color;
    ctx.fillRect(i, 0, 1, 1);
  });
  return new Uint8Array(ctx.getImageData(0, 0, canvas.width, 1).data);
}
