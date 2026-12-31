/** What a camera saw at the time of the scan, with the boxes in it. viewer.ts draws both. */
import { ChevronDown, Maximize2, Minimize2, X } from "lucide-react";
import { useStore } from "zustand";
import { cn } from "@/lib/cn";
import { Button, IconButton, Menu } from "@/ui";
import { BACKGROUND } from "./scene";
import type { Viewer } from "./viewer";

/** Where the picture lies on the large view. It has the shape of the picture. */
export function PhotoPane({ viewer, small }: { viewer: Viewer; small: boolean }) {
  const picture = useStore(viewer.store, (s) => s.picture);
  const shown = useStore(viewer.store, (s) => s.shown);
  const { width, height } = viewer.scans.cameras.get(shown!)!;
  if (small)
    return (
      <div className="absolute inset-x-0 top-1/2 -translate-y-1/2">
        <div
          data-pane="camera"
          className="w-full"
          style={{ aspectRatio: `${width} / ${height}` }}
        />
        <CameraMenu viewer={viewer} />
      </div>
    );
  const isLarge = picture === "large";
  return (
    <div
      className={cn("absolute bottom-3 left-3 overflow-hidden", isLarge ? "w-[62%]" : "w-[30%]")}
      style={{
        aspectRatio: `${width} / ${height}`,
        maxWidth: `calc((100cqh - 5rem) * ${width / height})`,
      }}
    >
      <div data-pane="camera" className="size-full" />
      {/* The picture is drawn with square corners behind this. The shadow covers them. */}
      <div
        className="pointer-events-none absolute inset-0 rounded-md border border-white/25"
        style={{ boxShadow: `0 0 0 1rem ${BACKGROUND}` }}
      />
      <CameraMenu viewer={viewer} />
      <div className="absolute top-1.5 right-1.5 flex rounded-sm bg-raised p-0.5 shadow-pop">
        <IconButton
          icon={isLarge ? Minimize2 : Maximize2}
          label={isLarge ? "Smaller picture" : "Larger picture"}
          size="xs"
          onClick={() => viewer.setPicture({ picture: isLarge ? "small" : "large" })}
        />
        <IconButton
          icon={X}
          label="Hide the picture"
          keys="p"
          size="xs"
          onClick={() => viewer.setPicture({ picture: "off" })}
        />
      </div>
    </div>
  );
}

/** Which of several cameras this is, and the others to look through. */
function CameraMenu({ viewer }: { viewer: Viewer }) {
  const chosen = useStore(viewer.store, (s) => s.camera);
  const shown = useStore(viewer.store, (s) => s.shown);
  const cameras = [...viewer.scans.cameras.keys()];
  if (cameras.length < 2) return null;
  return (
    <div className="absolute top-1.5 left-1.5 max-w-[calc(100%-5.25rem)] rounded-sm bg-raised p-0.5 shadow-pop">
      <Menu
        align="start"
        trigger={
          <Button variant="ghost" size="xs" className="max-w-full">
            <span className="sr-only">Camera</span>
            <span className="truncate">{shown}</span>
            <ChevronDown aria-hidden />
          </Button>
        }
        items={[
          {
            label: "Follow the box and the pointer",
            checked: chosen === null,
            onSelect: () => viewer.setPicture({ camera: null }),
          },
          "line",
          ...cameras.map((name) => ({
            label: name,
            checked: name === chosen,
            onSelect: () => viewer.setPicture({ camera: name }),
          })),
        ]}
      />
    </div>
  );
}
