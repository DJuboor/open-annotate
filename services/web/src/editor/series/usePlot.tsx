import { createContext, use, useEffect, useState } from "react";
import { useStore } from "zustand";
import { useSession } from "../context";
import { Plot, type PlotState } from "./plot";

export const PlotContext = createContext<Plot | null>(null);

export function usePlot(): Plot {
  const plot = use(PlotContext);
  if (!plot) throw new Error("usePlot works only inside the editor for time series");
  return plot;
}

/** Part of what the plot knows: `const lanes = usePlotState((s) => s.lanes)`. */
export const usePlotState = <T,>(select: (state: PlotState) => T): T =>
  useStore(usePlot().store, select);

export function useNewPlot(): Plot | null {
  const session = useSession();
  const [plot, setPlot] = useState<Plot | null>(null);
  useEffect(() => {
    const plot = new Plot(session);
    setPlot(plot);
    if (import.meta.env.DEV) Object.assign(window, { plot });
    return () => plot.destroy();
  }, [session]);
  return plot;
}
