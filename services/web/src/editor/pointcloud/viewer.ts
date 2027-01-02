/**
 * Joins the labels of a session with the scan: what is drawn where, what is under the pointer,
 * and everything people can do with boxes. Panels and shortcuts call its methods; gestures.ts
 * turns the mouse into them.
 */
import { createStore } from "zustand/vanilla";
import { confirm } from "@/ui";
import { say } from "../say";
import type { EditorSession, EditorState } from "../session";
import {
  isSuggestion,
  isTrack,
  type Label,
  type ObjectClass,
  type Payloads,
  type Track,
} from "../types";
import { framesOf } from "../video/acts";
import * as t from "../video/tracks";
import { type Cloud, cloudOf, countInside, pointsNear, runsNear } from "./cloud";
import {
  add,
  type Box,
  carried,
  entry,
  fromData,
  inverse,
  joined,
  moved,
  type Pose,
  placed,
  placeIn,
  pointOf,
  pushed,
  STILL,
  shifted,
  toData,
  turned,
  turnedBy,
  type Vec,
  within,
} from "./cuboid";
import { boundsOf, cameraLens, type Lens, type Pane, type Rect, type Side } from "./eye";
import { facing, fitObject, GROUND_NOISE, groundNear, type Hints, raised, refit } from "./fit";
import { follow, neededFrames } from "./follow";
import { Gestures } from "./gestures";
import { gridLines, paint } from "./paint";
import type { ScanPlayer } from "./playing";
import type { Scans } from "./scans";
import { coloringsOf, type PointLook, usualRange } from "./scene";
import { Stage } from "./stage";

export type ToolName = "select" | "box";

export interface ViewerState {
  tool: ToolName;
  /** How to begin a box with the tool in hand, or how to go on with the one that is half drawn. */
  hint: string;
  /** A box is half drawn. */
  drawing: boolean;
  /** Seen straight from above instead of in perspective. */
  flat: boolean;
  points: PointLook;
  /** Names on every box, not only on what is selected. */
  names: boolean;
  /** Labels are out of the way for a moment. */
  peeking: boolean;
  /** The browser took the graphics card away and has not given it back yet. */
  lost: boolean;
  /** People work with their fingers. */
  touch: boolean;
  /** How many scans before and after this one are drawn as well. */
  others: number;
  /** All scans of the drive at once, in the world, in place of one of them. */
  whole: boolean;
  /** People wait for the whole drive. */
  adding: boolean;
  /** In the whole drive, points of things that moved are left out. */
  hidesMoved: boolean;
  /** How large the picture of the camera is. */
  picture: "off" | "small" | "large";
  /** The camera that somebody chose. Otherwise one that sees the selected box or the pointer. */
  camera: string | null;
  /** The camera whose picture is shown. */
  shown: string | null;
  /** How many pixels of the work the bar below it covers, where much is asked about a box. */
  covered: number;
  /** The scan that somebody is waiting for while an object is followed. */
  following: number | null;
}

/** What a camera saw at the time of the scan. */
export interface Shot {
  readonly name: string;
  readonly image: ImageBitmap;
  /** It belongs to this scan, and not to one before it. */
  readonly frame: number;
}

/** A label as it is drawn. */
export interface Mark {
  readonly id: string;
  readonly box: Box;
  readonly color: string;
  readonly name: string;
  readonly look: "solid" | "dashed" | "ghost";
  readonly label?: Label;
}

/** A box somebody is drawing on the ground: first its length, then its width. */
export interface Sketch {
  readonly from: Vec;
  readonly to: Vec;
  /** How far it reaches to the left of the line, negative to the right. */
  readonly width: number | null;
}

type Copied = Pick<Label, "class_id" | "attributes"> & { box: Box };
/** What was copied. It outlives the task, so boxes can be pasted into the next one. */
let clipboard: Copied[] = [];

const LOOK = "oa-pointcloud";
const KNOWN = "oa-last-cuboids";
const USUAL_HEIGHT = 1.5;
const MOST_FOLLOWED = 150; // scans at once
const MOST_GATHERED = 12; // scans whose points are used to fit a box
const MOVES = 1; // meters that a thing has to go to count as moving, as boxes are never exact
const AROUND = 0.2; // meters around a thing that moved where points are its own as well
type Cuboid = Payloads["cuboid"];
const BAD = { tone: "bad" } as const;

export class Viewer {
  readonly store;
  readonly stage: Stage;
  /** The place of the scanner in its scan. null in maps, where that means nothing. */
  private readonly middle: Vec | null;
  /** The height of the ground in the middle of the scene, where the grid lies. */
  readonly level: number;
  readonly grid;
  marks: readonly Mark[] = [];
  sketch: Sketch | null = null;
  /** Boxes that are being changed right now, before the session knows. */
  edits: ReadonlyMap<string, Box> = new Map();
  /** The side views stand still around this box while it is being changed. */
  frozen: Box | null = null;
  /** What is shown: the scan, or the whole drive. */
  cloud: Cloud;
  /** The scan that people are at, also while they see the whole drive. */
  scan: Cloud;
  frame: number;
  shot: Shot | null = null;
  /** The place in the scan under the pointer, and the view it is in. Others show it as well. */
  spot: { at: Vec; pane: Pane } | null = null;
  /** The part of the picture that was shown when somebody clicked in it. */
  private held: Rect | null = null;

  private readonly classes: ReadonlyMap<string, ObjectClass>;
  /** Boxes and numbers of points in them, for the scan that is shown. */
  private made = new WeakMap<Label, Box | null>();
  /** How far things went from the scan to its picture, for the camera that is shown. */
  private drifts = new WeakMap<Label, { by: Vec; turn: number } | null>();
  /** Tracks of things that stand still, and the points that the others left behind. */
  private readonly still = new WeakMap<object, boolean>();
  private readonly trails = new WeakMap<object, number[]>();
  private gone: readonly object[] = [];
  private counted = new WeakMap<Label, number>();
  private chase: AbortController | null = null;
  private readonly gestures: Gestures;
  private readonly stop = new AbortController();
  private readonly unsubscribe: () => void;
  /**
   * @param player Goes through the scans of a drive. null when there is only one.
   * @param host Holds one element for every view, marked with data-pane.
   */
  constructor(
    readonly session: EditorSession,
    readonly scans: Scans,
    readonly player: ScanPlayer<Cloud> | null,
    readonly host: HTMLElement,
  ) {
    ({ cloud: this.cloud, frame: this.frame } = scans.first);
    this.scan = this.cloud;
    const { cloud } = this;
    const { offset, min, max } = cloud;
    const inside = [0, 1].every((i) => -offset[i]! >= min[i]! && -offset[i]! <= max[i]!);
    this.middle = inside && !offset.some(Boolean) ? [0, 0, 0] : null;
    const middle = this.middle ?? [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, 0];
    this.level = groundNear(cloud, middle[0], middle[1])(middle[0], middle[1]);
    this.grid = gridLines(cloud, this.middle ?? [0, 0, 0], this.level);
    this.classes = new Map(session.state.workspace.label_schema.classes?.map((c) => [c.id, c]));
    const kept = JSON.parse(localStorage.getItem(LOOK) ?? "{}") as Partial<
      PointLook & Pick<ViewerState, "picture">
    >;
    const color = kept.color && coloringsOf(cloud).includes(kept.color) ? kept.color : "height";
    this.store = createStore<ViewerState>()(() => ({
      tool: "select",
      hint: "",
      drawing: false,
      flat: false,
      points: { color, size: kept.size ?? 2, ...this.usualRange(color) },
      names: false,
      peeking: false,
      lost: false,
      touch: window.matchMedia?.("(pointer: coarse)").matches ?? false,
      others: 0,
      whole: false,
      adding: false,
      hidesMoved: true,
      picture: kept.picture ?? "small",
      camera: null,
      shown: [...scans.cameras.keys()][0] ?? null,
      covered: 0,
      following: null,
    }));

    this.stage = new Stage(host, cloud, this.level, this);
    this.stage.scene.setGrid(this.grid.lines);
    this.gestures = new Gestures(this, this.stop.signal);

    this.unsubscribe = session.store.subscribe(this.follow);
    session.onPickClass = (id) => {
      if (this.classes.get(id)?.kinds.includes("cuboid")) this.pickTool("box");
    };
    session.beforeUndo = () => this.gestures.cancel();
    session.beforeSubmit = () => this.askAboutEmpty();
    if (player) player.onScan = this.show;
    this.refresh();
    this.stage.start();
    void this.develop();
    const draws = !session.state.readOnly && session.stage === "annotate" && this.owner;
    this.pickTool(draws ? "box" : "select");
  }

  destroy(): void {
    this.keep();
    this.stop.abort();
    this.chase?.abort();
    this.session.beforeSubmit = null;
    if (this.player) this.player.onScan = null;
    this.unsubscribe();
    this.stage.destroy();
    this.session.onPickClass = null;
    this.session.beforeUndo = null;
  }

  get state(): ViewerState {
    return this.store.getState();
  }

  get points(): PointLook {
    return this.state.points;
  }

  /** The browser took the graphics card away, or gave it back. */
  lose(lost: boolean): void {
    this.store.setState({ lost });
  }

  paint(ctx: CanvasRenderingContext2D): void {
    paint(ctx, this);
  }

  set(part: Partial<ViewerState>): void {
    this.store.setState(part);
    if (part.peeking !== undefined) this.refresh();
    this.stage.redraw();
  }

  // --- Scans of a drive ------------------------------------------------------------------------

  private readonly show = (frame: number, cloud: Cloud): void => {
    this.gestures.cancel();
    const before = this.current;
    [this.scan, this.frame] = [cloud, frame];
    this.forget();
    if (this.state.whole) {
      this.refresh();
      return void this.develop();
    }
    this.cloud = cloud;
    const now = this.current ?? this.markOf(before?.id);
    // The view goes along with the selected object, or else with the sensor.
    const by = before && now ? add(now.box.center, before.box.center, -1) : ([0, 0, 0] as const);
    this.stage.setCloud(cloud, by);
    this.surround();
    this.refresh();
    void this.develop();
  };

  /** What was worked out for another scan, or for another view of it. */
  private forget(): void {
    [this.made, this.counted, this.drifts] = [new WeakMap(), new WeakMap(), new WeakMap()];
    this.edits = new Map();
    this.spot = null;
  }

  private markOf(id?: string): Mark | null {
    const label = id && this.session.state.labels.get(id);
    const box = label ? this.boxOf(label) : null;
    return box && { id: id!, box, color: "", name: "", look: "solid" };
  }

  /** Draws the scans around this one, as many as people asked for. */
  private surround(): void {
    const { frame, scans, cloud } = this;
    const { others, whole } = this.state;
    const wanted = whole ? [] : scans.beside(frame, others);
    const draw = () => {
      const there = wanted.flatMap(({ pose, ready }) => {
        const other = ready();
        if (!other) return [];
        // Positions are relative to an offset, which is not the same in every scan.
        const way = shifted(joined(scans.toScan(frame), pose), other.offset, cloud.offset);
        return [{ cloud: other, way, back: inverse(way) }];
      });
      this.stage.scene.setOthers(there);
      this.stage.redraw();
      return there.length === wanted.length;
    };
    if (draw()) return;
    for (const { load } of wanted)
      void load().then(
        () => frame === this.frame && others === this.state.others && !this.state.whole && draw(),
        () => {},
      );
  }

  setOthers(others: number): void {
    this.store.setState({ others });
    this.surround();
  }

  // --- The whole drive ---------------------------------------------------------------------------

  /** The place of the scanner in what is shown, when distances from it mean something. */
  get sensor(): Vec | null {
    return this.store?.getState().whole ? null : this.middle;
  }

  /** Where the scanner is drawn. */
  get scanner(): Vec | null {
    return this.state.whole
      ? add(placed(this.scans.toWorld(this.frame), [0, 0, 0]), this.cloud.offset, -1)
      : this.middle;
  }

  /** The height of the ground around what people look at. Over a whole drive it goes up and down. */
  get floor(): number {
    if (!this.state.whole) return this.level;
    const [x, y] = this.stage.eye.look.target;
    let [height, least] = [0, Infinity];
    for (let f = 0; f < this.scans.count; f++) {
      const [px, py, pz] = add(placed(this.scans.toWorld(f), [0, 0, 0]), this.cloud.offset, -1);
      const far = Math.hypot(px - x, py - y);
      if (far < least) [least, height] = [far, pz];
    }
    return this.level + height;
  }

  /** From the world to what is shown: itself, or the scan. */
  private get here(): Pose {
    return this.state.whole ? STILL : this.scans.toScan(this.frame);
  }

  /** Shows all scans at once, or one of them again. The view stays at the same place. */
  async setWhole(whole: boolean): Promise<void> {
    const { scans } = this;
    if (whole === this.state.whole || this.state.adding) return;
    if (whole && !scans.hasWhole)
      return say(
        this.session,
        "This drive is not prepared for it. A manager can choose “Prepare again” in the dataset",
      );
    this.gestures.cancel();
    this.chase?.abort();
    let cloud = this.scan;
    if (whole) {
      this.store.setState({ adding: true });
      const added = await scans.whole().catch(() => null);
      if (this.stop.signal.aborted) return;
      this.store.setState({ adding: false });
      if (!added) return say(this.session, "The drive could not be loaded. Try again", BAD);
      cloud = added;
      cloud.gone ??= new Uint8Array(cloud.count);
    }
    const before = this.cloud.offset;
    const way = whole ? scans.toWorld(this.frame) : scans.toScan(this.frame);
    this.cloud = cloud;
    this.forget();
    this.store.setState({ whole });
    this.stage.setCloud(cloud, [0, 0, 0]);
    const { look } = this.stage.eye;
    this.stage.land();
    this.stage.eye.look = {
      ...look,
      target: placed(shifted(way, before, cloud.offset), look.target),
      around: look.around + (Math.atan2(way[4]!, way[0]!) * 180) / Math.PI,
    };
    this.stage.scene.setGrid(whole ? this.path : this.grid.lines);
    this.setPoints(this.usualRange(this.points.color));
    this.surround();
    this.refresh();
    this.tell();
    void this.develop();
  }

  /** The way that the scanner went, as lines on the ground. */
  private get path(): Float32Array {
    const at = Array.from({ length: this.scans.count }, (_, f) =>
      add(placed(this.scans.toWorld(f), [0, 0, this.level]), this.cloud.offset, -1),
    );
    return Float32Array.from(at.slice(1).flatMap((to, i) => [...at[i]!, ...to]));
  }

  setHidesMoved(hidesMoved: boolean): void {
    this.store.setState({ hidesMoved });
    this.refresh();
  }

  /** Whether a track is of something that stays in its place. */
  isStill(track: Track): boolean {
    let still = this.still.get(track);
    if (still === undefined) {
      const places = this.scans
        .open(track)
        .keyframes.flatMap((k) => (k.hidden ? [] : [(k.shape as Cuboid).center]));
      const [first] = places;
      still = places.every((p) => Math.hypot(...p.map((v, i) => v - first![i]!)) < MOVES);
      this.still.set(track, still);
    }
    return still;
  }

  /** Where a track is in the world. What stands still is there all the time. */
  private inWorld(track: Track): Cuboid | null {
    const open = this.scans.open(track);
    if (!this.isStill(track)) return t.shapeAt(open, this.frame) as Cuboid | null;
    return (open.keyframes.find((k) => !k.hidden)?.shape as Cuboid | undefined) ?? null;
  }

  /** Leaves the points out that things left behind while they moved. */
  private leaveOut(): void {
    const { cloud } = this;
    if (!this.state.whole || !cloud.gone) return;
    const moving = !this.state.hidesMoved
      ? []
      : this.labels.flatMap(({ kind, data }) =>
          kind === "cuboid" && isTrack(data) && !this.isStill(data) ? [data] : [],
        );
    if (moving.length === this.gone.length && moving.every((m, i) => m === this.gone[i])) return;
    this.gone = moving;
    cloud.gone.fill(0);
    for (const track of moving) for (const i of this.trailOf(track)) cloud.gone[i] = 1;
    this.stage.scene.setGone(cloud);
  }

  /** The points of the whole drive that are of something that moved, each in its own scan. */
  private trailOf(track: Track): number[] {
    let trail = this.trails.get(track);
    if (trail) return trail;
    trail = [];
    const { positions: p, seen, offset } = this.cloud;
    const open = this.scans.open(track);
    const last = track.end_frame ?? this.scans.count - 1;
    for (let frame = t.firstFrame(track); frame <= last; frame++) {
      const shape = t.shapeAt(open, frame) as Cuboid | null;
      if (!shape) continue;
      const box = fromData(shape, offset);
      const inside = within(box, AROUND);
      const reach = Math.hypot(...box.size) / 2 + AROUND;
      for (const [start, count] of runsNear(this.cloud, box.center[0], box.center[1], reach))
        for (let i = start; i < start + count; i++)
          if (seen![i * 3] === frame && inside(p[i * 3]!, p[i * 3 + 1]!, p[i * 3 + 2]!))
            trail.push(i);
    }
    this.trails.set(track, trail);
    return trail;
  }

  /** The first and the last scan that see a place in the whole drive. */
  private seenFrom(box: Box): [first: number, last: number] {
    const { positions: p, seen, gone } = this.cloud;
    const inside = within(box);
    let [first, last] = [Infinity, -1];
    const reach = Math.hypot(...box.size) / 2;
    for (const [start, count] of runsNear(this.cloud, box.center[0], box.center[1], reach))
      for (let i = start; i < start + count; i++) {
        if (gone?.[i] || !inside(p[i * 3]!, p[i * 3 + 1]!, p[i * 3 + 2]!)) continue;
        first = Math.min(first, seen![i * 3 + 1]!);
        last = Math.max(last, seen![i * 3 + 2]!);
      }
    return last < 0 ? [this.frame, this.scans.count - 1] : [first, last];
  }

  /** In the whole drive, goes to the scan with the best picture of what was selected. */
  private lookFor(): void {
    const { current, player, cameras, scans } = this;
    const data = current?.label?.data;
    if (!this.state.whole || !player || !data || !isTrack(data) || !this.isStill(data)) return;
    if (cameras.some((c) => this.sees(c, current.box))) return;
    const last = data.end_frame ?? scans.count - 1;
    let [best, most] = [-1, 0];
    for (let frame = t.firstFrame(data); frame <= last; frame++)
      for (const name of scans.cameras.keys()) {
        const seen = scans.has(frame, name) ? this.sees(name, current.box, frame) : 0;
        if (seen > most) [best, most] = [frame, seen];
      }
    if (best >= 0) player.goto(best);
  }

  // --- The picture of a camera -----------------------------------------------------------------

  /** Cameras with a picture of this scan. */
  get cameras(): string[] {
    return [...this.scans.cameras.keys()].filter((c) => this.scans.has(this.frame, c));
  }

  /** The camera to look through: the chosen one, or the one that sees best what people work on. */
  private get camera(): string | null {
    const { cameras, current, spot, shot } = this;
    const { camera } = this.state;
    if (camera && cameras.includes(camera)) return camera;
    const now = shot && cameras.includes(shot.name) ? shot.name : (cameras[0] ?? null);
    const box =
      current?.box ?? (spot && { center: spot.at, size: [0.1, 0.1, 0.1], rotation: [0, 0, 0] });
    // It stays while the pointer moves around in what it sees, and while people click in it.
    if (!now || !box || this.held || (!current && this.sees(now, box))) return now;
    const best = cameras.toSorted((a, b) => this.sees(b, box) - this.sees(a, box))[0]!;
    return this.sees(best, box) ? best : now;
  }

  /** How many pixels of its picture a camera has of a box. Parts outside of it count against it. */
  private sees(name: string, box: Box, frame = this.frame): number {
    const { width, height } = this.scans.cameras.get(name)!;
    const whole = { x: 0, y: 0, width, height };
    const all = boundsOf(box, this.through(name, whole, whole, frame));
    if (!all) return 0;
    const across = Math.min(all.x + all.width, width) - Math.max(all.x, 0);
    const down = Math.min(all.y + all.height, height) - Math.max(all.y, 0);
    if (across <= 0 || down <= 0) return 0;
    return (across * down) ** 2 / (all.width * all.height);
  }

  /** Whether the selected box is outside of the picture that is shown. */
  get isUnseen(): boolean {
    const { camera, current } = this;
    return !!camera && !!current && !this.sees(camera, current.box);
  }

  /** The view of a camera, of which a part is shown somewhere in the window. */
  through(name: string, part: Rect, rect: Rect, frame = this.frame): Lens {
    const { scans, cloud } = this;
    const way = this.state.whole ? scans.toShot(frame, name) : scans.fromScan(frame, name);
    return cameraLens(scans.cameras.get(name)!, way, cloud.offset, part, rect);
  }

  /** Finds a point in the scan that belongs to the picture, and returns where that is here. */
  inScan(lens: Lens, find: (cloud: Cloud, lens: Lens) => Vec | null): Vec | null {
    const { photo, shot, scans, frame, scan, cloud } = this;
    if (!this.state.whole || !photo || !shot) return find(cloud, lens);
    const way = scans.fromScan(frame, shot.name);
    const camera = scans.cameras.get(shot.name)!;
    const at = find(scan, cameraLens(camera, way, scan.offset, photo.part, lens.rect));
    return at && placed(shifted(scans.toWorld(frame), scan.offset, cloud.offset), at);
  }

  /**
   * How far something went from the scan to the picture that is shown, as its keyframes say. Before
   * the first and after the last one it goes on as it went.
   */
  private driftOf(label: Label): { by: Vec; turn: number } | null {
    let drift = this.drifts.get(label);
    if (drift !== undefined) return drift;
    drift = null;
    const { scans, frame, shot } = this;
    const moment = shot ? scans.momentOf(frame, shot.name) : frame;
    if (moment !== frame && label.kind === "cuboid" && isTrack(label.data)) {
      const track = scans.open(label.data);
      const at = (f: number) => t.shapeAt(track, f) as Cuboid | null;
      const next = track.keyframes[t.indexAt(track, frame) + 1];
      const goes = moment < frame ? frame > t.firstFrame(track) : !!next && !next.hidden;
      const isPlaced = track.keyframes.some((k) => k.frame === frame);
      const [now, then] = [at(frame), goes ? at(moment) : isPlaced ? at(2 * frame - moment) : null];
      if (now && then) {
        const sign = goes ? 1 : -1;
        const by = then.center.map((v, i) => sign * (v - now.center[i]!)) as unknown as Vec;
        const turn = sign * turned((then.rotation?.[2] ?? 0) - (now.rotation?.[2] ?? 0));
        const axes = this.here.map((v, i) => (i % 4 === 3 ? 0 : v));
        drift = { by: placed(axes, by), turn };
      }
    }
    this.drifts.set(label, drift);
    return drift;
  }

  /** Where a box was at the moment of the picture. */
  pictured({ label }: Mark, box: Box): Box {
    const drift = label && this.driftOf(label);
    return drift ? turnedBy(moved(box, drift.by), 2, drift.turn) : box;
  }

  /** Whether a box belongs into the picture that is shown. */
  isPictured({ label, box }: Mark, lens: Lens): boolean {
    if (!lens.toScreen(box.center)) return false; // behind the camera
    // What stands still is shown in the whole drive at all times, and in a picture only in its own.
    const track = this.state.whole && label && isTrack(label.data) ? label.data : null;
    return !track || t.shapeAt(track, this.frame) !== null;
  }

  /** The size of the original picture, in pixels. */
  get photoSize(): { width: number; height: number } {
    return this.scans.cameras.get(this.shot!.name)!;
  }

  /** The picture as it is on screen now: closer when it sees the selected box. */
  get photo(): { image: ImageBitmap; part: Rect; lens: Lens; now: boolean } | null {
    const { shot, current, frozen, held } = this;
    const rect = this.stage.paneOf("camera");
    if (!shot || !rect?.width) return null;
    const { width, height } = this.scans.cameras.get(shot.name)!;
    let part: Rect = { x: 0, y: 0, width, height };
    const now = shot.frame === this.frame;
    const there = frozen ?? current?.box;
    const box = there && current ? this.pictured(current, there) : there;
    const seen = box && !held && boundsOf(box, this.through(shot.name, part, part));
    if (held) part = held;
    if (seen) {
      const [x, y] = [seen.x + seen.width / 2, seen.y + seen.height / 2];
      const [wide, tall] = [seen.width * 2.2, seen.height * 2.2];
      const share = Math.min(1, Math.max(wide / width, tall / height, 0.12));
      if (x > 0 && y > 0 && x < width && y < height)
        part = {
          x: Math.min(Math.max(0, x - (width * share) / 2), width * (1 - share)),
          y: Math.min(Math.max(0, y - (height * share) / 2), height * (1 - share)),
          width: width * share,
          height: height * share,
        };
    }
    return { image: shot.image, part, lens: this.through(shot.name, part, rect), now };
  }

  /** Gets the picture that belongs to this scan. */
  private async develop(): Promise<void> {
    const { frame, camera } = this;
    if (!this.stage.paneOf("camera")?.width) return;
    if (this.shot?.frame === frame && this.shot.name === camera) return;
    const image = camera && (await this.scans.picture(frame, camera)?.catch(() => null));
    if (this.stop.signal.aborted || frame !== this.frame || camera !== this.camera) return;
    this.shot = image && camera ? { name: camera, image, frame } : null;
    this.drifts = new WeakMap();
    if (camera) this.store.setState({ shown: camera });
    this.stage.redraw("overlay");
  }

  setPicture(part: Partial<Pick<ViewerState, "picture" | "camera">>): void {
    this.held = null;
    this.store.setState(part);
    if (part.picture) this.keepLook();
    void this.develop();
    this.tell();
  }

  /** Looks through the camera after this one. */
  nextCamera(): void {
    const { cameras } = this;
    const next = cameras[(cameras.indexOf(this.state.shown ?? "") + 1) % cameras.length];
    if (next) this.setPicture({ camera: next });
  }

  /** The pointer means another place of the scan, or none. */
  point(at: Vec | null, pane: Pane): void {
    if (!at && !this.spot) return;
    this.spot = at && { at, pane };
    if (at && !this.current) void this.develop();
    this.stage.redraw("overlay");
  }

  /** Keeps the picture from moving away under the pointer, or lets go of it. */
  hold(part: Rect | null): void {
    if (part === this.held) return;
    this.held = part;
    void this.develop();
    this.stage.redraw("overlay");
  }

  /** Other views are shown, or in another place. */
  arrange(): void {
    this.stage.arrange();
    void this.develop();
  }

  // --- How points look -----------------------------------------------------------------------

  usualRange(color: PointLook["color"]) {
    return usualRange(this.cloud, color, this.level, this.sensor !== null);
  }

  /** Changes how points look. The coloring and the size are remembered in this browser. */
  setPoints(part: Partial<PointLook>): void {
    const recolored = part.color && part.color !== this.state.points.color;
    const points = {
      ...this.state.points,
      ...(recolored && this.usualRange(part.color!)),
      ...part,
    };
    this.set({ points });
    this.keepLook();
  }

  private keepLook(): void {
    const { points, picture } = this.state;
    localStorage.setItem(LOOK, JSON.stringify({ color: points.color, size: points.size, picture }));
  }

  // --- Labels --------------------------------------------------------------------------------

  private readonly follow = (state: EditorState, before: EditorState): void => {
    if (
      state.labels !== before.labels ||
      state.hidden !== before.hidden ||
      state.ghosts !== before.ghosts
    )
      this.refresh();
    if (state.selected !== before.selected || state.labels !== before.labels) this.stage.redraw();
    else if (state.hovered !== before.hovered) this.stage.redraw("overlay");
    if (state.linking !== before.linking || state.selected !== before.selected) this.tell();
    if (state.selected !== before.selected) {
      this.held = null;
      this.lookFor();
      void this.develop();
    }
    if (state.activeClass !== before.activeClass) this.stage.redraw("overlay");
  };

  /** Where a label is in this scan. null when it is not there. */
  boxOf(label: Label): Box | null {
    if (label.kind !== "cuboid") return null;
    let box = this.made.get(label);
    if (box === undefined) {
      const { data: own } = label;
      const at = () =>
        this.state.whole ? this.inWorld(own as Track) : this.dataAt(own as Track, this.frame);
      const data = isTrack(own) ? at() : own;
      box = data && fromData(data, this.cloud.offset);
      this.made.set(label, box);
    }
    return box;
  }

  /** Where a track is in a scan, in the coordinates of that scan. */
  private dataAt(track: Track, frame: number): Cuboid | null {
    const own = track.keyframes[t.indexAt(track, frame)];
    if (own?.frame === frame) return own.hidden ? null : (own.shape as Cuboid);
    const shape = t.shapeAt(this.scans.open(track), frame) as Cuboid | null;
    return shape && carried(shape, this.scans.toScan(frame));
  }

  /** How many meters a box is away from the scanner. null in maps, which have none. */
  farOf(label: Label): number | null {
    const [box, sensor] = [this.boxOf(label), this.sensor];
    return box && sensor && Math.hypot(...[0, 1].map((i) => box.center[i]! - sensor[i]!));
  }

  /** How many points of this scan are in a box. */
  pointsIn(label: Label): number {
    let count = this.counted.get(label);
    if (count === undefined) {
      const box = this.boxOf(label);
      count = box ? countInside(this.cloud, box) : 0;
      this.counted.set(label, count);
    }
    return count;
  }

  /** Boxes in which no scan has a point: mostly a click that went wrong. */
  private async empty(): Promise<Label[]> {
    const found: Label[] = [];
    for (const label of this.session.state.labels.values()) {
      if (label.kind !== "cuboid") continue;
      const { data } = label;
      const track = isTrack(data) ? data : null;
      const last = track ? (track.end_frame ?? this.scans.count - 1) : this.scans.count - 1;
      const first = track ? t.firstFrame(track) : 0;
      // The scans in which somebody placed it come first, because one point is enough.
      const frames = new Set([
        ...(track?.keyframes.map((k) => k.frame) ?? []),
        ...Array.from({ length: last - first + 1 }, (_, i) => first + i),
      ]);
      let some = false;
      for (const frame of frames) {
        const shape = track ? this.dataAt(track, frame) : (data as Cuboid);
        const cloud = shape && (this.scans.ready(frame) ?? (await this.scans.scan(frame)));
        some = !!cloud && countInside(cloud, fromData(shape, cloud.offset)) > 0;
        if (some) break;
      }
      if (!some) found.push(label);
    }
    return found;
  }

  private async askAboutEmpty() {
    if (this.session.state.readOnly) return;
    // Without a connection to the scans, the work can still be finished.
    const empty = await this.empty().catch(() => []);
    if (!empty.length) return;
    const names = empty.map((l) => this.classes.get(l.class_id)?.name ?? l.class_id);
    const one = empty.length === 1;
    const sure = await confirm({
      title: one
        ? `${names[0]} has no points in it`
        : `${empty.length} boxes have no points in them`,
      body: one
        ? "Is the box where it should be? An object that is completely hidden can stay."
        : "Are they where they should be? Objects that are completely hidden can stay.",
      action: "Submit anyway",
    });
    if (sure) return;
    this.session.select(empty.map((l) => l.id));
    if (this.current) this.goTo();
    return empty.map((l, i) => ({
      annotation_id: l.id,
      field: "",
      message: `${names[i]} has no points in it`,
    }));
  }

  private refresh(): void {
    const { labels, hidden, ghosts } = this.session.state;
    const marks: Mark[] = [];
    const show = (label: Label, look: Mark["look"]) => {
      const box = this.boxOf(label);
      if (!box || hidden.has(label.id) || hidden.has(label.class_id)) return;
      const owner = this.classes.get(label.class_id);
      const [color, name] = [owner?.color ?? "#808080", owner?.name ?? label.class_id];
      marks.push({ id: label.id, box, color, name, look, label });
    };
    if (!this.state.peeking) {
      for (const label of ghosts) show(label, "ghost");
      for (const label of labels.values()) show(label, isSuggestion(label) ? "dashed" : "solid");
    }
    this.marks = marks;
    this.leaveOut();
    this.stage.scene.setOwners(
      this.cloud,
      marks.filter((m) => m.look !== "ghost"),
    );
    this.stage.redraw();
  }

  /** The labels that can be worked with, as they look now. */
  get own(): Mark[] {
    return this.marks.flatMap((m) =>
      m.look === "ghost" ? [] : [{ ...m, box: this.edits.get(m.id) ?? m.box }],
    );
  }

  get selected(): Mark[] {
    const { selected } = this.session.state;
    return selected.size ? this.own.filter((m) => selected.has(m.id)) : [];
  }

  /** The box in the side views: what was selected last. */
  get current(): Mark | null {
    const last = [...this.session.state.selected].at(-1);
    return (last && this.own.find((m) => m.id === last)) || null;
  }

  onTouch(touch: boolean): void {
    if (touch === this.state.touch) return;
    this.store.setState({ touch });
    this.tell();
  }

  /** The handle under the pointer. */
  get handle() {
    return this.gestures.handle;
  }

  /** Whether a view shows handles: every side view, and the large one when it looks from above. */
  canPull(pane: Side | "main"): boolean {
    const { readOnly, selected } = this.session.state;
    if (readOnly || selected.size !== 1 || !this.current) return false;
    if (pane !== "main") return true;
    const { distance } = this.stage.eye.look;
    const pixels = (Math.min(...this.current.box.size) * this.stage.main.rect.height) / distance;
    return this.state.flat && pixels > 30;
  }

  /**
   * The boxes at a pixel, the closest first. Small ones far away are hit a little earlier.
   *
   * @param most How far away they may begin, in meters.
   */
  under(lens: Lens, x: number, y: number, most = Infinity): Mark[] {
    const { from, direction } = lens.ray(x, y);
    const reach = this.state.touch ? 20 : 8;
    const hits: [Mark, number][] = [];
    for (const mark of this.own) {
      if (lens.isPicture && !this.isPictured(mark, lens)) continue;
      const box = lens.isPicture ? this.pictured(mark, mark.box) : mark.box;
      const enters = entry(box, from, direction);
      if (enters !== null) hits.push([mark, Math.max(enters, 0)]);
      else {
        const middle = lens.toScreen(box.center);
        const near = middle && Math.hypot(middle[0] - x, middle[1] - y) < reach;
        if (near) hits.push([mark, Math.hypot(...moved(box, from.map((v) => -v) as never).center)]);
      }
    }
    return hits
      .filter(([, far]) => far <= most)
      .sort((a, b) => a[1] - b[1])
      .map(([mark]) => mark);
  }

  /** The class of new boxes. */
  get owner(): ObjectClass | null {
    const active = this.classes.get(this.session.state.activeClass ?? "");
    if (active?.kinds.includes("cuboid")) return active;
    return [...this.classes.values()].find((c) => c.kinds.includes("cuboid")) ?? null;
  }

  private get labels(): Label[] {
    return [...this.session.state.labels.values()];
  }

  /** The last boxes of each class in earlier tasks. */
  private get kept(): Record<string, Box[]> {
    return JSON.parse(localStorage.getItem(this.keptIn) ?? "{}");
  }
  private get keptIn(): string {
    return `${KNOWN}:${this.session.state.workspace.project.id}`;
  }

  /** Keeps the last boxes for the next task, without suggestions that nobody has checked. */
  private keep(): void {
    const { kept } = this;
    const checked = this.labels.filter((l) => !isSuggestion(l));
    for (const id of this.classes.keys()) kept[id] = this.knownOf(id, checked);
    localStorage.setItem(this.keptIn, JSON.stringify(kept));
  }

  /** The last nine boxes of a class, in earlier tasks and in this one. */
  private knownOf(classId: string, labels = this.labels): Box[] {
    const here = labels.flatMap((l) => {
      if (l.class_id !== classId || l.kind !== "cuboid") return [];
      const first = isTrack(l.data) && (l.data.keyframes[0]!.shape as Cuboid);
      return this.boxOf(l) ?? (first ? [fromData(first, this.cloud.offset)] : []);
    });
    return [...(this.kept[classId] ?? []), ...here].slice(-9);
  }

  /**
   * What is known about a class before looking at the points: the size in the middle of its last
   * boxes, because a single one may be half hidden.
   */
  private hintsFor(classId: string): Hints {
    const known = this.knownOf(classId);
    const middle = (i: number) =>
      known.map((b) => b.size[i]!).sort((a, b) => a - b)[Math.floor(known.length / 2)]!;
    return {
      typical: known.length ? [middle(0), middle(1), middle(2)] : null,
      isSure: known.length > 2,
      known,
      sensor: this.sensor,
      taken: this.own.map((m) => m.box),
      isAdded: this.state.whole,
    };
  }

  // --- Making and changing boxes ---------------------------------------------------------------

  private create(box: Box): void {
    const { owner } = this;
    if (!owner || this.session.state.readOnly) return;
    const attributes = Object.fromEntries(
      (owner.attributes ?? []).flatMap((a) => (a.default != null ? [[a.id, a.default]] : [])),
    );
    const id = this.session.add(this.freshFrom(owner, box, attributes));
    this.session.select([id]);
  }

  /** What is saved for a new box. In a drive it goes on from this scan. */
  private freshFrom(owner: ObjectClass, box: Box, attributes: Label["attributes"]) {
    const [class_id, kind] = [owner.id, "cuboid" as const];
    const data = toData(box, this.cloud.offset);
    if (!this.player) return { class_id, kind, data, attributes };
    const along = new Set(owner.attributes?.flatMap((a) => (a.per_frame ? [a.id] : [])));
    const [own, changing] = [false, true].map((is) =>
      Object.fromEntries(Object.entries(attributes).filter(([id]) => along.has(id) === is)),
    );
    if (this.state.whole) {
      const [first, last] = this.seenFrom(box);
      const track = t.trackFrom(first, data, changing);
      const end_frame = last < this.scans.count - 1 ? last : null;
      return { class_id, kind, attributes: own!, data: this.scans.close({ ...track, end_frame }) };
    }
    return { class_id, kind, attributes: own!, data: t.trackFrom(this.frame, data, changing) };
  }

  /** A click on the scan: fits a box to the object there, or places one of the usual size. */
  createAt(point: Vec | null, onGround: Vec | null): void {
    const { owner } = this;
    if (!owner) return;
    const hints = this.hintsFor(owner.id);
    const place = point ?? onGround;
    const fit = place ? fitObject(this.cloud, place, hints) : "nothing";
    if (typeof fit !== "string") return this.create(fit.box);
    const size = hints.typical;
    // Somebody in a group stands where the points are, and not on the ground that shows behind.
    const at = fit === "too large" ? place : (onGround ?? point);
    if (size && at) {
      const base = groundNear(this.cloud, at[0], at[1])(at[0], at[1]);
      const center = [at[0], at[1], base + size[2] / 2] as const;
      const yaw = facing(center, hints.known?.at(-1)?.rotation[2] ?? 0, hints);
      this.create({ center, size, rotation: [0, 0, yaw] });
    } else {
      const why = fit === "too large" ? "Too large for one object" : "Nothing stands here";
      say(this.session, `${why}. Drag from its back to its front`);
    }
  }

  /** Makes a box of what was drawn on the ground, as high as the points in it. */
  createFrom(sketch: Sketch): void {
    const usual = this.owner && this.hintsFor(this.owner.id).typical;
    this.create(raised(this.cloud, this.boxFrom(sketch), usual?.[2] ?? USUAL_HEIGHT));
  }

  boxFrom({ from, to, width }: Sketch): Box {
    const [dx, dy] = [to[0] - from[0], to[1] - from[1]];
    const length = Math.hypot(dx, dy) || 1e-3;
    const side = width ?? 0;
    const height = 0.02;
    return {
      center: [
        (from[0] + to[0]) / 2 - ((dy / length) * side) / 2,
        (from[1] + to[1]) / 2 + ((dx / length) * side) / 2,
        from[2],
      ],
      size: [length, Math.max(Math.abs(side), 0.02), height],
      rotation: [0, 0, turned((Math.atan2(dy, dx) * 180) / Math.PI)],
    };
  }

  /** Shows changed boxes without changing the labels yet. */
  preview(edits: ReadonlyMap<string, Box>): void {
    this.edits = edits;
    this.stage.moved();
  }

  /** Changes boxes as one step to undo. */
  apply(edits: ReadonlyMap<string, Box>, merge?: string): void {
    this.edits = new Map();
    this.session.change((draft) => {
      for (const [id, box] of edits) {
        const label = draft.get(id);
        if (label?.kind !== "cuboid") continue;
        draft.put({ ...label, data: this.changed(label, box) });
      }
    }, merge);
    this.stage.redraw();
  }

  /** What a label becomes when its box in this scan is another one. */
  private changed(label: Label & { kind: "cuboid" }, box: Box): Cuboid | Track {
    const data = toData(box, this.cloud.offset);
    if (!isTrack(label.data)) return data;
    let track = this.scans.open(label.data);
    if (this.state.whole && this.isStill(label.data)) {
      const keyframes = track.keyframes.map((k) => ({ ...k, shape: data }));
      return this.scans.close({ ...track, keyframes });
    }
    const before = this.boxOf(label);
    if (before?.size.some((s, i) => Math.abs(s - box.size[i]!) > 0.0005)) {
      // An object has one size. The side that somebody pulled moves in every scan, the others stay.
      const by = placeIn(before, box.center);
      const keyframes = track.keyframes.map((k) => {
        const center = [...pointOf(fromData(k.shape as Cuboid, [0, 0, 0]), by)] as Cuboid["center"];
        return { ...k, shape: { ...(k.shape as Cuboid), center, size: data.size } };
      });
      track = { ...track, keyframes };
    }
    const shape = this.state.whole ? data : carried(data, this.scans.toWorld(this.frame));
    const now = t.shapeAt(track, this.frame) as Cuboid | null;
    const away = now ? Math.hypot(...now.center.map((v, i) => v - shape.center[i]!)) : 1;
    const turn = now
      ? Math.max(...[0, 1, 2].map((i) => Math.abs(turned(now.rotation![i]! - shape.rotation![i]!))))
      : 1;
    if (away > 0.004 || turn > 0.06)
      track = t.withKeyframe(track, this.frame, { shape, hidden: false });
    return this.scans.close(track);
  }

  /** Changes every selected box in the same way. */
  adjust(change: (box: Box) => Box | null, merge?: string): void {
    if (this.session.state.readOnly) return;
    const edits = new Map<string, Box>();
    for (const { id, box } of this.selected) {
      const next = change(box);
      if (next) edits.set(id, next);
    }
    if (edits.size) this.apply(edits, merge);
  }

  /** Fits the selected boxes to their points: of this scan, and of the others they are in. */
  async fit(): Promise<void> {
    const { selected, frame } = this;
    const { labels, readOnly } = this.session.state;
    if (readOnly || !selected.length) return;
    const edits = new Map<string, Box>();
    for (const { id, box } of selected) {
      const label = labels.get(id)!;
      const alone = this.state.whole || !isTrack(label.data);
      const cloud = alone ? this.cloud : await this.gathered(label.data as Track, box);
      const next = refit(cloud, box, this.sensor);
      if (next) edits.set(id, next);
    }
    if (frame !== this.frame || this.stop.signal.aborted) return;
    const still = [...edits.keys()].every((id) =>
      isSame(this.session.state.labels.get(id)?.data, labels.get(id)!.data),
    );
    if (edits.size && still) this.apply(edits);
    if (!edits.size) say(this.session, "Too few points to fit it");
  }

  /** This scan, with the points that other scans have of an object where it is now. */
  private async gathered(track: Track, box: Box): Promise<Cloud> {
    const { cloud, scans } = this;
    const last = track.end_frame ?? scans.count - 1;
    const first = t.firstFrame(track);
    const placedIn = track.keyframes.flatMap((k) => (k.hidden ? [] : [k.frame]));
    const seen = Array.from({ length: last - first + 1 }, (_, i) => first + i).filter((f) =>
      scans.ready(f),
    );
    const step = Math.max(1, Math.ceil(seen.length / MOST_GATHERED));
    const frames = new Set([
      ...placedIn.slice(-MOST_GATHERED),
      ...seen.filter((_, i) => i % step === 0),
    ]);
    frames.delete(this.frame);
    const points = pointsNear(cloud, box.center, Math.hypot(...box.size) + 8);
    for (const frame of frames) {
      const data = this.dataAt(track, frame);
      const other = data && (await scans.scan(frame).catch(() => null));
      if (!other) continue;
      const there = fromData(data, other.offset);
      const inside = within(there, 0.4);
      const ground = groundNear(other, there.center[0], there.center[1]);
      const some = pointsNear(
        other,
        there.center,
        Math.hypot(...box.size) / 2 + 0.5,
        (x, y, z) => inside(x, y, z) && z - ground(x, y) > GROUND_NOISE,
      );
      for (let i = 0; i < some.length; i += 3)
        points.push(...pointOf(box, placeIn(there, [some[i]!, some[i + 1]!, some[i + 2]!])));
    }
    return frames.size && points.length ? cloudOf(points) : cloud;
  }

  // --- Following an object -----------------------------------------------------------------------

  /** Whether the selected box can be followed from here: nobody placed it after this scan. */
  get canFollow(): boolean {
    const { player, current, frame, session } = this;
    const label = current && session.state.labels.get(current.id);
    if (!player || session.state.readOnly || !label || !isTrack(label.data)) return false;
    if (this.state.whole) return false;
    return this.aims(label.data).some((to) => to !== frame);
  }

  /** Up to which scans to follow: to where it was placed next, and back from where it begins. */
  private aims(track: Track): [on: number, back: number] {
    const { frame, scans } = this;
    const next = track.keyframes[t.indexAt(track, frame) + 1];
    const end = track.end_frame ?? scans.count - 1;
    const on = Math.min(next ? next.frame - 1 : end, frame + MOST_FOLLOWED);
    const back = frame <= t.firstFrame(track) ? Math.max(0, frame - MOST_FOLLOWED) : frame;
    return [on, back];
  }

  /** Finds the selected object in the scans that follow, and before the first with its box. */
  async followOn(): Promise<void> {
    const { current, frame, scans, session } = this;
    if (this.state.whole) return say(this.session, "Show one scan to follow it");
    if (!this.canFollow || !current) return;
    const label = session.state.labels.get(current.id)!;
    const track = label.data as Track;
    const { offset } = this.cloud;
    const known = new Map(
      track.keyframes.flatMap((k) =>
        k.hidden ? [] : [[k.frame, fromData(k.shape as Cuboid, [0, 0, 0])] as const],
      ),
    );
    known.set(frame, { ...current.box, center: add(current.box.center, offset) });
    this.chase?.abort();
    const chase = new AbortController();
    this.chase = chase;
    const { signal } = chase;
    const options = { signal, tell: (following: number) => this.store.setState({ following }) };
    options.tell(frame);
    try {
      const [on, back] = this.aims(track);
      const nothing = { boxes: new Map<number, Box>(), lost: null };
      const after = on > frame ? await follow(scans, known, frame, on, options) : nothing;
      const before = back < frame ? await follow(scans, known, frame, back, options) : nothing;
      if (signal.aborted || this.stop.signal.aborted) return;
      // Somebody changed it in the meantime, and people are right.
      const now = session.state.labels.get(label.id);
      if (!now || session.state.readOnly || !isSame(now.data, track)) return;
      const path = new Map(
        [...before.boxes, [frame, known.get(frame)!] as const, ...after.boxes].map(([f, box]) => [
          f,
          carried(box, scans.toWorld(f)),
        ]),
      );
      const data = this.along(track, path, after.lost);
      session.change((draft) => draft.put({ ...now, data } as Label));
      const gone = [before.lost, after.lost].filter((f) => f !== null);
      if (path.size === 1) say(session, "Not found in the next scan. Place it there yourself");
      else if (gone.length) say(session, `Not found in scan ${gone.join(" and ")}`);
    } catch {
      if (!signal.aborted)
        say(session, "A scan could not be loaded. Check your connection and try again", BAD);
    } finally {
      if (this.chase === chase) this.store.setState({ following: null });
    }
  }

  /** A track along a path in the world, with as few keyframes as it needs. */
  private along(track: Track, path: ReadonlyMap<number, Box>, lost: number | null) {
    const { frame, scans } = this;
    const start = Math.min(...path.keys());
    const next = track.keyframes.find((k) => k.frame > frame);
    const whole = new Map(path);
    if (next && !next.hidden) {
      const shape = carried(next.shape as Cuboid, scans.toWorld(next.frame));
      whole.set(next.frame, fromData(shape, [0, 0, 0]));
    }
    let open = scans.open(track);
    const needed = new Set([start, ...neededFrames(whole)]);
    // Where it was found last, unless it stood still all the time.
    for (const f of needed) {
      const box = path.get(f);
      if (!box) continue;
      const shape = {
        center: box.center,
        size: box.size,
        rotation: box.rotation,
      } as unknown as Cuboid;
      open = t.withKeyframe(open, f, { shape, hidden: false });
    }
    if (lost !== null && track.end_frame == null && !next) open = { ...open, end_frame: lost - 1 };
    return scans.close(open);
  }

  flip(): void {
    this.adjust((box) => turnedBy(box, 2, 180));
  }

  copy(): boolean {
    const { labels } = this.session.state;
    const copied = this.selected.flatMap(({ id, box }) => {
      const label = labels.get(id);
      return label ? [{ class_id: label.class_id, attributes: label.attributes, box }] : [];
    });
    if (copied.length) clipboard = copied;
    return copied.length > 0;
  }

  /** Puts copies where the pointer is, standing on the ground; without it, beside the originals. */
  paste(): void {
    const first = clipboard[0];
    if (!first || this.session.state.readOnly) return;
    const at = this.gestures.ground();
    const by: Vec = at
      ? [at[0] - first.box.center[0], at[1] - first.box.center[1], 0]
      : (pushed(first.box, [0, first.box.size[1] + 0.6, 0]).center.map(
          (v, i) => v - first.box.center[i]!,
        ) as unknown as Vec);
    const together = `paste:${Date.now()}`;
    const ids = clipboard.flatMap(({ class_id, attributes, box }) => {
      if (!this.classes.get(class_id)?.kinds.includes("cuboid")) return [];
      const [x, y] = moved(box, by).center;
      const center = [x, y, groundNear(this.cloud, x, y)(x, y) + box.size[2] / 2] as const;
      const owner = this.classes.get(class_id)!;
      return [this.session.add(this.freshFrom(owner, { ...box, center }, attributes), together)];
    });
    this.session.select(ids);
  }

  /** Whether deleting would also remove boxes that somebody placed in other scans. */
  get isLong(): boolean {
    return this.selected.some(({ id }) => {
      const { data } = this.session.state.labels.get(id)!;
      return isTrack(data) && data.keyframes.length > 1;
    });
  }

  delete(): void {
    const { isLong } = this;
    this.session.remove(this.selected.map((m) => m.id));
    if (isLong) say(this.session, "Deleted in all scans", { undo: true });
  }

  // --- Tools ---------------------------------------------------------------------------------

  pickTool(tool: ToolName): void {
    if (tool === "box" && (!this.owner || this.session.state.readOnly)) return;
    this.gestures.cancel();
    const { owner } = this;
    if (tool === "box" && owner && owner.id !== this.session.state.activeClass)
      this.session.store.setState({ activeClass: owner.id });
    this.session.setDrawing(tool === "box");
    this.store.setState({ tool });
    this.tell();
  }

  /** Says what to do next. */
  tell(): void {
    const { linking, readOnly, selected } = this.session.state;
    const { tool, touch, whole } = this.state;
    const { sketch } = this;
    const click = touch ? "Tap" : "Click";
    let hint = "";
    if (sketch) {
      const aside = touch ? "Drag to its other side" : "Click its other side";
      hint = sketch.width === null ? "Let go at its front" : aside;
    } else if (readOnly) hint = "";
    else if (linking) hint = `${click} the box it belongs to`;
    else if (tool === "box" && !selected.size)
      hint = whole ? `${click} what stands still` : `${click} an object`;
    this.store.setState({ hint, drawing: !!sketch });
    this.stage.redraw("overlay");
  }

  /** Gives up what is being drawn, then the selection, then the tool. */
  escape(): void {
    if (this.gestures.cancel()) return;
    if (this.state.following !== null) {
      this.chase?.abort();
      return this.store.setState({ following: null });
    }
    if (this.session.state.linking) this.session.stopLink();
    else if (this.session.state.selected.size) this.session.select([]);
    else this.pickTool("select");
  }

  /** Selects the next box and goes there. */
  step(by: 1 | -1): void {
    const ids = this.own.map((m) => m.id);
    const at = this.current ? ids.indexOf(this.current.id) : by > 0 ? -1 : 0;
    const id = ids[(at + by + ids.length) % ids.length];
    if (!id) return;
    this.session.select([id]);
    this.goTo(id);
  }

  /** Moves the camera to a box, or to what is selected. */
  goTo(id?: string): void {
    const mark = id ? this.own.find((m) => m.id === id) : this.current;
    if (!mark) return this.stage.showAll();
    const { look } = this.stage.eye;
    this.stage.fly({
      ...look,
      target: mark.box.center,
      distance: Math.max(7, Math.hypot(...mark.box.size) * 2.6),
      down: Math.max(look.down, 22),
    });
  }

  /** Moves the camera to where these labels are farthest from each other, or shows everything. */
  study(labels: readonly Label[]): void {
    const { player } = this;
    const at = (n: number) =>
      labels.flatMap(({ data }) => (isTrack(data) ? this.dataAt(data, n) : data) as Cuboid | null ?? []); // biome-ignore format: one line
    const apart = (all: Cuboid[]) =>
      Math.max(-1, ...all.map((b) => distance(b.center, all[0]!.center)));
    let boxes = labels.flatMap((l) => this.boxOf(l) ?? []);
    const spans = player ? labels.flatMap((l) => (framesOf(l, player) ? [framesOf(l, player)!] : [])) : []; // biome-ignore format: one line
    if (player && spans.length && !this.state.whole) {
      const [from, to] = [Math.min(...spans.map((s) => s[0])), Math.max(...spans.map((s) => s[1]))];
      const frames = Array.from({ length: 24 }, (_, i) =>
        Math.round(from + ((to - from) * i) / 23),
      );
      const far = frames.map((n) => apart(at(n)));
      const frame = frames[far.indexOf(Math.max(...far))]!;
      player.goto(frame);
      boxes = at(frame).map((data) => fromData(data, this.cloud.offset));
    }
    if (!boxes.length) return this.stage.showAll();
    const middle = [0, 1, 2].map((i) => boxes.reduce((sum, b) => sum + b.center[i]!, 0) / boxes.length); // biome-ignore format: one line
    const reach = Math.max(
      ...boxes.map((b) => Math.hypot(...b.size) / 2 + distance(b.center, middle)),
    );
    const { look } = this.stage.eye;
    this.stage.fly({
      ...look,
      target: middle as unknown as Box["center"],
      distance: Math.max(7, reach * 5.2),
      down: Math.max(look.down, 22),
    });
  }

  /** Brings a label into view, unless it is there already. */
  bring(label: Label): void {
    const at = this.boxOf(label)?.center;
    const frames = this.player && framesOf(label, this.player);
    if (!at) return frames ? this.player!.goto(frames[0]) : undefined;
    const seen = this.stage.main.toScreen(at);
    const { x, y, width, height } = this.stage.main.rect;
    const isIn = seen && seen[0] > x && seen[0] < x + width && seen[1] > y && seen[1] < y + height;
    if (!isIn) this.goTo(label.id);
  }

  toggleFlat(): void {
    this.stage.eye.flat = !this.stage.eye.flat;
    this.store.setState({ flat: this.stage.eye.flat });
    this.gestures.cancel();
    this.stage.moved();
  }
}

const distance = (a: readonly number[], b: readonly number[]): number =>
  Math.hypot(...a.map((v, i) => v - b[i]!));

/** Saving replaces labels by equal ones, so boxes are compared by where they are. */
function isSame(a: Label["data"] | undefined, b: Label["data"]): boolean {
  if (a === b) return true;
  const [one, two] = [a, b].map((data) => {
    const frames = isTrack(data as Track) ? (data as Track).keyframes : [{ shape: data }];
    return JSON.stringify([
      (data as Track | undefined)?.end_frame ?? null,
      ...frames.map((k) => {
        const { center, size, rotation } = (k.shape ?? {}) as Partial<Cuboid>;
        return ["frame" in k ? [k.frame, !!k.hidden] : 0, center, size, rotation ?? [0, 0, 0]];
      }),
    ]);
  });
  return one === two;
}
