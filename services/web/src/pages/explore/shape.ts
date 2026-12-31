/** How the cards of a wall lie: how many beside each other, and how large each is. */
import type { Modality } from "@/ui";

/** What people do with an item: look at it, listen to it, or read it. */
export type Look = "photo" | "sound" | "text";

export const lookOf = (kind: Modality | undefined): Look =>
  kind === "audio" ? "sound" : kind === "text" || kind === "chat" ? "text" : "photo";

/** How wide a photo is where there are many, how high one is at least, and where words fit below. */
const PHOTO = { first: 148, named: 200, most: 900 };
const SOUND = { least: 340, low: 48, high: 132 };
const TEXT = 300;
/** Up to so many photos keep their own shape, also when they are small. */
const WHOLE = 100;
/** Lines below a photo or the shape of a recording: its name, and what people said about it. */
const LINE = 24;

export interface Shape {
  look: Look;
  columns: number;
  /** Of a card. */
  width: number;
  /** Of a card, or null when it is as high as its words need. */
  height: number | null;
  /** The height of the photo or of the shape of the sound in it. */
  picture: number;
}

export function shapeOf({
  look,
  count,
  width,
  room,
  gap,
  ratio,
  size,
  fewest,
  hasTasks,
}: {
  look: Look;
  /** How many items there are. A few of them become large enough to fill the page. */
  count: number;
  width: number;
  /** How much of the wall is in sight, in pixels. */
  room: number;
  gap: number;
  /** The width of most photos divided by their height. */
  ratio: number;
  /** About how wide a photo is, when somebody has chosen that. */
  size: number | null;
  /** How many photos stand beside each other at least when there are many. */
  fewest: number;
  /** What people said stands on the cards too. */
  hasTasks: boolean;
}): Shape {
  const widthOf = (columns: number) => (width - gap * (columns - 1)) / columns;
  const fitting = (least: number) => Math.max(1, Math.floor((width + gap) / (least + gap)));
  const lines = LINE * (hasTasks ? 2 : 1);

  if (look === "text") {
    const columns = Math.min(fitting(TEXT), Math.max(1, count));
    return { look, columns, width: widthOf(columns), height: null, picture: 0 };
  }
  const cardsOf = (columns: number): Shape => {
    const card = widthOf(columns);
    if (look === "sound") {
      const picture = Math.round(Math.min(Math.max(card / 7, SOUND.low), SOUND.high));
      return { look, columns, width: card, height: picture + lines + 28, picture };
    }
    // Many small photos are square. Of a page or of two clips side by side that would show a part.
    const isLarge = card >= PHOTO.named;
    const isWhole = isLarge || count <= WHOLE || ratio >= 2;
    const picture = Math.round(card / (isWhole ? ratio : 1));
    const height = picture + (isLarge ? lines + 4 : 0);
    return { look, columns, width: card, height, picture };
  };
  if (look === "photo" && size) return cardsOf(Math.max(fewest, fitting(size)));

  const least = PHOTO.first * Math.max(1, Math.sqrt(ratio));
  const most =
    look === "sound"
      ? fitting(SOUND.least)
      : Math.max(fitting(least), ratio < 2 && count > 30 ? fewest : 1);
  for (let columns = 1; columns < most; columns++) {
    const cards = cardsOf(columns);
    if (look === "photo" && cards.width > PHOTO.most) continue;
    if (Math.ceil(count / columns) * (cards.height! + gap) <= room * 1.35) return cards;
  }
  return cardsOf(most);
}

/** The shape that most photos have, or a common one when each has its own. */
export function ratioOf(
  items: readonly {
    modality: Modality;
    width?: number | null;
    height?: number | null;
  }[],
): number {
  if (items.length && items.every((i) => i.modality === "document")) return 3 / 4;
  const known = items
    .flatMap((i) => (i.width && i.height ? [i.width / i.height] : []))
    .sort((a, b) => a - b);
  const middle = known[known.length >> 1];
  if (!middle) return 4 / 3;
  const share = (test: (ratio: number) => boolean) => known.filter(test).length / known.length;
  if (share((r) => Math.abs(r / middle - 1) < 0.15) >= 0.8) {
    return Math.min(Math.max(middle, 0.6), 2.7);
  }
  return share((r) => r < 1) >= 0.8 ? 3 / 4 : 4 / 3;
}
