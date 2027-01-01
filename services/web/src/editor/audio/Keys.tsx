/** Every key of the audio editor. Letters also work while typing, with Ctrl (Mac) or Alt held. */
import { isMac, type Shortcut, useShortcuts } from "@/lib/shortcuts";
import { toast } from "@/ui";
import { useEditor, useSession } from "../context";
import { digitsOf, useClassRows, useClassTree } from "../panels/classList";
import { LINES } from "./curves";
import { usePartKeys } from "./usePartKeys";
import { useTape, useTapeState } from "./useTape";
import { LINE } from "./VoiceLines";
import type { Wave } from "./wave";

const SAME_VOICE = "Say who speaks, for everything of the same voice";

/** Works alone, and with hold while somebody types. */
const both = (keys: string, label: string, group: string, run: () => void, repeat = false) => [
  { keys, label, group, run, repeat },
  { keys: `hold+${keys}`, run, repeat, inFields: true },
];

export function Keys({ wave }: { wave: Wave | null }) {
  const tape = useTape();
  const session = useSession();
  const readOnly = useEditor((s) => s.readOnly);
  const rows = useClassRows();
  const hasChannels = useTapeState((s) => s.channels.length > 0);
  const { parts } = tape;
  const marking = `Marking (while typing, with ${isMac ? "Control" : "Alt"})`;
  const playing = `Playing (while typing, with ${isMac ? "Control" : "Alt"})`;

  const numbered = tape.numbered.size > 0;
  // Whoever knows the numbers of a team can use them before the list shows them.
  const digits = digitsOf(useClassTree());
  const unlisted = tape.classes.flatMap(({ id }) =>
    tape.numbered.has(id) && !rows.some((r) => r.item.id === id && r.digit)
      ? { id, digit: digits.get(id) }
      : [],
  );
  const nextSpeaker = () => {
    const next = rows.find((r) => r.isNext);
    if (next) return session.pickClass(next.item.id);
    const active = rows.find((r) => r.item.id === session.state.activeClass);
    if (active?.count || !active || !tape.numbered.has(active.item.id))
      toast("Everybody has been used. Whoever manages the project can allow more in the schema.");
  };

  // Boxes go by what is seen, as a call can be 3 ms or a minute long.
  const step = () => (tape.onlyBoxes ? (tape.shown.end - tape.shown.start) / 20 : 1000);
  const turn = (pages: number) => tape.scroll(pages * 0.95 * tape.width);
  // Between two sounds, 10 ms are much.
  const isFine = tape.layers.areUsed;
  const [little, much] = tape.onlyBoxes ? ["a pixel", "ten"] : isFine ? ["1 ms", "10 ms"] : ["10 ms", "100 ms"]; // biome-ignore format: one thought
  const edge = (keys: string, label: string, which: "start" | "end", by: number): Shortcut[] => [
    ...both(keys, label, marking, () => tape.nudge(which, isFine ? by / 10 : by), true),
    ...both(`shift+${keys}`, "", marking, () => tape.nudge(which, isFine ? by : by * 10), true).map(
      (s) => ({
        ...s,
        label: undefined,
      }),
    ),
  ];

  useShortcuts([
    {
      keys: "tab",
      label: "Play or pause, also while typing",
      group: playing,
      inFields: true,
      run: () => tape.toggle(),
    },
    { keys: "space", label: "Play or pause", group: playing, run: () => tape.toggle() },
    {
      keys: "shift+tab",
      label: "Back two seconds, also while typing",
      group: playing,
      inFields: true,
      repeat: true,
      run: () => tape.skip(-2000),
    },
    ...(hasChannels
      ? [
          ...both("e", "Hear the next channel alone, then all again", playing, () =>
            tape.nextChannel(),
          ),
          ...both("shift+e", "Hear all channels", playing, () => tape.listenTo(null)),
        ]
      : []),
    ...both("o", "Slower", playing, () => tape.faster(-1)),
    ...both("p", "Faster", playing, () => tape.faster(1)),
    {
      keys: "arrowleft",
      label: tape.onlyBoxes ? "Back a little" : "Back one second",
      group: playing,
      repeat: true,
      run: () => tape.step(-step()),
    },
    {
      keys: "arrowright",
      label: tape.onlyBoxes ? "Forward a little" : "Forward one second",
      group: playing,
      repeat: true,
      run: () => tape.step(step()),
    },
    { keys: "shift+arrowleft", repeat: true, run: () => tape.step(-step() / 10) },
    { keys: "shift+arrowright", repeat: true, run: () => tape.step(step() / 10) },
    { keys: "pagedown", label: "Next page", group: "View", repeat: true, run: () => turn(1) },
    { keys: "pageup", label: "Previous page", group: "View", repeat: true, run: () => turn(-1) },
    { keys: "f", label: "Show the whole recording", group: "View", run: () => tape.showAll() },
    {
      keys: ["+", "="],
      label: "Zoom in",
      group: "View",
      repeat: true,
      run: () => tape.zoom(1.5),
    },
    { keys: "-", label: "Zoom out", group: "View", repeat: true, run: () => tape.zoom(1 / 1.5) },
    {
      keys: "t",
      label: "Spectrogram",
      group: "View",
      run: () => tape.toggleSpectrum(),
    },
    ...LINES.map((line) => ({
      keys: LINE[line].keys,
      label: LINE[line].name,
      group: "View",
      run: () => tape.toggleLine(line),
    })),
    {
      keys: "escape",
      run: () => {
        if (wave?.cancel()) return;
        if (tape.state.draft !== null) tape.setDraft(null);
        else session.select([]);
      },
    },
  ]);

  usePartKeys(parts, readOnly);

  // A recording that people only answer questions about has no segments.
  useShortcuts(
    [
      ...both("k", "Play the selected segment", playing, () => tape.playSelected()),
      ...both("l", "Repeat the selected segment", playing, () => tape.toggleLoop()),
      ...(tape.hasBoxes
        ? both("i", "Hear only the frequencies of the selected box", playing, () =>
            tape.toggleBandOnly(),
          )
        : []),
      {
        keys: "arrowdown",
        label: "Next segment (while typing, with Alt)",
        group: "Finding the way",
        repeat: true,
        run: () => tape.go(1),
      },
      {
        keys: "arrowup",
        label: "Previous segment (while typing, with Alt)",
        group: "Finding the way",
        repeat: true,
        run: () => tape.go(-1),
      },
      { keys: "alt+arrowdown", inFields: true, repeat: true, run: () => tape.go(1) },
      { keys: "alt+arrowup", inFields: true, repeat: true, run: () => tape.go(-1) },
      {
        keys: "enter",
        label: "Type; when done, go on and play the next segment",
        group: "Finding the way",
        run: () => tape.enter(),
      },
      ...(tape.layers.areUsed
        ? ([1, -1] as const).flatMap((step) => {
            const keys = step > 0 ? "arrowdown" : "arrowup";
            const run = () => tape.goToLayer(step);
            return [
              {
                keys: `shift+${keys}`,
                label: `One layer ${step > 0 ? "down" : "up"} (while typing, with Alt and Shift)`,
                group: "Finding the way",
                repeat: true,
                run,
              },
              { keys: `alt+shift+${keys}`, inFields: true, repeat: true, run },
            ];
          })
        : []),
      {
        keys: "shift+f",
        label: "Zoom to the selection",
        group: "View",
        run: () => tape.showSelection(),
      },
      {
        keys: "mod+a",
        label: "Select all",
        group: "View",
        run: () => tape.selectAll(),
      },
    ],
    tape.isMarked,
  );

  useShortcuts(
    [
      ...both("a", "Start a segment at the playhead", marking, () => tape.begin()),
      ...both("d", "End it at the playhead", marking, () => tape.end()),
      ...both("h", "Label the sound at the playhead", marking, () => tape.labelHere()),
      ...both("w", "Correct the word you just heard; Enter goes on", marking, () => tape.correct()),
      ...(numbered ? both("n", "The next speaker", marking, nextSpeaker) : []),
      ...both("s", "Split at the playhead", marking, () => tape.split()),
      {
        keys: "alt+enter",
        label: "Split at the text cursor",
        group: marking,
        inFields: true,
        run: () => tape.splitAtCursor(),
      },
      ...both("j", "Join with the next segment of its class", marking, () => tape.join()),
      ...both("shift+a", "Move the start to the playhead", marking, () => tape.moveEdge("start")),
      ...both("shift+d", "Move the end to the playhead", marking, () => tape.moveEdge("end")),
      ...edge("z", `Start ${little} earlier, with Shift ${much}`, "start", -10),
      ...edge("x", `Start ${little} later, with Shift ${much}`, "start", 10),
      ...edge("v", `End ${little} earlier, with Shift ${much}`, "end", -10),
      ...edge("b", `End ${little} later, with Shift ${much}`, "end", 10),
      ...(tape.hasBoxes
        ? [
            ...both("u", "Highest frequency up", marking, () => tape.nudgeBand("high", 2), true),
            ...both("y", "Highest frequency down", marking, () => tape.nudgeBand("high", -2), true),
            ...both(
              "shift+u",
              "Lowest frequency up",
              marking,
              () => tape.nudgeBand("low", 2),
              true,
            ),
            ...both(
              "shift+y",
              "Lowest frequency down",
              marking,
              () => tape.nudgeBand("low", -2),
              true,
            ),
          ]
        : []),
      {
        keys: "m",
        label: "Snap to sounds and other edges",
        group: marking,
        run: () => tape.set({ snap: !tape.state.snap }),
      },
      ...unlisted.flatMap(({ id, digit }) =>
        digit
          ? [
              { keys: digit, run: () => session.pickClass(id) },
              { keys: `hold+${digit}`, inFields: true, run: () => session.pickClass(id) },
            ]
          : [],
      ),
      ...rows.flatMap(({ item, digit }) =>
        digit
          ? { keys: `hold+${digit}`, inFields: true, run: () => session.pickClass(item.id) }
          : [],
      ),
    ],
    !readOnly && tape.isMarked && !parts,
  );
  // Without a selection, Shift and a digit open a group of classes.
  const voices = rows.filter((r) => r.digit && !r.group);
  const naming = tape.hasVoices ? voices : [];
  useShortcuts(
    naming.flatMap(({ item, digit }, i) =>
      [`shift+${digit}`, `hold+shift+${digit}`].map(
        (keys, k): Shortcut => ({
          keys,
          label: i || k ? undefined : `${SAME_VOICE}: Shift and the digit of a speaker`,
          group: marking,
          inFields: k > 0,
          when: () => session.state.selected.size > 0,
          run: () => {
            const [segment] = tape.selected;
            if (segment) tape.nameVoice(segment, item.id);
          },
        }),
      ),
    ),
    !readOnly && tape.isMarked && !parts,
    true,
  );
  // With a box selected, these keys are about its frequencies.
  const unlessBox = (shortcuts: Shortcut[]) =>
    shortcuts.map((s) => ({ ...s, when: () => !tape.selected.some((segment) => segment.band) }));
  useShortcuts(
    unlessBox(
      both("u", "Next word a model was unsure of", "Finding the way", () => tape.nextUnsure()),
    ),
    tape.isMarked && !tape.onlyBoxes && !parts,
  );
  useShortcuts(
    unlessBox([
      ...both("y", "Make its words, or its sounds, from the text", marking, () => tape.makeLower()),
      ...both("i", "Signs of the IPA", marking, () => tape.set({ signs: tape.state.signs + 1 })),
    ]),
    !readOnly && tape.isMarked && tape.layers.areUsed && !parts,
  );
  useShortcuts(
    [
      ...(parts
        ? []
        : both("g", "Next sound without a label", "Finding the way", () => tape.goToUnlabeled())),
      { keys: ["delete", "backspace"], label: "Delete", group: marking, run: () => tape.remove() },
    ],
    !readOnly && tape.isMarked,
  );
  return null;
}
