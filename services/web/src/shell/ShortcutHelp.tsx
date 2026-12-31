import { create } from "zustand";
import { type Place, placeOf, useActiveShortcuts, useShortcuts } from "@/lib/shortcuts";
import { Dialog, Kbd } from "@/ui";

const useHelp = create<{ open: boolean; place: Place }>()(() => ({ open: false, place: "page" }));
export const showShortcuts = (): void => useHelp.setState({ open: true, place: "page" });

/** What the browser and the parts of the kit do by themselves. */
const CLOSE = { keys: "escape", label: "Close" };
const OF_ITSELF: Partial<Record<Place, { keys: string; label: string }[]>> = {
  sheet: [CLOSE],
  dialog: [CLOSE, { keys: "tab", label: "Next field or button" }],
};

/** Every shortcut that works where the focus is. Opens and closes with "?". */
export function ShortcutHelp() {
  const { open, place } = useHelp();
  const active = useActiveShortcuts(place);
  const own = OF_ITSELF[place] ?? [];
  useShortcuts([
    {
      keys: "?",
      label: "Show shortcuts",
      anywhere: true,
      run: () =>
        useHelp.setState(
          open ? { open: false } : { open: true, place: placeOf(document.activeElement) },
        ),
    },
  ]);
  const groups = own.length ? [...active, ["This window", own] as const] : active;
  return (
    <Dialog
      open={open}
      onOpenChange={(open) => useHelp.setState({ open })}
      title="Keyboard shortcuts"
      size="lg"
    >
      <div className="gap-10 pb-4 sm:columns-2">
        {groups.map(([group, shortcuts]) => (
          <section key={group} className="mb-6 break-inside-avoid">
            <h3 className="mb-1.5 font-medium text-ink-3 text-small">{group}</h3>
            <dl className="divide-y divide-line">
              {shortcuts.map((s) => (
                <div
                  key={s.label}
                  className="flex items-center justify-between gap-4 py-1.5 text-small"
                >
                  <dt>{s.label}</dt>
                  <dd className="flex items-center gap-1.5">
                    {[s.keys].flat().map((keys, i) => (
                      <span key={keys} className="flex items-center gap-1.5">
                        {i > 0 && <span className="text-caption text-ink-3">or</span>}
                        <Kbd keys={keys} />
                      </span>
                    ))}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </Dialog>
  );
}
