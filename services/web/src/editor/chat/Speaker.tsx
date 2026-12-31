/** Who says something. In a run of several agents each one keeps a color, so turns are easy to follow. */
import { cn } from "@/lib/cn";
import { type Message, speakerOf } from "./content";
import { useChat } from "./context";

/** Far from the colors that mean something in the app: aqua, pink, and the red of a mistake. */
const HUES = [255, 70, 145, 300, 110, 45, 275, 90, 130];

export function Speaker({ message, className }: { message: Message; className?: string }) {
  const { names } = useChat();
  const at = message.name ? names.indexOf(message.name) : -1;
  return (
    <span className={cn("inline-flex min-w-0 max-w-full items-center gap-1.5", className)}>
      {at >= 0 && names.length > 1 && (
        <span
          aria-hidden
          className="size-2 shrink-0 rounded-full"
          style={{ background: `oklch(0.64 0.13 ${HUES[at % HUES.length]})` }}
        />
      )}
      <span className="truncate">{speakerOf(message)}</span>
    </span>
  );
}
