/** Attributes that may change along a drive, such as whether a car moves. */
import type { AttributeStore } from "../panels/Attributes";
import { isTrack, type Label } from "../types";
import { attributesAtFrame } from "../video/projection";
import type { Viewer } from "./viewer";

type Player = Parameters<typeof attributesAtFrame>[0];

/**
 * The first value holds in every scan, as most things do the same all the time, and so does each
 * value of what stands still in the whole drive. After that, a value holds from its scan on.
 */
export function attributesOfDrive(viewer: Viewer, player: Player): AttributeStore {
  const along = attributesAtFrame(player);
  const isForAll = (id: string, { data, attributes }: Label) =>
    isTrack(data) &&
    ((viewer.state.whole && viewer.isStill(data)) ||
      (attributes[id] === undefined && data.keyframes.every((k) => k.attributes?.[id] == null)));
  return {
    read: along.read,
    write(label, attribute, value) {
      const { data } = label;
      if (!attribute.per_frame || !isTrack(data) || !isForAll(attribute.id, label))
        return along.write(label, attribute, value);
      const keyframes = data.keyframes.map((k) => {
        const { [attribute.id]: _, ...rest } = k.attributes ?? {};
        return {
          ...k,
          attributes: value === undefined ? rest : { ...rest, [attribute.id]: value },
        };
      });
      return { ...label, data: { ...data, keyframes } } as Label;
    },
    note: (attribute, label) =>
      attribute.per_frame && isForAll(attribute.id, label)
        ? "in every scan"
        : attribute.per_frame && isTrack(label.data)
          ? "from this scan on"
          : null,
  };
}
