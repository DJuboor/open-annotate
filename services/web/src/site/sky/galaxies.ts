/** The galaxies on the first screen, from ../galaxies, which site-galaxies.py makes. */
import { fromBase64 } from "@/map/bits";
import type { MapPoints } from "@/map/find";

/** What volunteers could say about a galaxy, in the order of the votes. */
export const ANSWERS = [
  { name: "Smooth", or: "or smooth?", color: "#f3bd5b" },
  { name: "Spiral", or: "or spiral?", color: "#5aa9f7" },
  { name: "Seen from the side", or: "or seen from the side?", color: "#5fcb8c" },
  { name: "Disk without arms", or: "or a disk without arms?", color: "#b193f5" },
  { name: "Not a galaxy", or: "or not a galaxy?", color: "#a7b4b8" },
] as const;

/** Galaxies close together that people were torn about between the same two answers. */
export interface Spot {
  sides: [number, number];
  /** From 0 to 1 over the whole width and the whole height. */
  x: number;
  y: number;
  /** Those without a majority come first. */
  members: number[];
}

export interface Galaxies extends MapPoints {
  /** How many volunteers gave each answer about a galaxy. */
  votesOn(n: number): number[];
  /** Whether no answer has 60 percent of the votes. */
  isDisputed(n: number): boolean;
  /** The answer that most gave, or null when two have as many. */
  majorityOf(n: number): number | null;
  /** The large picture of a galaxy in a spot, and its name in the catalog. */
  large(n: number): { url: string; name: string };
  spots: Spot[];
}

export async function getGalaxies(): Promise<Galaxies> {
  const response = await fetch("galaxies/galaxies.json");
  if (!response.ok) throw new Error("The galaxies could not be loaded");
  const found: {
    aspect: number;
    places: string;
    votes: string;
    names: Record<number, string>;
    spots: Spot[];
  } = await response.json();
  const votes = fromBase64(found.votes);
  const votesOn = (n: number) => [...votes.subarray(n * ANSWERS.length, (n + 1) * ANSWERS.length)];
  return {
    count: votes.length / ANSWERS.length,
    places: new Uint16Array(fromBase64(found.places).buffer),
    aspect: found.aspect,
    votesOn,
    isDisputed: (n) => {
      const said = votesOn(n);
      return Math.max(...said) / said.reduce((a, b) => a + b) < 0.6;
    },
    majorityOf: (n) => {
      const said = votesOn(n);
      const most = Math.max(...said);
      return said.filter((v) => v === most).length === 1 ? said.indexOf(most) : null;
    },
    large: (n) => ({ url: `galaxies/${n}.webp`, name: found.names[n]! }),
    spots: found.spots,
  };
}

/** A picture that is ready to be drawn. */
export async function getPicture(url: string): Promise<ImageBitmap> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} could not be loaded`);
  return createImageBitmap(await response.blob());
}
