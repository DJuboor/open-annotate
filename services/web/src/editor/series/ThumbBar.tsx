/** On a phone, at the lower edge: the classes, marking, and finding the way. The rest is in a menu. */
import {
  ArrowLeftToLine,
  ArrowRightToLine,
  Check,
  Ellipsis,
  FoldVertical,
  FunnelX,
  Grid3x3,
  ListChecks,
  ListPlus,
  Magnet,
  Maximize,
  Merge,
  RulerDimensionLine,
  ScanSearch,
  SeparatorHorizontal,
  SkipBack,
  SkipForward,
  Split,
  SquareSplitVertical,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { plural } from "@/lib/format";
import { Button, Dialog, IconButton, Menu } from "@/ui";
import { useEditor } from "../context";
import { useChosen } from "../panels/Attributes";
import { ClassChips } from "../panels/ClassChips";
import type { Cameras } from "./clock";
import { stepClass } from "./cut";
import { Found, RuleForm } from "./Finding";
import { useInAll } from "./InAll";
import { useNextBegins } from "./Next";
import { perMillivolt } from "./paper";
import { ChannelList } from "./Tools";
import { usePlot, usePlotState } from "./usePlot";

export function ThumbBar({
  cameras,
  raise,
  onRight,
}: {
  cameras: Cameras | null;
  raise: () => void;
  /** Says that the selected suggestions are right. */
  onRight?: () => void;
}) {
  const plot = usePlot();
  const next = useNextBegins();
  const readOnly = useEditor((s) => s.readOnly);
  const [one, more] = useChosen();
  const active = useEditor((s) => s.activeClass);
  const isOpen = usePlotState((s) => s.draft !== null);
  const isBusy = usePlotState((s) => s.found !== null || s.searching !== null);
  if (isBusy)
    return (
      <div className="flex min-h-24 shrink-0 flex-wrap items-center gap-2 px-3 py-2">
        <Found small />
      </div>
    );
  const isNamed = one?.kind === "segment" && !!one.data.text;
  const isStep = !!cameras && active === stepClass(plot)?.id;
  const isMoment = plot.isMoment(active ?? undefined);
  const parts = plot.inParts;
  return (
    <div className="shrink-0">
      {!readOnly && (
        <div className="flex min-h-12 items-center">
          <div className="min-w-0 flex-1">
            <ClassChips />
          </div>
          {one && (
            <IconButton icon={Trash2} label="Delete" size="md" onClick={() => plot.remove()} />
          )}
        </div>
      )}
      <div className="flex h-15 items-center justify-between gap-1 px-1.5">
        <IconButton
          icon={SkipBack}
          label={parts ? "Previous part" : "Previous label"}
          size="md"
          onClick={() => (parts ? parts.step(-1) : plot.go(-1))}
        />
        {!readOnly && !parts && (
          <>
            {onRight ? (
              <Button variant="primary" icon={Check} onClick={onRight}>
                Right
              </Button>
            ) : isStep && next && !isOpen ? (
              <Button icon={ListPlus} onClick={next}>
                Next begins here
              </Button>
            ) : (
              <Button
                aria-pressed={isOpen}
                className="aria-pressed:bg-accent aria-pressed:text-on-accent"
                onClick={() => (isOpen ? plot.end() : plot.mark())}
              >
                {isMoment ? "Mark here" : isOpen ? "End here" : "Start here"}
              </Button>
            )}
            {one && !more && !isNamed && (
              <Button icon={ScanSearch} className="px-3" onClick={() => void plot.findRest()}>
                Find the rest
              </Button>
            )}
          </>
        )}
        {!readOnly && parts && (
          <Button className="px-3" onClick={() => active && parts.label(active, true)}>
            The same up to the next change
          </Button>
        )}
        <IconButton
          icon={SkipForward}
          label={parts ? "Next part" : "Next label"}
          size="md"
          onClick={() => (parts ? parts.step(1) : plot.go(1))}
        />
        <More raise={raise} />
      </div>
    </div>
  );
}

function More({ raise }: { raise: () => void }) {
  const plot = usePlot();
  const readOnly = useEditor((s) => s.readOnly);
  const some = useEditor((s) => s.selected.size > 0);
  const one = useEditor((s) => s.selected.size === 1);
  const snap = usePlotState((s) => s.snap);
  const alone = usePlotState((s) => s.alone);
  const lanes = usePlotState((s) => s.lanes);
  const copy = usePlotState((s) => s.copy);
  const caliper = usePlotState((s) => s.caliper !== null);
  const paper = usePlotState((s) => s.paper);
  const bare = usePlotState((s) => s.bare);
  const [open, setOpen] = useState<"channels" | "rule" | null>(null);
  const inAll = useInAll();
  const isFitted = lanes.length > 0 && plot.isFitted;
  const left = plot.unlabeled.length;
  const marks = [
    ...(left
      ? [
          {
            label: `${plural(left, "part")} without a label`,
            icon: SkipForward,
            onSelect: () => plot.goToUnlabeled(),
          },
        ]
      : []),
    ...(inAll
      ? [
          {
            label: "Find it in all recordings",
            icon: ScanSearch,
            disabled: !one,
            onSelect: inAll.run,
          },
        ]
      : []),
    {
      label: "Find the rest",
      icon: ScanSearch,
      disabled: !one,
      onSelect: () => void plot.findRest(),
    },
    { label: "Split here", icon: Split, onSelect: () => plot.split() },
    {
      label: "Join with the next of its class",
      icon: Merge,
      disabled: !some,
      onSelect: () => plot.join(),
    },
    {
      label: "Start it here",
      icon: ArrowLeftToLine,
      disabled: !one,
      onSelect: () => plot.moveEdge("start"),
    },
    {
      label: "End it here",
      icon: ArrowRightToLine,
      disabled: !one,
      onSelect: () => plot.moveEdge("end"),
    },
    {
      label: "Find above or below a value",
      icon: SeparatorHorizontal,
      onSelect: () => setOpen("rule"),
    },
    {
      label: "Mark only the channel I touch",
      icon: SquareSplitVertical,
      checked: alone,
      onSelect: () => plot.set({ alone: !alone }),
    },
    {
      label: "Snap to edges and peaks",
      icon: Magnet,
      checked: snap,
      onSelect: () => plot.set({ snap: !snap }),
    },
    "line" as const,
  ];
  return (
    <>
      <Menu
        side="top"
        trigger={
          <Button variant="ghost" aria-label="More for this recording" className="w-11 px-0">
            <Ellipsis aria-hidden />
          </Button>
        }
        items={[
          ...(readOnly || plot.inParts ? [] : marks),
          { label: "Show the whole recording", icon: Maximize, onSelect: () => plot.showAll() },
          {
            label: "Fit the height to what is in view",
            icon: FoldVertical,
            checked: isFitted,
            onSelect: () => plot.fit(isFitted ? "all" : "view"),
          },
          ...(copy && plot.scale.isTime
            ? [
                {
                  label: "Calipers",
                  icon: RulerDimensionLine,
                  checked: caliper,
                  onSelect: () => plot.toggleCaliper(),
                },
              ]
            : []),
          ...(copy?.channels.some(perMillivolt) && plot.scale.isTime
            ? [
                {
                  label: "As large as on paper, 25 mm/s",
                  icon: Grid3x3,
                  checked: paper,
                  onSelect: () => plot.togglePaper(),
                },
              ]
            : []),
          ...(copy && plot.isFiltered
            ? [
                {
                  label: "Filters off",
                  icon: FunnelX,
                  checked: bare,
                  onSelect: () => plot.setBare(!bare),
                },
              ]
            : []),
          { label: "Channels", icon: ListChecks, onSelect: () => setOpen("channels") },
        ]}
      />
      <Dialog
        open={open !== null}
        onOpenChange={(on) => !on && setOpen(null)}
        title={open === "rule" ? "Above or below a value" : "Channels"}
      >
        {open === "rule" ? (
          <RuleForm onDone={() => setOpen(null)} />
        ) : (
          <ChannelList
            onDone={() => {
              setOpen(null);
              raise(); // what opens stands in the sheet
            }}
          />
        )}
      </Dialog>
    </>
  );
}
