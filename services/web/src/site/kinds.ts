/** What people can try on the site: one kind of work in each tab. */
export interface Kind {
  id: string;
  /** The file in samples/. */
  sample: string;
  tab: string;
  /** What to do with its first item, on a computer and with a finger. */
  first: string;
  touch?: string;
  /** The file format that shows beside the editor, and which part of it. */
  format: string;
  part: string;
}

export const KINDS = [
  {
    id: "outline",
    sample: "street",
    tab: "Outline an image",
    first: "Click something in the photo. Enter keeps the outline.",
    touch: "Tap something in the photo, then the next one.",
    format: "COCO",
    part: "annotations in instances.json",
  },
  {
    id: "compare",
    sample: "assistant-pairs",
    tab: "Compare two answers",
    first: "One of them turned 45 minutes into 0.45 hours. Which would you send?",
    format: "TRL preference",
    part: "a row for DPO and reward models",
  },
  {
    id: "rubric",
    sample: "rubric",
    tab: "Grade with a rubric",
    first: "Say yes or no to each criterion. The score follows.",
    format: "Rubric grades",
    part: "a row with every criterion",
  },
  {
    id: "agent",
    sample: "agent-traces",
    tab: "Check an agent",
    first: "The agent did something it should have asked about. Find the step.",
    format: "OpenAnnotate JSON Lines",
    part: "labels in labels.jsonl",
  },
  {
    id: "text",
    sample: "news",
    tab: "Mark names",
    first: "Choose a class with its number, then select words.",
    touch: "Choose a class, then select words.",
    format: "NER JSON Lines",
    part: "entities in train.jsonl",
  },
  {
    id: "invoice",
    sample: "invoices",
    tab: "Read an invoice",
    first: "A model suggested the dashed fields. Check them, and add what it missed.",
    format: "OpenAnnotate JSON Lines",
    part: "labels in labels.jsonl",
  },
  {
    id: "video",
    sample: "crossing",
    tab: "Follow in a video",
    first: "Draw a box around a ship. It is followed through the video.",
    format: "MOT Challenge",
    part: "a line for each frame in gt.txt",
  },
  {
    id: "voice",
    sample: "voices",
    tab: "Transcribe a voice",
    first: "Space plays. Two of the suggested turns are wrong: find them.",
    touch: "Press play. Two of the suggested turns are wrong: find them.",
    format: "WebVTT",
    part: "captions with speakers",
  },
  {
    id: "beat",
    sample: "heartbeats",
    tab: "Mark a heartbeat",
    first:
      "Click the top of the wide beat, then press Shift+J. It finds the other 40 that cardiologists marked.",
    touch:
      "Tap the top of the wide beat, then Find the rest. It finds the other 40 that cardiologists marked.",
    format: "Event table",
    part: "rows in events.csv",
  },
  {
    id: "organ",
    sample: "organs",
    tab: "Outline an organ",
    first: "Press P and draw around the liver, then A to follow it through the slices.",
    touch: "Draw around the liver. The three dots below follow it through the slices.",
    format: "NIfTI",
    part: "numbers of the voxels, in dataset.json",
  },
  {
    id: "cloud",
    sample: "lidar",
    tab: "Box a car in 3D",
    first: "Click a car to put a box on it. Drag to look around.",
    touch: "Tap a car to put a box on it. Two fingers look around.",
    format: "KITTI",
    part: "a line for each box",
  },
] as const satisfies readonly Kind[];

export type KindId = (typeof KINDS)[number]["id"];

/** What the page tells the demo, which runs in a frame of its own. */
export type ToDemo = { show: KindId } | { file: File } | { near: true };

/** One label as it is exported. */
export interface Row {
  id: string;
  text: string;
  color: string | null;
  /** What a click would write, or what waits for Enter. */
  draft?: true;
}
/** What the demo tells the page. */
export type FromDemo =
  | { ready: true }
  | { seen: true }
  | { escape: true }
  | { kind: KindId; rows: Row[]; latest: string | null; own: string | null; isFirst: boolean }
  | { model: { phase: string; progress: number; quick: boolean } }
  | { problem: string };
