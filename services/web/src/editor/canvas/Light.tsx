/** Makes a dark or pale picture easier to see. Nothing about the data changes. */
import { useEffect, useState } from "react";
import { Slider, TextButton } from "@/ui";
import { Adjust } from "./Canvas";
import type { Stage } from "./stage";

const PLAIN = { brightness: 1, contrast: 1, saturate: 1 };
const NAMES = { brightness: "Brightness", contrast: "Contrast", saturate: "Color" };

export function Light({ stage }: { stage: Stage }) {
  const [light, setLight] = useState(() => LAST.get(stage) ?? PLAIN);
  useEffect(() => {
    LAST.set(stage, light);
    stage.setFilter(
      Object.entries(light)
        .filter(([, v]) => v !== 1)
        .map(([k, v]) => `${k}(${v})`)
        .join(" "),
    );
  }, [stage, light]);
  return (
    <>
      {(["brightness", "contrast", "saturate"] as const).map((key) => (
        <Adjust key={key} label={NAMES[key]} value={`${Math.round(light[key] * 100)}%`}>
          <Slider
            aria-label={NAMES[key]}
            min={key === "saturate" ? 0 : 0.2}
            max={3}
            step={0.05}
            value={light[key]}
            onChange={(value) => setLight({ ...light, [key]: value })}
          />
        </Adjust>
      ))}
      {light !== PLAIN && (
        <TextButton onClick={() => setLight(PLAIN)}>Show the original again</TextButton>
      )}
    </>
  );
}
/** The popover forgets its state when it closes. */
const LAST = new WeakMap<Stage, typeof PLAIN>();
