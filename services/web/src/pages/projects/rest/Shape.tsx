/** A short piece of a recording, as the server drew it: the lowest and highest value of columns. */
import { cn } from "@/lib/cn";

const HIGH = 255;

export function Shape({
  picture,
  marks: [from, to],
  color,
  className,
}: {
  picture: number[];
  /** Where the label starts and ends, from 0 to 1. */
  marks: readonly [number, number];
  color: string;
  className?: string;
}) {
  const columns = picture.length / 2;
  return (
    <svg
      viewBox={`0 -6 ${columns} ${HIGH + 12}`}
      preserveAspectRatio="none"
      aria-hidden="true"
      className={cn("block w-full", className)}
    >
      {to > from ? (
        <rect
          x={from * columns}
          width={(to - from) * columns}
          height={HIGH}
          fill={color}
          opacity={0.16}
        />
      ) : (
        <path
          d={`M${from * columns} 0V${HIGH}`}
          stroke={color}
          strokeWidth={2}
          vectorEffect="non-scaling-stroke"
        />
      )}
      <path
        d={outline(picture)}
        className="fill-none stroke-(--trace-1)"
        strokeWidth={1.5}
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

/** A line through all columns, down and up in each. It breaks where nothing was recorded. */
export function outline(picture: number[]): string {
  let path = "";
  let isOpen = false;
  let before = 0;
  for (let i = 0; i < picture.length; i += 2) {
    const low = HIGH - picture[i]!;
    const high = HIGH - picture[i + 1]!;
    if (!picture[i + 1]) {
      isOpen = false;
      continue;
    }
    // From the end that is closer, so that a rising line does not go back and forth.
    const [first, second] =
      Math.abs(before - low) < Math.abs(before - high) ? [low, high] : [high, low];
    path += `${isOpen ? "L" : "M"}${i / 2 + 0.25} ${first}L${i / 2 + 0.75} ${second}`;
    before = second;
    isOpen = true;
  }
  return path;
}
