/**
 * Correcting tracks with a keyframe in almost every frame, as trackers write them. Moving a box
 * there changes one frame, and its neighbors stay where they were wrong. So the editor remembers
 * what was corrected, and offers to move the frames around it along.
 */
import { createStore, type StoreApi } from "zustand/vanilla";
import type { EditorSession } from "../session";
import type { Label, Track } from "../types";
import { asTrack, type Here } from "./acts";
import type { Playback } from "./player";
import { type Correction, correctionIn, isDrawn, movedAround, shapeAt, thinned } from "./tracks";

interface Corrected extends Correction {
  id: string;
  /** The track right after it. Anything that changes it again ends the offer. */
  data: Track;
}

interface Corrections {
  offer: StoreApi<{ last: Corrected | null }>;
  /** The frames that somebody corrected, by track. They stay where they are now. */
  kept: Map<string, Set<number>>;
}

const all = new WeakMap<EditorSession, Corrections>();
export function correctionsOf(session: EditorSession): Corrections {
  let found = all.get(session);
  if (!found) {
    found = { offer: createStore(() => ({ last: null as Corrected | null })), kept: new Map() };
    all.set(session, found);
  }
  return found;
}

/** Notices when somebody moves the box of one frame. Returns how to stop that. */
export function watchCorrections(session: EditorSession, player: Playback): () => void {
  const { offer, kept } = correctionsOf(session);
  // Undo and redo bring back a label that was there before.
  const known = new WeakSet<Label>(session.state.labels.values());
  return session.store.subscribe(({ labels, selected }, was) => {
    if (labels === was.labels || session.goingOn) return;
    const { last } = offer.getState();
    if (last && labels.get(last.id)?.data !== last.data) offer.setState({ last: null });
    const [id, more] = selected;
    const [now, before] = [asTrack(labels.get(id ?? "")), asTrack(was.labels.get(id ?? ""))];
    if (!id || more || !now || !before || now === before || known.has(now as Label)) return;
    known.add(now as Label);
    const found = correctionIn(player.open(before.data), player.open(now.data));
    if (!found) return;
    // A second drag in the same frame goes on with the first one.
    const again = last?.id === id && last.frame === found.frame && last.data === before.data;
    kept.set(id, (kept.get(id) ?? new Set()).add(found.frame));
    offer.setState({
      last: { ...found, from: again ? last.from : found.from, id, data: now.data },
    });
  });
}

/** The track with the frames around the last correction moved too, or null when nothing would. */
export function stretched({ session, player, tracks, frame }: Here): Track | null {
  const { offer, kept } = correctionsOf(session);
  const { last } = offer.getState();
  const [track, more] = tracks;
  if (!last || !track || more || last.id !== track.id || last.frame !== frame) return null;
  if (session.state.labels.get(last.id)?.data !== last.data) return null;
  return movedAround(track.data, last, Math.round(player.fps), kept.get(last.id));
}

/** How far a box may be from where it was when keyframes are cleared: a hundredth of its size. */
function allowed(track: Track, frame: number): number {
  const shape = shapeAt(track, frame) ?? track.keyframes[0]!.shape;
  if ("center" in shape) return 0.05; // meters
  return "w" in shape ? Math.max(1, Math.max(shape.w, shape.h) / 100) : 1;
}

/** The track without the keyframes that the others make up for. */
export function cleared({ session, frame }: Here, track: { id: string; data: Track }) {
  const kept = new Set(correctionsOf(session).kept.get(track.id));
  // What a person drew between what was followed is not to be worked out.
  const { keyframes } = track.data;
  if (!keyframes.every(isDrawn)) for (const k of keyframes.filter(isDrawn)) kept.add(k.frame);
  const off = allowed(track.data, frame);
  const data = thinned(track.data, off, kept);
  return data && { data, off };
}
