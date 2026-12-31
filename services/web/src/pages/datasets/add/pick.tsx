/** Choosing files from a computer or a phone, in the words of the device. */
import { Camera, File as FileIcon, FolderUp, Images, Upload } from "lucide-react";
import { useMedia } from "@/lib/media";
import { Button, chooseFiles, type FoundFile } from "@/ui";

/** A camera calls every photo image.jpg, and a second one of that name would replace the first. */
export function named(files: FoundFile[], now = new Date()): FoundFile[] {
  const stamp = new Date(now.getTime() - now.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 19)
    .replace("T", " ")
    .replaceAll(":", "-");
  return files.map(({ path, file }, i) => ({
    path: `${stamp}${i ? ` ${i + 1}` : ""}${path.match(/\.\w+$/)?.[0] ?? ".jpg"}`,
    file,
  }));
}

export function FileButtons({
  onFiles,
  primary = true,
  className,
}: {
  onFiles: (files: FoundFile[]) => void;
  /** Whether this is what the page is about. */
  primary?: boolean;
  className?: string;
}) {
  const isTouch = useMedia("(pointer: coarse)");
  const give = (files: FoundFile[]) => files.length > 0 && onFiles(files);
  const main = primary ? "primary" : "secondary";
  if (isTouch) {
    return (
      <div className={className}>
        <Button
          variant={main}
          size="lg"
          icon={Camera}
          onClick={async () => give(named(await chooseFiles({ accept: "image/*", camera: true })))}
        >
          Take photos
        </Button>
        <Button
          size="lg"
          icon={Images}
          onClick={async () =>
            give(await chooseFiles({ accept: "image/*,video/*", multiple: true }))
          }
        >
          Photo library
        </Button>
        <Button
          size="lg"
          icon={FileIcon}
          onClick={async () => give(await chooseFiles({ multiple: true }))}
        >
          Files
        </Button>
      </div>
    );
  }
  return (
    <div className={className}>
      <Button
        variant={main}
        icon={Upload}
        onClick={async () => give(await chooseFiles({ multiple: true }))}
      >
        Choose files
      </Button>
      <Button icon={FolderUp} onClick={async () => give(await chooseFiles({ folder: true }))}>
        Choose a folder
      </Button>
    </div>
  );
}
