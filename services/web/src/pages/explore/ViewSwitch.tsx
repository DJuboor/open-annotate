/** The same items as a map, as photos or cards, or as rows. */
import { Images, LayoutGrid, List, Orbit } from "lucide-react";
import { type Modality, Segmented } from "@/ui";
import { lookOf } from "./shape";

export type View = "map" | "photos" | "list";

const VIEWS = [
  { value: "map", name: "Map", icon: Orbit },
  { value: "photos", name: "Photos", icon: Images },
  { value: "list", name: "List", icon: List },
] as const;
/** What is read or listened to has cards instead of photos. */
const CARDS = { value: "photos", name: "Cards", icon: LayoutGrid } as const;

/** A map of fewer items is mostly empty, so those open first. */
const FEW = 100;

/**
 * What opens first: the items themselves where there are few, or where somebody comes with a
 * filter and wants to see those. A group that is looked at on the map needs the map.
 */
export const firstView = (items: number, isFiltered: boolean, hasGroup = false): View =>
  !hasGroup && (isFiltered || items < FEW) ? "photos" : "map";

export function ViewSwitch({
  view,
  kind,
  views = ["map", "photos", "list"],
  onChange,
}: {
  view: View;
  kind: Modality | undefined;
  views?: View[];
  onChange: (view: View) => void;
}) {
  return (
    <Segmented
      aria-label="Show as"
      value={view}
      onChange={onChange}
      options={VIEWS.map((v) => (v.value === "photos" && lookOf(kind) !== "photo" ? CARDS : v))
        .filter((v) => views.includes(v.value))
        .map(({ value, name, icon: Icon }) => ({
          value,
          title: name,
          label: (
            <>
              <Icon aria-hidden />
              <span className="sr-only">{name}</span>
            </>
          ),
        }))}
    />
  );
}
