/** Where several pictures lie so that they are as large as the room allows. */
export interface Place {
  left: number;
  top: number;
  width: number;
  height: number;
}

const GAP = 4; // pixels between two pictures
const ASIDE = 0.24; // of the width, at most, for the others beside one that is large

/** In as many rows as make them largest, each in a place of the same size. */
function grid(shapes: readonly number[], box: Place): Place[] {
  let best: { area: number; places: Place[] } = { area: -1, places: [] };
  for (let rows = 1; rows <= shapes.length; rows++) {
    const columns = Math.ceil(shapes.length / rows);
    const height = (box.height - GAP * (rows - 1)) / rows;
    const most = (box.width - GAP * (columns - 1)) / columns;
    if (height <= 0 || most <= 0) continue;
    const sizes = shapes.map((s) => {
      const width = Math.min(most, height * s);
      return { width, height: width / s };
    });
    const area = sizes.reduce((sum, s) => sum + s.width * s.height, 0);
    if (area <= best.area) continue;
    const places: Place[] = [];
    for (let row = 0; row < rows; row++) {
      const some = sizes.slice(row * columns, (row + 1) * columns);
      const wide = some.reduce((sum, s) => sum + s.width, GAP * (some.length - 1));
      let left = box.left + (box.width - wide) / 2;
      for (const size of some) {
        const top = box.top + row * (height + GAP) + (height - size.height) / 2;
        places.push({ left, top, ...size });
        left += size.width + GAP;
      }
    }
    best = { area, places };
  }
  return best.places;
}

/**
 * @param shapes The width of each picture for a height of one.
 * @param large The one that gets most of the room, with the others one below the other beside it.
 */
export function arrange(
  shapes: readonly number[],
  width: number,
  height: number,
  large: number | null = null,
): Place[] {
  const all = { left: 0, top: 0, width, height };
  const one = large === null ? undefined : shapes[large];
  if (one === undefined || shapes.length < 2) return grid(shapes, all);
  const others = shapes.filter((_, i) => i !== large);
  const each = (height - GAP * (others.length - 1)) / others.length;
  const aside = Math.min(width * ASIDE, Math.max(...others) * each);
  const [main] = grid([one], { ...all, width: width - aside - GAP });
  // Both stand together in the middle.
  const left = (width - main!.width - GAP - aside) / 2;
  const beside = others.map((shape, i) => {
    const [place] = grid([shape], {
      left: left + main!.width + GAP,
      top: i * (each + GAP),
      width: aside,
      height: each,
    });
    return place!;
  });
  beside.splice(large!, 0, { ...main!, left });
  return beside;
}
