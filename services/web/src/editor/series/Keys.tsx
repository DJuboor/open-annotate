/** Every key of the editor for time series. */
import { type Shortcut, useShortcuts } from "@/lib/shortcuts";
import { usePartKeys } from "../audio/usePartKeys";
import { useEditor, useSession } from "../context";
import { isSuggestion } from "../types";
import type { Canvas } from "./canvas";
import { stepClass } from "./cut";
import { useInAll } from "./InAll";
import type { Change } from "./layout";
import { useNextBegins } from "./Next";
import { usePlot, usePlotState } from "./usePlot";

export function Keys({ canvas }: { canvas: Canvas | null }) {
  const plot = usePlot();
  const session = useSession();
  const readOnly = useEditor((s) => s.readOnly);
  const hasFound = usePlotState((s) => s.found !== null || s.searching !== null);
  usePlotState((s) => s.copy); // whether it has parts is known with the recording
  useEditor((s) => s.activeClass);
  const { parts, inParts } = plot;
  const ruling = usePlotState((s) => s.ruling);
  const nextBegins = useNextBegins();
  const caliper = usePlotState((s) => s.caliper);
  const lane = (keys: string, label: string, change: () => Change): Shortcut => ({
    keys,
    label,
    group: "The channel under the pointer",
    repeat: true,
    run: () => {
      const by = change();
      plot.change(plot.lane, by);
      if (by.do === "move")
        plot.lane = Math.max(0, Math.min(plot.state.lanes.length - 1, plot.lane + by.by));
    },
  });
  useShortcuts([
    {
      keys: "arrowleft",
      label: "Cursor back; with Shift by one sample",
      group: "Finding the way",
      repeat: true,
      run: () => plot.skip(-1, "view"),
    },
    {
      keys: "arrowright",
      label: "Cursor forward; with Shift by one sample",
      group: "Finding the way",
      repeat: true,
      run: () => plot.skip(1, "view"),
    },
    { keys: "shift+arrowleft", repeat: true, run: () => plot.skip(-1, "sample") },
    { keys: "shift+arrowright", repeat: true, run: () => plot.skip(1, "sample") },
    {
      keys: "space",
      label: "The next part of the recording",
      group: "Finding the way",
      repeat: true,
      run: () => plot.page(1),
    },
    {
      keys: "shift+space",
      label: "The part before",
      group: "Finding the way",
      repeat: true,
      run: () => plot.page(-1),
    },
    { keys: "f", label: "Show the whole recording", group: "View", run: () => plot.showAll() },
    { keys: ["+", "="], label: "Zoom in", group: "View", repeat: true, run: () => plot.zoom(1.5) },
    { keys: "-", label: "Zoom out", group: "View", repeat: true, run: () => plot.zoom(1 / 1.5) },
    {
      keys: "t",
      label: "Fit the height to what is in view, or to all of it",
      group: "View",
      run: () => plot.fit(plot.isFitted ? "all" : "view"),
    },
    lane("e", "Higher", () => ({ do: "size", by: 1 })),
    lane("shift+e", "Lower", () => ({ do: "size", by: -1 })),
    lane("shift+arrowup", "Move it up", () => ({ do: "move", by: -1 })),
    lane("shift+arrowdown", "Move it down", () => ({ do: "move", by: 1 })),
    lane("shift+o", "Lay it over the one above, or take them apart", () =>
      (plot.state.lanes[plot.lane]?.channels.length ?? 1) > 1 ? { do: "part" } : { do: "join" },
    ),
    lane("shift+h", "Hide it", () => ({ do: "hide" })),
    {
      keys: "escape",
      run: () => {
        if (canvas?.cancel()) return;
        if (caliper) return plot.set({ caliper: null });
        if (hasFound) plot.dismiss();
        else if (ruling) plot.set({ ruling: false });
        else if (plot.state.draft !== null) plot.setDraft(null);
        else session.select([]);
      },
    },
  ]);

  usePartKeys(parts, readOnly);
  useShortcuts(
    [
      {
        keys: "shift+t",
        label: "Go to a time",
        group: "Finding the way",
        run: () => plot.set({ going: true }),
      },
      {
        keys: "k",
        label: "Calipers: measure from one place to another, or put them away",
        group: "View",
        run: () => plot.toggleCaliper(),
      },
      {
        keys: "y",
        label: "An ECG as large as on paper, 25 mm/s and 10 mm/mV, or as before",
        group: "View",
        run: () => plot.togglePaper(),
      },
      {
        keys: "i",
        label: "Filters off for a look, or on again",
        group: "View",
        when: () => plot.isFiltered,
        run: () => plot.setBare(!plot.state.bare),
      },
    ],
    plot.scale.isTime,
  );
  // Calipers go along a recording in steps of their own width, so these come before all others.
  useShortcuts(
    [
      {
        keys: "arrowright",
        label: "Calipers on by their width",
        group: "Finding the way",
        repeat: true,
        run: () => plot.walk(1),
      },
      {
        keys: "arrowleft",
        label: "Calipers back by their width",
        group: "Finding the way",
        repeat: true,
        run: () => plot.walk(-1),
      },
    ],
    caliper?.ends.length === 2,
    true,
  );

  const isMarked = plot.classes.length > 0;
  const inAll = useInAll();
  useShortcuts(
    [
      {
        keys: "arrowdown",
        label: "Next label",
        group: "Finding the way",
        repeat: true,
        run: () => (hasFound ? plot.goToProposal(1) : plot.go(1)),
      },
      {
        keys: "arrowup",
        label: "Previous label",
        group: "Finding the way",
        repeat: true,
        run: () => (hasFound ? plot.goToProposal(-1) : plot.go(-1)),
      },
      {
        keys: "shift+f",
        label: "Zoom to the selection",
        group: "View",
        run: () => plot.showSelection(),
      },
      {
        keys: "mod+a",
        label: "Select all",
        group: "View",
        run: () => plot.selectAll(),
      },
    ],
    isMarked,
  );

  const step = stepClass(plot);
  useShortcuts(
    [
      {
        keys: "n",
        label: `The next ${step?.name.toLowerCase()} begins here, and the one before ends`,
        group: "Marking",
        run: () => nextBegins?.(),
      },
    ],
    !!nextBegins,
  );
  /** The selected step, unless Enter says something else about it. */
  const nameable = () => {
    const [one, more] = plot.selected;
    const isStep = one && !more && one.label.class_id === step?.id;
    return isStep && !isSuggestion(one.label) ? one : null;
  };
  useShortcuts(
    [
      {
        keys: "enter",
        label: "Name the selected part in words",
        group: "Marking",
        when: () => !!nameable(),
        run: () => plot.set({ naming: { id: nameable()!.id, writing: false } }),
      },
    ],
    !readOnly && !!step && !inParts,
  );

  const edge = (keys: string, label: string, which: "start" | "end", by: number): Shortcut[] => [
    { keys, label, group: "Marking", repeat: true, run: () => plot.nudge(which, by) },
    { keys: `shift+${keys}`, repeat: true, run: () => plot.nudge(which, by * 10) },
  ];
  useShortcuts(
    [
      {
        keys: "a",
        label: "Start a label at the cursor, or mark a moment there",
        group: "Marking",
        run: () => plot.mark(),
      },
      { keys: "d", label: "End it at the cursor", group: "Marking", run: () => plot.end() },
      {
        keys: "h",
        label: "Label the part at the cursor that has none",
        group: "Marking",
        run: () => plot.fill(),
      },
      {
        keys: "shift+j",
        label: "Find the rest: everything that looks like the selected label",
        group: "Marking",
        run: () => void plot.findRest(),
      },
      ...(inAll
        ? [
            {
              keys: "shift+k",
              label: "Find what looks like the selected label in all recordings",
              group: "Marking",
              run: inAll.run,
            },
          ]
        : []),
      {
        keys: "u",
        label: "Find where a channel is above or below a value",
        group: "Marking",
        run: () => plot.set({ ruling: true }),
      },
      { keys: "s", label: "Split at the cursor", group: "Marking", run: () => plot.split() },
      {
        keys: "j",
        label: "Join with the next label of its class",
        group: "Marking",
        run: () => plot.join(),
      },
      {
        keys: "shift+a",
        label: "Move the start to the cursor",
        group: "Marking",
        run: () => plot.moveEdge("start"),
      },
      {
        keys: "shift+d",
        label: "Move the end to the cursor",
        group: "Marking",
        run: () => plot.moveEdge("end"),
      },
      ...edge("z", "Start one sample earlier, with Shift ten", "start", -1),
      ...edge("x", "Start one sample later, with Shift ten", "start", 1),
      ...edge("v", "End one sample earlier, with Shift ten", "end", -1),
      ...edge("b", "End one sample later, with Shift ten", "end", 1),
      {
        keys: "o",
        label: "Mark only the channel under the pointer, or all",
        group: "Marking",
        run: () => plot.set({ alone: !plot.state.alone }),
      },
      {
        keys: "m",
        label: "Snap to other edges, and moments to the highest point",
        group: "Marking",
        run: () => plot.set({ snap: !plot.state.snap }),
      },
    ],
    !readOnly && isMarked && !inParts,
  );
  useShortcuts(
    [
      ...(parts
        ? []
        : [
            {
              keys: "g",
              label: "Next part without a label",
              group: "Finding the way",
              run: () => plot.goToUnlabeled(),
            },
          ]),
      {
        keys: ["delete", "backspace"],
        label: "Delete",
        group: "Marking",
        run: () => plot.remove(),
      },
    ],
    !readOnly && isMarked,
  );
  // Enter also says that a suggestion is right, so this one comes later and wins while it matters.
  useShortcuts(
    [
      {
        keys: "enter",
        label: "Keep what was found",
        group: "Marking",
        run: () => plot.keep(),
      },
    ],
    hasFound,
    true,
  );
  return null;
}
