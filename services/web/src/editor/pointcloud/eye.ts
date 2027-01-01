/** Where people look at the scan from, and what is where on the screen. */
import { Matrix4, OrthographicCamera, PerspectiveCamera, Vector3, Vector4 } from "three";
import {
  add,
  axesOf,
  type Box,
  cornersOf,
  dot,
  inverse,
  joined,
  type Pose,
  placed,
  shifted,
  type Vec,
} from "./cuboid";
import { type Optics, rayFrom } from "./optics";

const RAD = Math.PI / 180;
const FOV = 50;
const TAN = Math.tan((FOV / 2) * RAD);
const FARTHEST = 5000;

/** A part of the window, in CSS pixels. */
export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type Seen = readonly [x: number, y: number];

/** A camera with its place in the window: turns points into pixels and pixels into rays. */
export class Lens {
  readonly project = new Matrix4();
  private readonly back = new Matrix4();

  constructor(
    readonly camera: PerspectiveCamera | OrthographicCamera,
    readonly rect: Rect,
  ) {
    camera.updateMatrixWorld(true);
    this.project.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.back.copy(this.project).invert();
  }

  private put(v: Vector4): Seen {
    const { x, y, width, height } = this.rect;
    return [x + ((v.x / v.w + 1) / 2) * width, y + ((1 - v.y / v.w) / 2) * height];
  }

  toScreen(point: Vec): Seen | null {
    const v = new Vector4(...point, 1).applyMatrix4(this.project);
    return v.w > 0.01 ? this.put(v) : null;
  }

  /** A line in space as it is seen, without the part behind the camera. */
  line(from: Vec, to: Vec): readonly Seen[] | null {
    const a = new Vector4(...from, 1).applyMatrix4(this.project);
    const b = new Vector4(...to, 1).applyMatrix4(this.project);
    const near = 0.05;
    if (a.w < near && b.w < near) return null;
    if (a.w < near) a.lerp(b, (near - a.w) / (b.w - a.w));
    else if (b.w < near) b.lerp(a, (near - b.w) / (a.w - b.w));
    return [this.put(a), this.put(b)];
  }

  /** It looks at the scan as a camera did, at the moment of its picture. */
  isPicture = false;

  /** Where a point is seen, from -1 to 1, by a lens for which a matrix is not enough. */
  readonly seen: ((x: number, y: number, z: number) => readonly [number, number] | null) | null =
    null;

  /** From -1 to 1, as the graphics card counts. */
  unit(x: number, y: number): readonly [number, number] {
    const { rect } = this;
    return [((x - rect.x) / rect.width) * 2 - 1, 1 - ((y - rect.y) / rect.height) * 2];
  }

  ray(x: number, y: number): { from: Vec; direction: Vec } {
    const [u, v] = this.unit(x, y);
    const from = new Vector3(u, v, -1).applyMatrix4(this.back);
    const to = new Vector3(u, v, 1).applyMatrix4(this.back).sub(from).normalize();
    return { from: [from.x, from.y, from.z], direction: [to.x, to.y, to.z] };
  }

  /** Where the ray under a pixel meets a plane. */
  onPlane(x: number, y: number, point: Vec, normal: Vec): Vec | null {
    const { from, direction } = this.ray(x, y);
    const slant = dot(direction, normal);
    const far = dot(add(point, from, -1), normal) / slant;
    if (Math.abs(slant) < 1e-4 || far < 0 || far > 2 * FARTHEST) return null;
    return add(from, direction, far);
  }
}

/** The part of the window that a box takes. null when some of it is behind the camera. */
export function boundsOf(box: Box, lens: Lens): Rect | null {
  const corners = cornersOf(box).flatMap((c) => [lens.toScreen(c) ?? []].filter((p) => p.length));
  if (corners.length < 8) return null;
  const [xs, ys] = [0, 1].map((i) => corners.map((p) => p[i]!)) as [number[], number[]];
  const [x, y] = [Math.min(...xs), Math.min(...ys)];
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

export interface Look {
  readonly target: Vec;
  readonly distance: number;
  /** Degrees around z, where 0 looks along x. */
  readonly around: number;
  /** Degrees from the horizon down. */
  readonly down: number;
}

/** The camera of the large view: around a target in perspective, or straight from above. */
export class Eye {
  look: Look = { target: [0, 0, 0], distance: 40, around: 0, down: 30 };
  flat = false;
  private readonly perspective = new PerspectiveCamera(FOV, 1, 0.1, FARTHEST);
  private readonly above = new OrthographicCamera(-1, 1, 1, -1, 0, 2 * FARTHEST);

  /** Where the camera looks in perspective. */
  private get ahead(): Vec {
    const [around, down] = [this.look.around * RAD, this.look.down * RAD];
    const c = Math.cos(down);
    return [c * Math.cos(around), c * Math.sin(around), -Math.sin(down)];
  }

  lens(rect: Rect): Lens {
    const { target, distance } = this.look;
    const ratio = rect.width / rect.height;
    if (this.flat) {
      const half = distance * TAN;
      const camera = this.above;
      [camera.left, camera.right, camera.top, camera.bottom] = [
        -half * ratio,
        half * ratio,
        half,
        -half,
      ];
      camera.updateProjectionMatrix();
      camera.position.set(target[0], target[1], target[2] + FARTHEST);
      camera.up.set(1, 0, 0);
      camera.lookAt(...target);
      return new Lens(camera, rect);
    }
    const camera = this.perspective;
    camera.aspect = ratio;
    camera.near = Math.max(0.05, distance / 200);
    camera.updateProjectionMatrix();
    camera.up.set(0, 0, 1);
    camera.position.set(...add(target, this.ahead, -distance));
    camera.lookAt(...target);
    return new Lens(camera, rect);
  }

  turn(dx: number, dy: number): void {
    const { look } = this;
    this.look = {
      ...look,
      around: look.around - dx * 0.35,
      down: Math.min(89, Math.max(-5, look.down + dy * 0.35)),
    };
  }

  /** Turns like two fingers on a map. */
  around(degrees: number): void {
    this.look = { ...this.look, around: this.look.around + degrees };
  }

  /** Moves so that what was at the depth of a point follows the pointer. */
  pan(dx: number, dy: number, rect: Rect, anchor: Vec | null): void {
    const { look } = this;
    const turn = (this.flat ? 0 : look.around) * RAD;
    const ahead: Vec = [Math.cos(turn), Math.sin(turn), 0];
    const right: Vec = [Math.sin(turn), -Math.cos(turn), 0];
    const tilt = this.flat ? 1 : Math.max(Math.sin(look.down * RAD), 0.25);
    const depth =
      this.flat || !anchor
        ? look.distance
        : look.distance + dot(add(anchor, look.target, -1), this.ahead);
    const unit = (2 * TAN * depth) / rect.height;
    const target = add(add(look.target, right, -dx * unit), ahead, (dy * unit) / tilt);
    this.look = { ...look, target };
  }

  /** Comes closer to a point, or goes away from it. It stays under the pointer. */
  zoom(by: number, anchor: Vec): void {
    const { look } = this;
    const distance = Math.min(FARTHEST / 2, Math.max(1, look.distance * by));
    const share = distance / look.distance;
    this.look = {
      ...look,
      distance,
      target: add(anchor, add(look.target, anchor, -1), share),
    };
  }
}

const picturing = new OrthographicCamera();
picturing.matrixAutoUpdate = false;
const PIECES = 24; // of an edge that a lens bends

/** Sees as a camera did whose lens bends lines. */
class BentLens extends Lens {
  private readonly toCamera: Pose;

  /**
   * @param way From the positions to the scanner at the moment of the picture.
   * @param part The part of the picture that is shown, in pixels.
   */
  constructor(
    straight: Lens,
    private readonly optics: Optics,
    way: Pose,
    private readonly part: Rect,
  ) {
    super(straight.camera, straight.rect);
    this.toCamera = joined(optics.toCamera, way);
  }

  override toScreen(point: Vec): Seen | null {
    const pixel = this.optics.pixel(placed(this.toCamera, point));
    if (!pixel) return null;
    const { part, rect } = this;
    return [
      rect.x + ((pixel[0] - part.x) / part.width) * rect.width,
      rect.y + ((pixel[1] - part.y) / part.height) * rect.height,
    ];
  }

  override line(from: Vec, to: Vec): readonly Seen[] | null {
    const path: Seen[] = [];
    for (let i = 0; i <= PIECES; i++) {
      const seen = this.toScreen(add(from, add(to, from, -1), i / PIECES));
      if (seen) path.push(seen);
      else if (path.length) break;
    }
    return path.length > 1 ? path : null;
  }

  override ray(x: number, y: number) {
    const { part, rect } = this;
    const u = part.x + ((x - rect.x) / rect.width) * part.width;
    const v = part.y + ((y - rect.y) / rect.height) * part.height;
    return rayFrom(inverse(this.toCamera), this.optics.direction(u, v));
  }

  override readonly seen = (x: number, y: number, z: number): readonly [number, number] | null => {
    const at = this.toScreen([x, y, z]);
    return at && this.unit(...at);
  };
}

/**
 * Sees the scan as a camera did.
 *
 * @param camera With the way from the scan to across, down and depth in pixels.
 * @param way From the positions to the scanner at the moment of the picture.
 * @param offset What was taken off the positions of the points.
 * @param part The part of the picture that is shown, in pixels.
 */
export function cameraLens(
  camera: { readonly matrix: Pose; readonly optics: Optics | null },
  way: Pose,
  offset: Vec,
  part: Rect,
  rect: Rect,
): Lens {
  const straight = straightLens(joined(camera.matrix, way), offset, part, rect);
  const { optics } = camera;
  const lens = optics
    ? new BentLens(straight, optics, shifted(way, offset, [0, 0, 0]), part)
    : straight;
  lens.isPicture = true;
  return lens;
}

function straightLens(matrix: Pose, offset: Vec, part: Rect, rect: Rect): Lens {
  const [across, down, deep] = [0, 4, 8].map((i) => {
    const row = matrix.slice(i, i + 4) as [number, number, number, number];
    return [...row.slice(0, 3), row[3] + dot(row.slice(0, 3) as unknown as Vec, offset)];
  }) as [number[], number[], number[]];
  const [near, far] = [0.1, 1000];
  const x = across.map((v, i) => ((v - part.x * deep[i]!) / part.width) * 2 - deep[i]!);
  const y = down.map((v, i) => deep[i]! - ((v - part.y * deep[i]!) / part.height) * 2);
  const z = deep.map((v, i) => (v * (far + near) - (i === 3 ? 2 * far * near : 0)) / (far - near));
  picturing.projectionMatrix.set(...([...x, ...y, ...z, ...deep] as Parameters<Matrix4["set"]>));
  return new Lens(picturing, rect);
}

/** The three views of the selected box. Numbers are its axes: 0 length, 1 width, 2 height. */
export const SIDES = {
  // Across and up on the screen, and the axis that points at the viewer.
  top: { title: "From above", right: [1, -1], up: [0, 1], turns: 2 },
  side: { title: "From the side", right: [0, 1], up: [2, 1], turns: 1 },
  front: { title: "From the front", right: [1, 1], up: [2, 1], turns: 0 },
} as const satisfies Record<
  string,
  { title: string; right: [number, 1 | -1]; up: [number, 1 | -1]; turns: 0 | 1 | 2 }
>;
export type Side = keyof typeof SIDES;
/** The parts of the window: the large view, three around the box, and what a camera saw. */
export type Pane = Side | "main" | "camera";
export const SIDE_NAMES = Object.keys(SIDES) as Side[];

const sideCameras = Object.fromEntries(
  SIDE_NAMES.map((name) => [name, new OrthographicCamera(-1, 1, 1, -1, 0, 200)]),
) as Record<Side, OrthographicCamera>;

/** Looks at a box from one side. A box as high as span fills the view from top to bottom. */
export function sideLens(name: Side, box: Box, span: number, rect: Rect): Lens {
  const axes = axesOf(box);
  const { right, up } = SIDES[name];
  const [r, u] = [add([0, 0, 0], axes[right[0]]!, right[1]), axes[up[0]]!];
  const back = new Vector3(...r).cross(new Vector3(...u));
  const camera = sideCameras[name];
  const half = span / 2;
  camera.left = (-half * rect.width) / rect.height;
  camera.right = -camera.left;
  camera.top = half;
  camera.bottom = -half;
  camera.updateProjectionMatrix();
  camera.matrixAutoUpdate = false;
  camera.matrix.makeBasis(new Vector3(...r), new Vector3(...u), back);
  camera.matrix.setPosition(new Vector3(...box.center).addScaledVector(back, 100));
  return new Lens(camera, rect);
}
