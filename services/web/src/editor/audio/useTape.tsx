import { createContext, use, useEffect, useState } from "react";
import { useStore } from "zustand";
import { useSession } from "../context";
import { Tape, type TapeState } from "./tape";

export const TapeContext = createContext<Tape | null>(null);

export function useTape(): Tape {
  const tape = use(TapeContext);
  if (!tape) throw new Error("useTape works only inside the audio editor");
  return tape;
}

/** Part of what the tape is doing: `const playing = useTapeState((s) => s.playing)`. */
export const useTapeState = <T,>(select: (state: TapeState) => T): T =>
  useStore(useTape().store, select);

export function useNewTape(): Tape | null {
  const session = useSession();
  const [tape, setTape] = useState<Tape | null>(null);
  useEffect(() => {
    const tape = new Tape(session);
    setTape(tape);
    if (import.meta.env.DEV) Object.assign(window, { tape });
    return () => tape.destroy();
  }, [session]);
  return tape;
}
