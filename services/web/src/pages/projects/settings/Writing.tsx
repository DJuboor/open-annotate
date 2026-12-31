/** Writing instructions as Markdown, with buttons for those who do not know it, and how it looks. */
import { Bold, FilePlus, Heading, Link as LinkIcon, List } from "lucide-react";
import { type ClipboardEvent, type KeyboardEvent, useRef, useState } from "react";
import { keepPicture, pictureIn } from "@/api/pictures";
import { cn } from "@/lib/cn";
import { DOCKED, useMedia } from "@/lib/media";
import { useProject } from "@/shell/project";
import {
  Button,
  chooseFiles,
  FileDrop,
  IconButton,
  Markdown,
  Segmented,
  Textarea,
  toastError,
} from "@/ui";

/** What a button does: puts something around the selection, or at the start of its lines. */
interface Mark {
  name: string;
  icon: typeof Bold;
  keys?: string;
  around?: [before: string, after: string];
  lines?: string;
  /** Stands there and is selected when nothing was. */
  empty: string;
}

const MARKS: Mark[] = [
  { name: "Heading", icon: Heading, lines: "## ", empty: "Heading" },
  { name: "Bold", icon: Bold, keys: "mod+b", around: ["**", "**"], empty: "bold" },
  { name: "List", icon: List, lines: "- ", empty: "one thing" },
  { name: "Link", icon: LinkIcon, keys: "mod+k", around: ["[", "](https://)"], empty: "a guide" },
];
const SHOWS = "Right: what it shows";

function put(area: HTMLTextAreaElement, { around, lines, empty }: Mark): void {
  const { value } = area;
  const chosen = value.slice(area.selectionStart, area.selectionEnd) || empty;
  const start = lines ? value.lastIndexOf("\n", area.selectionStart - 1) + 1 : area.selectionStart;
  const text = lines
    ? (value.slice(start, area.selectionEnd) || empty).replace(/^/gm, lines)
    : `${around![0]}${chosen}${around![1]}`;
  area.focus();
  area.setSelectionRange(start, area.selectionEnd);
  // The one way to change a field that undo knows of.
  document.execCommand("insertText", false, text);
  // The address is what is typed next, or else the words.
  const at = text.indexOf("https://");
  const from = start + (at < 0 ? text.indexOf(chosen) : at);
  const length = at < 0 ? chosen.length : "https://".length;
  if (from >= start) area.setSelectionRange(from, from + length);
}

/** Puts something at a place of the text, in a paragraph of its own. Returns where it starts. */
function putApart(area: HTMLTextAreaElement, at: number, text: string): number {
  const before = area.value.slice(0, at);
  const beside = text.startsWith("![") && /\n!\[.*\]\(\S*\) ?$/.test(`\n${before}`);
  const apart = beside ? "\n" : before && !/\n\n$/.test(before) ? "\n\n" : "";
  const after = /^(\n\n|$)/.test(area.value.slice(at)) ? "" : "\n\n";
  area.focus();
  area.setSelectionRange(before.length, before.length);
  document.execCommand("insertText", false, `${apart}${text}${after}`);
  return before.length + apart.length;
}

const isText = (file: File) => /\.(md|txt)$/i.test(file.name);

export function Writing({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const { id } = useProject();
  const [isSending, setIsSending] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  /** Until somebody puts the cursor into the text, pictures belong at its end. */
  const hasCursor = useRef(false);
  const isDocked = useMedia(DOCKED);
  const [view, setView] = useState<"write" | "preview">("write");
  const writes = !isDocked || view === "write";
  const act = (mark: Mark) => {
    const area = box.current?.querySelector("textarea");
    if (area) put(area, mark);
  };
  const add = async (files: File[]) => {
    setIsSending(true);
    try {
      const texts = await Promise.all(files.filter(isText).map((file) => file.text()));
      const urls = await Promise.all(
        files.filter((file) => !isText(file)).map((file) => keepPicture(id, file)),
      );
      const area = box.current?.querySelector("textarea");
      if (!area) return;
      const cursor = () => (hasCursor.current ? area.selectionEnd : area.value.length);
      const written = texts.map((text) => text.replace(/\r\n?/g, "\n").trim()).filter(Boolean);
      if (written.length) putApart(area, cursor(), written.join("\n\n"));
      if (urls.length) {
        const pictures = urls.map((url) => pictureIn(url, SHOWS)).join("\n");
        const from = putApart(area, cursor(), pictures) + "![".length;
        area.setSelectionRange(from, from + SHOWS.length); // what they show is typed next
      }
    } catch (error) {
      toastError(error);
    } finally {
      setIsSending(false);
    }
  };
  /** A screenshot. What is copied from a text brings a picture of itself, which nobody wants. */
  const onPaste = (e: ClipboardEvent) => {
    const files = [...e.clipboardData.files];
    if (!files.length || e.clipboardData.types.includes("text/plain")) return;
    e.preventDefault();
    void add(files);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const mark = MARKS.find((m) => m.keys === `mod+${e.key.toLowerCase()}`);
    if (!mark || !(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
    e.preventDefault();
    e.stopPropagation();
    act(mark);
  };
  return (
    <section>
      <div className="flex min-h-10 items-center gap-1">
        <h3 className="mr-auto font-[560] text-small">Instructions</h3>
        {writes &&
          MARKS.map((m) => (
            <IconButton
              key={m.name}
              icon={m.icon}
              label={m.name}
              keys={m.keys}
              onClick={() => act(m)}
            />
          ))}
        {writes && (
          <Button
            variant="ghost"
            size="sm"
            icon={FilePlus}
            loading={isSending}
            onClick={async () => {
              const files = await chooseFiles({ accept: "image/*,.md,.txt", multiple: true });
              if (files.length) await add(files.map((f) => f.file));
            }}
          >
            Add files
          </Button>
        )}
      </div>
      {isDocked && (
        <Segmented
          aria-label="Write or preview"
          size="sm"
          className="mb-3"
          value={view}
          onChange={setView}
          options={[
            { value: "write", label: "Write" },
            { value: "preview", label: "Preview" },
          ]}
        />
      )}
      <div className="grid gap-x-8 lg:grid-cols-2">
        {writes && (
          <div ref={box}>
            <FileDrop
              hint="Drop to put it into the instructions"
              onFiles={(files) => void add(files.map((f) => f.file))}
            >
              <Textarea
                aria-label="Instructions"
                rows={18}
                className="max-h-none min-h-96 text-reading leading-relaxed"
                placeholder="What to mark, what to leave out, and what to do when it is not clear. Examples help most: paste or drop pictures here. A text you have as .md or .txt can be dropped too."
                value={value}
                onFocus={() => {
                  hasCursor.current = true;
                }}
                onKeyDown={onKeyDown}
                onPaste={onPaste}
                onChange={(e) => onChange(e.target.value)}
              />
            </FileDrop>
          </div>
        )}
        {(!isDocked || view === "preview") && (
          <div className={cn("min-w-0 py-3", !isDocked && "max-lg:mt-4 lg:pr-2")}>
            {value.trim() ? (
              <Markdown className="text-reading">{value}</Markdown>
            ) : (
              <p className="text-body text-ink-3">
                Everybody who labels sees the instructions on the overview and in the editor. They
                appear here while you write.
              </p>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
