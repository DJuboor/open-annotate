/** Who is on each channel, at the left of its waveform. Choosing one lets it be heard alone. */
import { Headphones } from "lucide-react";
import { useMemo } from "react";
import { cn } from "@/lib/cn";
import { Swatch, Tooltip } from "@/ui";
import { useClasses, useEditor } from "../context";
import { useSmall } from "../Frame";
import { gutterFor, RULER } from "./draw";
import { Name } from "./Row";
import { useTape, useTapeState } from "./useTape";
import { THUMB } from "./wave";

export function Channels() {
  const tape = useTape();
  const channels = useTapeState((s) => s.channels);
  const alone = useTapeState((s) => s.channel);
  const classes = useClasses();
  const small = useSmall();
  // Who speaks on a channel follows from the labels, and from the class somebody chose.
  useEditor((s) => s.labels);
  useEditor((s) => s.activeClass);
  const names = useMemo(() => gutterFor(tape.classes, true), [tape]);
  if (!channels.length) return null;
  return (
    <div
      role="group"
      aria-label="Channels"
      className="absolute left-0 flex h-(--sound) flex-col"
      style={{ top: RULER, width: small ? THUMB : names }}
    >
      {channels.map((_, i) => {
        const speaker = classes.get(tape.speakerOn(i) ?? "");
        const name = speaker?.name ?? `Channel ${i + 1}`;
        const pressed = alone === i;
        return (
          <Tooltip
            key={i}
            content={pressed ? "Hear all channels" : `Hear ${name} alone`}
            keys={pressed ? "shift+e" : "e"}
            side="right"
          >
            <button
              type="button"
              aria-pressed={pressed}
              aria-label={`Hear ${name} alone`}
              onClick={() => tape.listenTo(pressed ? null : i)}
              className={cn(
                "group/channel flex min-h-0 w-full flex-1 items-center gap-1.75 pr-2 pl-4 text-left text-ink-2 transition-colors hover:text-ink",
                pressed && "font-[600] text-accent-ink",
                small && "justify-center px-0",
              )}
            >
              {small ? (
                <span className="relative">
                  <Headphones aria-hidden className="size-4.5" />
                  {speaker && (
                    <Swatch color={speaker.color} className="absolute -right-1.5 -bottom-1" />
                  )}
                </span>
              ) : (
                <>
                  <Swatch color={speaker?.color ?? "var(--ink-4)"} />
                  <Name className="flex-1 text-micro">{name}</Name>
                  <Headphones
                    aria-hidden
                    className={cn(
                      "size-3.5 shrink-0 transition-opacity",
                      !pressed && "opacity-35 group-hover/channel:opacity-100",
                    )}
                  />
                </>
              )}
            </button>
          </Tooltip>
        );
      })}
    </div>
  );
}
