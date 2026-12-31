/** What the product is for, beside the first question: photos with the labels people gave them. */
import { cn } from "@/lib/cn";
import { KINDS, PHOTOS, type Photo } from "./backdrop/photos";

// Which of the 4 x 6 fields each photo covers, in the order of PHOTOS.
const PLACES = [
  "col-span-2 row-span-2",
  "row-span-2",
  "",
  "",
  "col-span-2",
  "col-span-2 row-span-2",
  "col-span-2",
  "col-span-2 row-span-2",
  "",
  "",
  "",
  "",
];

export function Backdrop({ className }: { className?: string }) {
  return (
    <div
      aria-hidden
      className={cn(
        "grid grid-flow-row-dense grid-cols-4 grid-rows-6 gap-1.5 overflow-hidden",
        className,
      )}
    >
      {PHOTOS.map((photo, i) => (
        <Labeled key={photo.src} photo={photo} order={i} className={PLACES[i]} />
      ))}
    </div>
  );
}

const LETTER = 25; // photos have two pixels for each one on the screen

function Labeled({
  photo: { src, width, height, marks = [], answers },
  order,
  className,
}: {
  photo: Photo;
  order: number;
  className?: string;
}) {
  const after = (n: number) => ({
    animationDelay: `${250 + order * 70 + n * 45}ms`,
    animationFillMode: "backwards" as const,
  });
  return (
    <div className={cn("relative min-h-0 min-w-0 overflow-hidden bg-pressed", className)}>
      <svg
        aria-hidden="true"
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="xMidYMid slice"
        className="absolute inset-0 size-full"
      >
        <image href={src} width={width} height={height} />
        {marks.map(({ what, outline, box, name: at }, i) => {
          const [name, color] = KINDS[what];
          return (
            <g key={outline} className="animate-fade" style={after(i)}>
              <path
                d={outline}
                fill={color}
                fillOpacity={box ? 0.14 : 0.34}
                stroke={color}
                strokeWidth={4}
                strokeLinejoin="round"
              />
              {at && <Tag at={at} color={color} name={name} />}
            </g>
          );
        })}
      </svg>
      {answers && (
        <p className="absolute bottom-2 left-2 flex animate-fade gap-1" style={after(0)}>
          {answers.map((answer) => (
            <span
              key={answer}
              className="rounded-[9px] bg-accent px-2 py-0.5 font-[560] text-on-accent text-small"
            >
              {answer}
            </span>
          ))}
        </p>
      )}
    </div>
  );
}

function Tag({ at: [x, y], color, name }: { at: [number, number]; color: string; name: string }) {
  return (
    <>
      <rect
        x={x}
        y={y}
        width={name.length * LETTER * 0.54 + 18}
        height={LETTER + 11}
        rx="7"
        fill={color}
      />
      <text x={x + 9} y={y + LETTER} fill="#fff" fontSize={LETTER} fontWeight="600">
        {name}
      </text>
    </>
  );
}
