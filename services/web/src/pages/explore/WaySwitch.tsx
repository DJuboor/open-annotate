/** What makes items alike, such as the voice or the words: one click shows the map of that. */
import { useShortcuts } from "@/lib/shortcuts";
import { type Modality, Segmented, Tooltip } from "@/ui";
import type { Way } from "./data";
import type { Alike } from "./state";
import { aboutWay, nameOfWay } from "./ways";

/** The switch above the colors of a map. There is none where items are alike in one way only. */
export function Ways({
  alike: { ways, way, choose, prepare },
  kind,
  className,
}: {
  alike: Alike;
  kind: Modality | undefined;
  className?: string;
}) {
  const next = ways[(ways.indexOf(way!) + 1) % ways.length];
  useShortcuts(
    [{ keys: "w", label: "Compare by something else", group: "Items", run: () => choose(next!) }],
    ways.length > 1,
  );
  if (ways.length < 2) return null;
  return (
    <WaySwitch
      ways={ways}
      way={way}
      kind={kind}
      keys="w"
      onChange={choose}
      onPoint={prepare}
      className={className}
    />
  );
}

export function WaySwitch({
  ways,
  way,
  kind,
  keys,
  size,
  onChange,
  onPoint,
  className,
}: {
  ways: readonly Way[];
  way: Way | null;
  kind: Modality | undefined;
  keys?: string;
  size?: "xs" | "sm";
  onChange: (way: Way) => void;
  /** Somebody is about to choose it. */
  onPoint?: (way: Way) => void;
  className?: string;
}) {
  return (
    <Segmented
      aria-label="What makes them alike"
      size={size}
      value={way}
      onChange={onChange}
      className={className}
      options={ways.map((one) => ({
        value: one,
        label: (
          <Tooltip content={aboutWay(one, kind)} keys={keys}>
            {/* As large as the button, so that it answers wherever the pointer comes in. */}
            <span
              className="before:absolute before:inset-0"
              onPointerEnter={() => one !== way && onPoint?.(one)}
            >
              {nameOfWay(one)}
            </span>
          </Tooltip>
        ),
      }))}
    />
  );
}
