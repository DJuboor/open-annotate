/** What comes next in a recording, for the bar below it. */
import { ListPlus, Merge, ScanSearch, Split, X } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Button, IconButton, Kbd, type MenuEntry, Swatch } from "@/ui";
import { useClasses, useEditor } from "../context";
import { Exact, type Finder, Selected, useChosen, useClassRows } from "../panels";
import { WorkBar } from "../WorkBar";
import type { Cameras } from "./clock";
import { nextBegins, stepClass } from "./cut";
import { Found, RuleForm } from "./Finding";
import { useInAll } from "./InAll";
import { NameBar, NameLine } from "./Naming";
import { Unlabeled } from "./Tools";
import { usePlot, usePlotState } from "./usePlot";
import { When, whenOf } from "./When";

/** The next step begins at the cursor, and its name can be taken with one key. */
export function useNextBegins(): (() => void) | null {
  const plot = usePlot();
  const readOnly = useEditor((s) => s.readOnly);
  usePlotState((s) => s.copy); // whether it has parts is known with the recording
  if (readOnly || !stepClass(plot) || plot.parts) return null;
  return () => {
    const id = nextBegins(plot);
    if (id) plot.set({ naming: { id, writing: false } });
  };
}

export function SeriesNext({
  cameras,
  finder,
  onRight,
  onCheck,
}: {
  cameras: Cameras | null;
  finder: Finder | null;
  onRight?: () => void;
  onCheck?: () => void;
}) {
  const plot = usePlot();
  const readOnly = useEditor((s) => s.readOnly);
  const isBegun = usePlotState((s) => s.draft !== null);
  const isFound = usePlotState((s) => s.found !== null || s.searching !== null);
  const isNaming = usePlotState((s) => s.naming !== null);
  const ruling = usePlotState((s) => s.ruling);
  const ends = usePlotState((s) => s.caliper?.ends.length);
  const how = useHow(cameras);
  const [one, more] = useChosen();
  const inAll = useInAll();
  usePlotState((s) => s.copy);
  usePlotState((s) => s.byClock);
  if (isNaming) return <NameBar />;
  let doing: ReactNode;
  if (isFound) doing = <Found isTight={!!cameras} />;
  else if (ruling) doing = <RuleForm onDone={() => plot.set({ ruling: false })} />;
  else if (isBegun) doing = <Begun />;
  else if (ends === 0 || ends === 1) doing = <Measuring isBegun={ends === 1} />;
  const label = !more && one?.kind === "segment" ? one : null;
  const isStretch = !!label && label.data.end_ms > label.data.start_ms;
  // Steps have names, and what they have in common is not their shape.
  const isNamed = isStretch && !!label.data.text;
  const canJoin = plot.joined.length > 1;
  const menu: MenuEntry[] = [
    isNamed && {
      label: "Find the rest",
      icon: ScanSearch,
      keys: "shift+j",
      onSelect: () => void plot.findRest(),
    },
    label &&
      inAll && {
        label: "Find it in all recordings",
        icon: ScanSearch,
        keys: "shift+k",
        onSelect: inAll.run,
      },
    isNamed &&
      canJoin && {
        label: "Join with the next of its class",
        icon: Merge,
        keys: "j",
        onSelect: () => plot.join(),
      },
    isStretch && {
      label: "Begin it at the cursor",
      keys: "shift+a",
      onSelect: () => plot.moveEdge("start"),
    },
    isStretch && {
      label: "End it at the cursor",
      keys: "d",
      onSelect: () => plot.moveEdge("end"),
    },
    { label: "Zoom to it", keys: "shift+f", onSelect: () => plot.showSelection() },
  ];
  return (
    <WorkBar
      doing={doing}
      finder={finder}
      onCheck={onCheck}
      hint={how}
      otherwise={!readOnly && <Begin cameras={cameras} />}
      selected={
        <Selected
          note={
            label && (
              <>
                <NameLine label={label} />
                {readOnly ? (
                  whenOf(plot, label)
                ) : (
                  <Exact label="When it is" shown={whenOf(plot, label)}>
                    <When label={label} />
                  </Exact>
                )}
              </>
            )
          }
          actions={!readOnly && <Actions hasNext={!!cameras && !onRight} />}
          more={readOnly ? [] : menu}
          onRight={onRight}
        />
      }
    />
  );
}

/** What people do with labels that are selected, as far as it can do something now. */
function Actions({
  hasNext,
}: {
  /** Steps are cut here, and this one was checked. */
  hasNext: boolean;
}) {
  const plot = usePlot();
  const next = useNextBegins();
  const chosen = useChosen();
  const canSplit = useCanSplit();
  if (plot.inParts) return null;
  const [one] = chosen;
  const isStep = one?.class_id === stepClass(plot)?.id;
  const isNamed = chosen.length === 1 && one?.kind === "segment" && !!one.data.text;
  return (
    <>
      {hasNext && isStep && next && (
        <IconButton icon={ListPlus} label="The next one begins here" keys="n" onClick={next} />
      )}
      {canSplit && (
        <IconButton
          icon={Split}
          label="Split at the cursor"
          keys="s"
          onClick={() => plot.split()}
        />
      )}
      {!isNamed && plot.joined.length > 1 && (
        <IconButton
          icon={Merge}
          label={chosen.length > 1 ? "Join into one" : "Join with the next of its class"}
          keys="j"
          onClick={() => plot.join()}
        />
      )}
      {!isNamed && chosen.length === 1 && (
        <IconButton
          icon={ScanSearch}
          label="Find the rest: everything that looks like it"
          keys="shift+j"
          onClick={() => void plot.findRest()}
        />
      )}
    </>
  );
}

/** The cursor moves without React knowing, so this looks in every frame. */
function useCanSplit(): boolean {
  const plot = usePlot();
  const [can, setCan] = useState(false);
  useEffect(() => plot.onFrame(() => setCan(plot.canSplit)), [plot]);
  return can;
}

/** A stretch has a start and no end yet. */
function Begun() {
  const plot = usePlot();
  const classes = useClasses();
  const start = usePlotState((s) => s.draft) ?? 0;
  const owner = classes.get(usePlotState((s) => s.draftClass) ?? plot.activeClass ?? "");
  return (
    <>
      {owner && <Swatch color={owner.color} className="size-3" />}
      <span className="num mr-2 ml-1 truncate">
        {owner?.name} <span className="text-ink-2">since {plot.timeOf(start)}</span>
      </span>
      <IconButton icon={X} label="Cancel" keys="escape" onClick={() => plot.setDraft(null)} />
      {plot.parts ? (
        <span className="pr-2 text-ink-2">Click where it ends</span>
      ) : (
        <>
          <Button size="sm" variant="ghost" onClick={() => plot.mark()}>
            End, and begin the next
            <Kbd keys="a" className="pointer-coarse:hidden" />
          </Button>
          <Button size="sm" variant="primary" className="ml-1" onClick={() => plot.end()}>
            End here
            <Kbd keys="d" inverted className="pointer-coarse:hidden" />
          </Button>
        </>
      )}
    </>
  );
}

/** The calipers are in hand, and wait for a click. */
function Measuring({ isBegun }: { isBegun: boolean }) {
  const plot = usePlot();
  return (
    <>
      <span className="mr-2 text-ink-2">
        {isBegun ? "Click where to measure to" : "Click where to measure from"}
      </span>
      <IconButton
        icon={X}
        label="Put the calipers away"
        keys="k"
        onClick={() => plot.toggleCaliper()}
      />
    </>
  );
}

/** Nothing is selected: what has no label yet, and beginning one at the cursor. */
function Begin({ cameras }: { cameras: Cameras | null }) {
  const plot = usePlot();
  const next = useNextBegins();
  useEditor((s) => s.activeClass);
  if (!plot.copy) return null;
  const isStep = plot.activeClass === stepClass(plot)?.id;
  return (
    <>
      <Unlabeled />
      {!plot.inParts &&
        (cameras && isStep && next ? (
          <Button size="sm" variant="ghost" icon={ListPlus} onClick={next}>
            Next begins here
            <Kbd keys="n" className="pointer-coarse:hidden" />
          </Button>
        ) : (
          <Button size="sm" variant="ghost" onClick={() => plot.mark()}>
            {plot.isMoment() ? "Mark here" : "Starts here"}
            <Kbd keys="a" className="pointer-coarse:hidden" />
          </Button>
        ))}
    </>
  );
}

/** How labels are made in this project, for people who see it for the first time. */
export function useHow(cameras: Cameras | null, small = false): string {
  const plot = usePlot();
  const rows = useClassRows().filter((r) => r.digit);
  const readOnly = useEditor((s) => s.readOnly);
  const isThere = usePlotState((s) => s.copy !== null);
  useEditor((s) => s.activeClass);
  if (readOnly || !isThere || !plot.classes.length) return "";
  const { parts } = plot;
  if (parts) {
    if (small) return "Tap a class. It is for the marked part, and the next part follows";
    const keys = (some: typeof rows) =>
      [...new Set([some[0]?.digit, some.at(-1)?.digit])].join(" to ");
    const own = rows.filter((r) => parts.isFor(r.item.id));
    const others = rows.filter((r) => !parts.isFor(r.item.id));
    if (!own.length) return "";
    return others.length
      ? `Press ${keys(own)} for the marked part, and ${keys(others)} where something begins and ends`
      : `Press ${keys(own)} for the marked part, with Shift up to the next change`;
  }
  const step = stepClass(plot);
  if (cameras && step?.id === plot.activeClass)
    return `Play, and ${small ? "tap “Next begins here”" : "press N"} when a ${step?.name.toLowerCase()} begins`;
  if (plot.isMoment()) return `${small ? "Tap" : "Click"} where it happens`;
  return small ? "Rest a finger where it begins, then move it" : "Drag over the part it is about";
}
