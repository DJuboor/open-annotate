import { Info as Sign } from "lucide-react";
import { Tooltip as RadixTooltip } from "radix-ui";
import { type ReactNode, useRef, useState } from "react";
import { cn } from "@/lib/cn";

/**
 * A tiny sign after a name. It explains the name in a sentence to whoever points at it, reaches it
 * with Tab or taps it. Everybody else sees only the name.
 */
export function Info({ children, className }: { children: ReactNode; className?: string }) {
  const [open, setOpen] = useState(false);
  const wasOpen = useRef(false);
  if (!children) return null;
  return (
    <RadixTooltip.Provider delayDuration={80}>
      <RadixTooltip.Root open={open} onOpenChange={setOpen}>
        <RadixTooltip.Trigger
          type="button"
          aria-label="What is this?"
          onPointerDown={(e) => {
            wasOpen.current = open && e.pointerType !== "mouse";
          }}
          onKeyDown={() => {
            wasOpen.current = open;
          }}
          onClick={(e) => {
            e.preventDefault(); // a press would only close it, and a finger cannot hover
            setOpen(!wasOpen.current);
          }}
          className={cn(
            "relative inline-grid size-4.5 shrink-0 cursor-help place-items-center rounded-full align-middle text-ink-4 transition-colors hover:text-ink-2 data-[state=delayed-open]:text-ink-2 data-[state=instant-open]:text-ink-2",
            "after:absolute after:-inset-3 pointer-fine:after:hidden", // room for a finger
            className,
          )}
        >
          <Sign className="size-3.5" aria-hidden />
        </RadixTooltip.Trigger>
        <RadixTooltip.Portal>
          <RadixTooltip.Content
            side="top"
            sideOffset={6}
            collisionPadding={8}
            className="z-80 max-w-72 animate-fade text-pretty rounded-[9px] bg-ink px-3 py-2 font-[520] text-canvas text-caption"
          >
            {children}
          </RadixTooltip.Content>
        </RadixTooltip.Portal>
      </RadixTooltip.Root>
    </RadixTooltip.Provider>
  );
}
