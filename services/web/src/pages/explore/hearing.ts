/** Listening to a map: what somebody points at is heard. */
import { useEffect, useState } from "react";
import { useMedia } from "@/lib/media";
import { playSound, stopSoundOf } from "@/ui";
import type { MapState } from "./state";

const KEPT = "oa-hear";
/** The pointer rests this many ms on a point before it is heard, or every way would be a noise. */
const REST = 160;

/**
 * @param seen The point below the pointer.
 * @returns Whether it is switched on, and a way to change that. Null where there is nothing to hear.
 */
export function useHearing(map: MapState, seen: number | null) {
  // Without a mouse nobody can point, and a tap is what plays a recording.
  const isTouch = useMedia("(pointer: coarse)");
  const [hears, setHears] = useState(() => localStorage.getItem(KEPT) === "on");
  const isPossible = map.scope.modality === "audio";
  const n = isTouch ? map.open : seen;
  const item = isPossible && hears && n !== null ? map.items.at(n) : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: once for each recording
  useEffect(() => {
    if (!item?.sound_url) return;
    const timer = setTimeout(() => playSound(item), REST);
    return () => {
      clearTimeout(timer);
      stopSoundOf(item);
    };
  }, [item?.id]);
  if (!isPossible) return null;
  return {
    hears,
    label: isTouch ? "Hear what I tap" : "Hear what I point at",
    toggle: () => {
      localStorage.setItem(KEPT, hears ? "off" : "on");
      setHears(!hears);
    },
  };
}
