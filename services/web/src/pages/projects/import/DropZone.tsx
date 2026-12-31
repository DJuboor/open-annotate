import type { ReactNode } from "react";
import { Button, chooseFiles, FileDrop, type FoundFile } from "@/ui";

/** Where files go in: dropped, chosen, or as a folder. */
export function DropZone({
  title,
  children,
  onFiles,
}: {
  title: string;
  children: ReactNode;
  onFiles: (files: FoundFile[]) => void;
}) {
  const choose = async (folder: boolean) => {
    const files = await chooseFiles({ multiple: true, folder });
    if (files.length) onFiles(files);
  };
  return (
    <FileDrop page onFiles={onFiles} hint="Drop to look inside" className="mt-8">
      <div className="rounded-lg border-2 border-line-2 border-dashed px-5 py-9 text-center">
        <h2 className="font-[620] text-heading">{title}</h2>
        <div className="mx-auto mt-1 max-w-[52ch] text-pretty text-body text-ink-2">{children}</div>
        <div className="mt-5 flex justify-center gap-2 max-sm:flex-col">
          <Button variant="primary" onClick={() => void choose(false)}>
            Choose files
          </Button>
          <Button onClick={() => void choose(true)}>Choose a folder</Button>
        </div>
      </div>
    </FileDrop>
  );
}
