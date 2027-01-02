/** What marks by itself: a rule about a value, and everything that looks like the selected label. */
import { ArrowDown, ScanSearch, SeparatorHorizontal, X } from "lucide-react";
import { useState } from "react";
import { cn } from "@/lib/cn";
import { count, plural } from "@/lib/format";
import { countAt, shareOf } from "@/pages/projects/rest/share";
import { Button, IconButton, Input, Kbd, Meter, Segmented, Select, Slider, Tooltip } from "@/ui";
import { useEditor } from "../context";
import type { Help } from "../panels/Models";
import { useInAll } from "./InAll";
import { usePlot, usePlotState } from "./usePlot";

/** For the button of everything that can find or make labels. */
export function useSeriesHelps(): (Help | null)[] {
  const plot = usePlot();
  const inAll = useInAll();
  const one = useEditor((s) => s.selected.size === 1);
  const ruling = usePlotState((s) => s.ruling);
  usePlotState((s) => s.copy); // whether it has parts is known with the recording
  useEditor((s) => s.activeClass);
  if (plot.inParts) return [];
  return [
    {
      icon: ScanSearch,
      label: "Find the rest",
      about: "Everything in this recording that looks like the selected label.",
      keys: "shift+j",
      run: () => void plot.findRest(),
    },
    one && inAll
      ? {
          icon: ScanSearch,
          label: "In all recordings",
          about: "You see what was found before anything is suggested.",
          keys: "shift+k",
          run: inAll.run,
        }
      : null,
    {
      icon: SeparatorHorizontal,
      label: "Mark above or below a value",
      keys: "u",
      isOn: ruling,
      run: () => plot.set({ ruling: !ruling }),
    },
  ];
}

/** One line in words: where a channel is above or below a value for at least so long. */
export function RuleForm({ onDone }: { onDone: () => void }) {
  const plot = usePlot();
  const { copy, lanes } = plot.state;
  const under = lanes[Math.min(plot.lane, lanes.length - 1)]?.channels[0] ?? 0;
  const [channel, setChannel] = useState(String(under));
  const { name, unit, typical } = copy!.channels[Number(channel)]!;
  const [side, setSide] = useState<"above" | "below">("above");
  const guess = side === "above" ? typical[1] : typical[0];
  const [value, setValue] = useState<string | null>(null);
  const [long, setLong] = useState("0");
  const said = value ?? String(Number(guess.toPrecision(3)));
  const limit = Number(said.replace(",", "."));
  const { isTime, axis } = plot.scale;
  const lasting = Number(long.replace(",", ".") || 0) * (isTime ? 1000 : axis.ms!);
  const isRight = said.trim() !== "" && Number.isFinite(limit) && lasting >= 0;
  return (
    <form
      className="flex min-w-0 flex-wrap items-center gap-2 text-ink-2"
      onSubmit={(event) => {
        event.preventDefault();
        event.stopPropagation(); // the form of a dialog around it must not hear of it
        if (!isRight) return;
        onDone();
        void plot.findWhere({
          channel: Number(channel),
          above: side === "above",
          value: limit,
          atLeast: lasting,
        });
      }}
    >
      <Select
        aria-label="Channel"
        size="xs"
        className="w-28"
        value={channel}
        onChange={(next) => {
          setChannel(next);
          setValue(null);
        }}
        options={copy!.channels.map((c, i) => ({ value: String(i), label: c.name }))}
      />
      <Segmented
        aria-label="Above or below"
        size="sm"
        value={side}
        onChange={setSide}
        options={[
          { value: "above", label: "above" },
          { value: "below", label: "below" },
        ]}
      />
      <Input
        aria-label={`Value of ${name}`}
        size="xs"
        value={said}
        autoFocus
        inputMode="decimal"
        onChange={(e) => setValue(e.target.value)}
        className="num w-16"
      />
      {unit}
      <Tooltip content="The shortest that counts">
        <span className="flex items-center gap-2">
          for
          <Input
            aria-label="For at least"
            size="xs"
            value={long}
            inputMode="decimal"
            onChange={(e) => setLong(e.target.value)}
            className="num w-12"
          />
          {isTime ? "s" : (axis.unit ?? "rows")}
        </span>
      </Tooltip>
      <IconButton
        icon={X}
        label="Close"
        keys="escape"
        className="pointer-coarse:hidden"
        onClick={onDone}
      />
      <Button type="submit" size="sm" variant="primary" disabled={!isRight}>
        Find
      </Button>
    </form>
  );
}

/** What a search found, until somebody decides. */
export function Found({
  small = false,
  isTight = small,
}: {
  small?: boolean;
  /** Buttons to play take the room for looking in all recordings, which the menu of a label has too. */
  isTight?: boolean;
}) {
  const plot = usePlot();
  const inAll = useInAll();
  const found = usePlotState((s) => s.found);
  const searching = usePlotState((s) => s.searching);
  const name = useEditor(
    (s) => s.workspace.label_schema.classes?.find((c) => c.id === found?.classId)?.name,
  );
  const size = small ? "md" : "sm";
  if (searching !== null)
    return (
      <>
        <span role="status" className="mr-2 whitespace-nowrap text-ink-2">
          Looking through the recording
        </span>
        <Meter value={searching} />
        <IconButton
          icon={X}
          label="Stop"
          keys="escape"
          size={size}
          className="ml-auto"
          onClick={() => plot.dismiss()}
        />
      </>
    );
  if (!found) return null;
  const kept = plot.proposed.length;
  const all = found.places.length;
  const text = !all
    ? `Nothing ${found.isSorted ? "else " : ""}was found`
    : found.isSorted && !kept
      ? found.areLabeled
        ? "All that look like this one have a label"
        : "Nothing looks much like this one"
      : found.isSorted
        ? `${count(kept)} more ${kept === 1 ? "looks" : "look"} like this one`
        : plural(kept, "place");
  return (
    <>
      <span className={cn("num mr-1 whitespace-nowrap", small && "w-full")} role="status">
        {text}
      </span>
      {found.isSorted && all > 1 && (
        <span
          className={cn(
            "flex min-w-36 items-center gap-3 px-2 text-caption text-ink-2",
            small ? "h-9 w-full" : "w-56 shrink",
          )}
        >
          Fewer
          <Slider
            aria-label="How many to keep"
            min={0}
            max={1000}
            value={shareOf(found.taken, all)}
            onChange={(share) => plot.take(countAt(share, all))}
          />
          More
        </span>
      )}
      <span className="flex-1" />
      {found.isSorted && inAll?.isReady && !isTight && (
        <Tooltip
          content="Looks in the other recordings too. You see it before anything is suggested"
          keys="shift+k"
        >
          <Button size="sm" variant="ghost" loading={inAll.isPending} onClick={inAll.run}>
            In all recordings
          </Button>
        </Tooltip>
      )}
      {all > 0 && (
        <IconButton
          icon={ArrowDown}
          label="Look at the next one"
          keys="arrowdown"
          size={size}
          onClick={() => plot.goToProposal(1)}
        />
      )}
      <IconButton
        icon={X}
        label={all ? "Keep none of them" : "Close"}
        keys="escape"
        size={size}
        onClick={() => plot.dismiss()}
      />
      {all > 0 && (
        <Tooltip content={`Label them ${name}`}>
          <Button
            size={size}
            variant="primary"
            className="ml-1"
            disabled={!kept}
            onClick={() => plot.keep()}
          >
            <span className="num">Keep {count(kept)}</span>
            <Kbd keys="enter" inverted className="pointer-coarse:hidden" />
          </Button>
        </Tooltip>
      )}
    </>
  );
}
