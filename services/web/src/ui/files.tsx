/** Getting files from somebody's computer: dropping files or whole folders, or choosing them. */
import { Upload } from "lucide-react";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { Spinner } from "./feedback";
import { isHidden, unpacked } from "./unpack";

/** A file and where it was, such as "night/cam-2/0001.jpg" for a dropped folder. */
export interface FoundFile {
  path: string;
  file: File;
  /** It belongs to a medical image, whose files travel together. */
  isScan?: boolean;
  /** What people know it as, when it was made here from several files. */
  title?: string;
}

/**
 * The name of an item, which is a path when it came with folders. Where there is no room for all of
 * it the folders are cut, because the pictures of one archive differ only at the end.
 */
export function ItemName({ name, className }: { name: string; className?: string }) {
  const at = name.lastIndexOf("/", name.length - 2);
  if (at < 1)
    return (
      <span title={name} className={cn("block min-w-0 truncate", className)}>
        {name}
      </span>
    );
  return (
    <span title={name} className={cn("flex min-w-0", className)}>
      <span className="min-w-4 truncate text-ink-3">{name.slice(0, at)}</span>
      <span className="max-w-[calc(100%-1rem)] shrink-0 truncate">{name.slice(at)}</span>
    </span>
  );
}

/** Everything in what was dropped, also in folders inside of folders. Hidden files are left out. */
export async function filesIn(data: DataTransfer): Promise<FoundFile[]> {
  // The list is empty after the first await, so the entries are taken out at once.
  const entries = [...data.items].map((item) => item.webkitGetAsEntry());
  const found: FoundFile[] = [];
  const walk = async (entry: FileSystemEntry): Promise<void> => {
    if (isHidden(entry.name)) return;
    if (entry.isFile) {
      const file = await new Promise<File>((done, fail) =>
        (entry as FileSystemFileEntry).file(done, fail),
      );
      found.push({ path: entry.fullPath.replace(/^\//, ""), file });
      return;
    }
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    // A reader returns at most 100 entries at a time.
    for (;;) {
      const part = await new Promise<FileSystemEntry[]>((done, fail) =>
        reader.readEntries(done, fail),
      );
      if (!part.length) return;
      await Promise.all(part.map(walk));
    }
  };
  await Promise.all(entries.map((entry) => entry && walk(entry)));
  const files = await unpacked(found);
  return files.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
}

/** Opens the system's window for choosing files, or a whole folder. */
export function chooseFiles(options: {
  /** Such as ".json,.jsonl" or "image/*". */
  accept?: string;
  multiple?: boolean;
  folder?: boolean;
  /** On a phone, opens the camera and not the library. */
  camera?: boolean;
}): Promise<FoundFile[]> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = options.accept ?? "";
    input.multiple = options.multiple ?? false;
    input.webkitdirectory = options.folder ?? false;
    if (options.camera) input.capture = "environment";
    input.onchange = () =>
      resolve(
        unpacked(
          [...(input.files ?? [])]
            .map((file) => ({ path: file.webkitRelativePath || file.name, file }))
            .filter((f) => !isHidden(f.path)),
        ),
      );
    input.oncancel = () => resolve([]);
    input.click();
  });
}

/**
 * A file that misses the place that takes it would open in this tab, and the page would be gone.
 * Places that take files stand below the window, so they are asked first.
 */
export function keepMissedFilesOut() {
  const refuse = (e: DragEvent) => {
    if (e.defaultPrevented || !e.dataTransfer?.types.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "none";
  };
  window.addEventListener("dragover", refuse);
  window.addEventListener("drop", refuse);
}

/**
 * Takes files that are dropped on its children, or anywhere in the window. While something hovers
 * over it, it says what will happen, and then that it is looking through what was dropped.
 */
export function FileDrop({
  onFiles,
  hint = "Drop to add",
  disabled = false,
  page = false,
  children,
  className,
}: {
  onFiles: (files: FoundFile[]) => unknown;
  hint?: ReactNode;
  disabled?: boolean;
  /** Takes them anywhere in the window. There can be one such place at a time. */
  page?: boolean;
  children: ReactNode;
  className?: string;
}) {
  const area = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<"over" | "reading" | null>(null);
  const take = useEffectEvent(async (data: DataTransfer) => {
    setState("reading");
    try {
      const files = await filesIn(data);
      if (files.length) await onFiles(files);
    } finally {
      setState(null);
    }
  });
  useEffect(() => {
    if (disabled) return;
    const target: EventTarget = page ? document : area.current!;
    let depth = 0; // moving over a child leaves the parent, so entering is counted
    const step = (by: number) => {
      depth = Math.max(depth + by, 0);
      setState((now) => (now === "reading" ? now : depth ? "over" : null));
    };
    const listen = (event: Event) => {
      const e = event as DragEvent;
      if (e.defaultPrevented || !e.dataTransfer?.types.includes("Files")) return;
      if (e.type === "dragleave") return step(-1);
      e.preventDefault();
      if (e.type === "dragenter") step(1);
      if (e.type !== "drop") return;
      depth = 0;
      void take(e.dataTransfer);
    };
    const kinds = ["dragenter", "dragleave", "dragover", "drop"];
    for (const kind of kinds) target.addEventListener(kind, listen);
    return () => {
      for (const kind of kinds) target.removeEventListener(kind, listen);
      setState((now) => (now === "over" ? null : now));
    };
  }, [disabled, page]);
  return (
    <div ref={area} className={cn("relative", className)}>
      {children}
      {state && (
        <div
          className={cn(
            "pointer-events-none grid animate-fade place-items-center bg-accent-soft/92 outline-2 outline-accent outline-dashed -outline-offset-8",
            page ? "fixed inset-2.5 z-50 rounded-lg" : "absolute inset-0 z-30 rounded-md",
          )}
        >
          <p
            className="flex items-center gap-2.5 px-6 font-[600] text-accent-ink text-heading"
            role={state === "reading" ? "status" : undefined}
          >
            {state === "reading" ? (
              <Spinner className="size-5" />
            ) : (
              <Upload className="size-5 shrink-0" aria-hidden />
            )}
            {state === "reading" ? "Looking at the files" : hint}
          </p>
        </div>
      )}
    </div>
  );
}
