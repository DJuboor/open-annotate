/**
 * The player of a phone, at the lower edge: whose words come next, playing, and marking while
 * somebody listens. What is used less is in a menu.
 */
import {
  ArrowDownFromLine,
  ArrowLeftToLine,
  ArrowRightToLine,
  ArrowUpFromLine,
  AudioLines,
  AudioWaveform,
  Captions,
  Check,
  Ear,
  Ellipsis,
  Forward,
  Languages,
  Magnet,
  Maximize,
  Merge,
  Repeat,
  RotateCcw,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Split,
  TextCursorInput,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { Button, Dialog, IconButton, Menu } from "@/ui";
import { useEditor } from "../context";
import { ClassChips } from "../panels/ClassChips";
import { isSuggestion } from "../types";
import { LookFields } from "./LookFields";
import { PlayButton, Speed, Written } from "./Transport";
import { useTape, useTapeState } from "./useTape";

export function ThumbPlayer() {
  const tape = useTape();
  const readOnly = useEditor((s) => s.readOnly);
  const some = useEditor((s) => s.selected.size > 0);
  const recording = useTapeState((s) => s.draft !== null);
  const isOpen = useEditor((s) => {
    const chosen = [...s.selected].flatMap((id) => s.labels.get(id) ?? []);
    return chosen.some(isSuggestion);
  });
  const { parts, isMarked } = tape;
  return (
    <div className="shrink-0">
      {!readOnly && isMarked && (
        <div className="flex h-12 items-center">
          <div className="min-w-0 flex-1">
            <ClassChips />
          </div>
          {isOpen && (
            <IconButton
              icon={Check}
              label="This is right"
              size="md"
              onClick={() => tape.finish()}
            />
          )}
          {some && (
            <IconButton icon={Trash2} label="Delete" size="md" onClick={() => tape.remove()} />
          )}
        </div>
      )}
      <div className="flex h-18 items-center justify-between gap-0.5 px-2">
        <Speed />
        {isMarked && (
          <IconButton
            icon={SkipBack}
            label={parts ? "Previous part" : "Previous segment"}
            size="md"
            onClick={() => (parts ? parts.step(-1) : tape.jump(-1))}
          />
        )}
        <IconButton
          icon={RotateCcw}
          label="Back two seconds"
          size="md"
          onClick={() => tape.skip(-2000)}
        />
        <PlayButton size="size-14" />
        {isMarked && (
          <IconButton
            icon={SkipForward}
            label={parts ? "Next part" : "Next segment"}
            size="md"
            onClick={() => (parts ? parts.step(1) : tape.jump(1))}
          />
        )}
        {!readOnly && isMarked && !parts && (
          <Button
            aria-pressed={recording}
            aria-label={recording ? "End it here" : "Mark a segment from here"}
            className="w-16 px-0 aria-pressed:bg-accent aria-pressed:text-on-accent"
            onClick={() => (recording ? tape.end() : tape.begin())}
          >
            {recording ? "End" : "Mark"}
          </Button>
        )}
        <More />
      </div>
    </div>
  );
}

function More() {
  const tape = useTape();
  const readOnly = useEditor((s) => s.readOnly);
  const some = useEditor((s) => s.selected.size > 0);
  const one = useEditor((s) => s.selected.size === 1);
  const loop = useTapeState((s) => s.loop);
  const recording = useTapeState((s) => s.draft !== null);
  const spectrum = useTapeState((s) => s.spectrum);
  const snap = useTapeState((s) => s.snap);
  const bandOnly = useTapeState((s) => s.bandOnly);
  const signs = useTapeState((s) => s.signs > 0);
  const [writing, setWriting] = useState(false);
  const [looking, setLooking] = useState(false);
  const marks = [
    !tape.onlyBoxes && {
      label: "Label the sound here",
      icon: AudioLines,
      onSelect: () => tape.labelHere(),
    },
    recording && {
      label: "End it here and start the next",
      icon: Forward,
      onSelect: () => tape.begin(),
    },
    { label: "Split here", icon: Split, onSelect: () => tape.split() },
    {
      label: "Join with the next of its class",
      icon: Merge,
      disabled: !some,
      onSelect: () => tape.join(),
    },
    {
      label: "Start it here",
      icon: ArrowLeftToLine,
      disabled: !one,
      onSelect: () => tape.moveEdge("start"),
    },
    {
      label: "End it here",
      icon: ArrowRightToLine,
      disabled: !one,
      onSelect: () => tape.moveEdge("end"),
    },
    ...(tape.layers.areUsed
      ? [
          "line" as const,
          {
            label: "Make its words, or its sounds, from the text",
            icon: TextCursorInput,
            disabled: !one,
            onSelect: () => tape.makeLower(),
          },
          {
            label: "One layer up",
            icon: ArrowUpFromLine,
            disabled: !one,
            onSelect: () => tape.goToLayer(-1),
          },
          {
            label: "One layer down",
            icon: ArrowDownFromLine,
            disabled: !one,
            onSelect: () => tape.goToLayer(1),
          },
          {
            label: "Signs of the IPA",
            icon: Languages,
            checked: signs,
            onSelect: () => tape.set({ signs: signs ? 0 : 1 }),
          },
        ]
      : []),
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
          ...(readOnly || tape.parts || !tape.isMarked ? [] : marks),
          !tape.parts &&
            tape.isMarked && {
              label: "Repeat the selected segment",
              icon: Repeat,
              checked: loop,
              onSelect: () => tape.toggleLoop(),
            },
          {
            label: "Show the whole recording",
            icon: Maximize,
            onSelect: () => tape.showAll(),
          },
          {
            label: "Spectrogram",
            icon: AudioWaveform,
            checked: spectrum,
            onSelect: () => tape.toggleSpectrum(),
          },
          spectrum && {
            label: "How the spectrogram looks",
            icon: SlidersHorizontal,
            onSelect: () => setLooking(true),
          },
          tape.hasBoxes && {
            label: "Hear only the frequencies of the box",
            icon: Ear,
            checked: bandOnly,
            onSelect: () => tape.toggleBandOnly(),
          },
          !readOnly &&
            tape.isMarked &&
            !tape.parts &&
            !tape.onlyBoxes && {
              label: "Snap to sounds and other edges",
              icon: Magnet,
              checked: snap,
              onSelect: () => tape.set({ snap: !snap }),
            },
          !readOnly &&
            tape.isMarked &&
            !tape.parts &&
            !tape.onlyBoxes && {
              label: "Transcripts",
              icon: Captions,
              onSelect: () => setWriting(true),
            },
        ]}
      />
      <Dialog open={looking} onOpenChange={setLooking} title="How the spectrogram looks">
        <LookFields />
      </Dialog>
      <Dialog open={writing} onOpenChange={setWriting} title="Transcripts">
        <Written />
      </Dialog>
    </>
  );
}
