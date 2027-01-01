/** Draws the points and the grid on the graphics card. */
import {
  BufferAttribute,
  BufferGeometry,
  Color,
  LineBasicMaterial,
  LineSegments,
  Matrix4,
  Points,
  Scene,
  ShaderMaterial,
  Vector2,
  Vector3,
  WebGLRenderer,
} from "three";
import { type Cloud, runsNear } from "./cloud";
import { axesOf, type Box, type Pose, placed, STILL, within } from "./cuboid";
import type { Lens } from "./eye";

export type Coloring = "height" | "intensity" | "color";

/** How points look. */
export interface PointLook {
  color: Coloring;
  /** In CSS pixels. */
  size: number;
  /** What gets the first and the last color: meters, or the strength from 0 to 1. */
  low: number;
  high: number;
}

/** What a scan can be colored by. */
export const coloringsOf = ({ intensity, color }: Cloud): Coloring[] => [
  "height",
  ...(intensity ? ["intensity" as const] : []),
  ...(color ? ["color" as const] : []),
];

/** Just below the ground to the top of a car. For landscapes, everything. */
export function usualRange(
  cloud: Cloud,
  color: Coloring,
  level: number,
  street: boolean,
): Pick<PointLook, "low" | "high"> {
  if (color !== "height") return { low: 0, high: 1 };
  const { positions, count } = cloud;
  const step = Math.max(1, Math.floor(count / 20_000)) * 3;
  const heights: number[] = [];
  for (let i = 2; i < count * 3; i += step) heights.push(positions[i]!);
  heights.sort((a, b) => a - b);
  const at = (share: number) => heights[Math.floor((heights.length - 1) * share)]!;
  const [low, high] = [at(0.02), at(0.98)];
  if (!street && high - low > 15) return { low, high };
  return { low: level - 0.3, high: Math.min(level + 3, cloud.max[2]) };
}

export const BACKGROUND = "#131418";
const GRID = "#2c2e36";
const OTHERS = 0.6; // how bright points of other scans are
const KEPT = 30; // scans in the memory of the graphics card

/** The points of a scan: all of them, and those near the selected box, as runs of the same. */
interface Geometry {
  all: BufferGeometry;
  close: BufferGeometry;
  owners: BufferAttribute;
}

const VERTEX = /* glsl */ `
attribute vec4 tint;
attribute vec4 owner; // the color of the class whose box a point is in
attribute float gone; // 1 for a point that is left out
attribute float base; // the height that counts as 0
uniform float faint;
uniform int coloring;
uniform vec2 range;
uniform float size;
uniform mat4 toBox; // from positions to a box that reaches from -1 to 1
uniform vec3 around; // how far around the box points are drawn, per axis; 0 is everywhere
uniform bool boxed;
varying vec3 shade;

vec3 scale(float t) {
  const vec3 a = vec3(0.20, 0.25, 0.40), b = vec3(0.24, 0.47, 0.60);
  const vec3 c = vec3(0.55, 0.70, 0.62), d = vec3(0.95, 0.89, 0.72);
  return t < 0.33 ? mix(a, b, t * 3.0) : t < 0.67 ? mix(b, c, t * 3.0 - 1.0) : mix(c, d, t * 3.0 - 2.0);
}

void main() {
  vec4 at = modelMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * viewMatrix * at;
  float near = clamp(24.0 / gl_Position.w, 0.8, 2.0);
  gl_PointSize = size * (projectionMatrix[3][3] == 1.0 ? 1.0 : near);
  float value = coloring == 0 ? at.z - base : tint.a;
  shade = coloring == 2
    ? pow(tint.rgb, vec3(0.8))
    : scale(clamp((value - range.x) / max(range.y - range.x, 1e-3), 0.0, 1.0));
  shade = mix(shade, owner.rgb, owner.a * 0.8) * faint;
  if (gone > 0.5) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  if (!boxed) return;
  vec3 place = abs((toBox * at).xyz);
  bool inside = all(lessThanEqual(place, vec3(1.0)));
  if (around.x > 0.0) {
    if (any(greaterThan(place, around))) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    shade = inside ? mix(shade, vec3(1.0), 0.75) : shade * 0.75;
  } else if (inside) shade = mix(shade, vec3(1.0), 0.6);
}`;

const FRAGMENT = /* glsl */ `
varying vec3 shade;
void main() { gl_FragColor = vec4(shade, 1.0); }`;

/** @param faint How bright the points are, less than 1 for those of other scans. */
const material = (faint = 1) =>
  new ShaderMaterial({
    vertexShader: VERTEX,
    fragmentShader: FRAGMENT,
    uniforms: {
      coloring: { value: 0 },
      range: { value: new Vector2(0, 1) },
      size: { value: 2 },
      toBox: { value: new Matrix4() },
      around: { value: new Vector3() },
      boxed: { value: false },
      faint: { value: faint },
    },
  });

/** Whether a graphics card can be used at all. three only throws after writing to the console. */
export const hasGraphics = (): boolean =>
  document.createElement("canvas").getContext("webgl2") !== null;

export class PointScene {
  readonly renderer: WebGLRenderer;
  private readonly everything = new Scene();
  private readonly nearby = new Scene();
  private readonly allLook = material();
  private readonly closeLook = material();
  private readonly otherLook = material(OTHERS);
  private readonly otherCloseLook = material(OTHERS);
  private readonly points = new Points(new BufferGeometry(), this.allLook);
  private readonly some = new Points(new BufferGeometry(), [this.closeLook]);
  /** What the graphics card knows, the scan that was drawn last at the end. */
  private readonly known = new Map<Cloud, Geometry>();
  /** Scans before and after this one. */
  private others: { cloud: Cloud; back: Pose; points: Points; some: Points }[] = [];
  private readonly grid = new LineSegments(
    new BufferGeometry(),
    new LineBasicMaterial({ color: GRID }),
  );

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new WebGLRenderer({ canvas, powerPreference: "high-performance" });
    this.prepare();
    for (const object of [this.points, this.some, this.grid]) object.frustumCulled = false;
    this.everything.add(this.grid, this.points);
    this.nearby.add(this.some);
  }

  /** Also needed when the browser gives the graphics card back: it forgot all settings. */
  prepare(): void {
    this.renderer.setClearColor(BACKGROUND);
    this.renderer.setScissorTest(true);
  }

  private geometryOf(cloud: Cloud): Geometry {
    let known = this.known.get(cloud);
    if (!known) {
      const [all, close] = [new BufferGeometry(), new BufferGeometry()];
      const owners = new BufferAttribute(new Uint8Array(cloud.count * 4), 4, true);
      const positions = new BufferAttribute(cloud.positions, 3);
      const tints = new BufferAttribute(cloud.tints, 4, true);
      const gone = cloud.gone && new BufferAttribute(cloud.gone, 1);
      const base = cloud.base && new BufferAttribute(cloud.base, 1);
      for (const geometry of [all, close]) {
        geometry.setAttribute("position", positions);
        geometry.setAttribute("tint", tints);
        geometry.setAttribute("owner", owners);
        if (gone) geometry.setAttribute("gone", gone);
        if (base) geometry.setAttribute("base", base);
      }
      known = { all, close, owners };
    }
    this.known.delete(cloud);
    this.known.set(cloud, known);
    return known;
  }

  setCloud(cloud: Cloud): void {
    const { all, close } = this.geometryOf(cloud);
    this.points.geometry = all;
    this.some.geometry = close;
    for (const [old, { all, close }] of this.known) {
      if (this.known.size <= KEPT) break;
      if (old === cloud || this.others.some((o) => o.cloud === old)) continue;
      for (const geometry of [all, close]) geometry.dispose();
      this.known.delete(old);
    }
  }

  /**
   * Draws other scans as well.
   *
   * @param others With the way from each of them to the scan that is shown, and back.
   */
  setOthers(others: { cloud: Cloud; way: Pose; back: Pose }[]): void {
    for (const { points, some } of this.others) {
      this.everything.remove(points);
      this.nearby.remove(some);
    }
    this.others = others.map(({ cloud, way, back }) => {
      const { all, close } = this.geometryOf(cloud);
      const points = new Points(all, this.otherLook);
      const some = new Points(close, [this.otherCloseLook]);
      for (const object of [points, some]) {
        object.frustumCulled = false;
        object.matrixAutoUpdate = false;
        object.matrix.set(...([...way, 0, 0, 0, 1] as Parameters<Matrix4["set"]>));
      }
      this.everything.add(points);
      this.nearby.add(some);
      return { cloud, back, points, some };
    });
  }

  /** Gives the points in each box the color of its class. */
  setOwners(cloud: Cloud, marks: readonly { box: Box; color: string }[]): void {
    const { owners } = this.geometryOf(cloud);
    const colors = owners.array as Uint8Array;
    colors.fill(0);
    const { positions: p } = cloud;
    for (const { box, color } of marks) {
      const { r, g, b } = new Color(color).convertLinearToSRGB();
      const paint = [r * 255, g * 255, b * 255, 255];
      const inside = within(box);
      const reach = Math.hypot(...box.size) / 2;
      for (const [start, count] of runsNear(cloud, box.center[0], box.center[1], reach))
        for (let i = start; i < start + count; i++)
          if (inside(p[i * 3]!, p[i * 3 + 1]!, p[i * 3 + 2]!)) colors.set(paint, i * 4);
    }
    owners.needsUpdate = true;
  }

  /** Leaves out the points that are marked as gone. */
  setGone(cloud: Cloud): void {
    const gone = this.geometryOf(cloud).all.getAttribute("gone");
    if (gone) (gone as BufferAttribute).needsUpdate = true;
  }

  /** Lines on the ground. */
  setGrid(lines: Float32Array): void {
    this.grid.geometry.dispose();
    this.grid.geometry = new BufferGeometry().setAttribute(
      "position",
      new BufferAttribute(lines, 3),
    );
  }

  resize(width: number, height: number): void {
    this.renderer.setPixelRatio(window.devicePixelRatio || 1);
    this.renderer.setSize(width, height, false);
  }

  private get looks() {
    return [this.allLook, this.closeLook, this.otherLook, this.otherCloseLook];
  }

  setLook({ color, size, low, high }: PointLook): void {
    for (const { uniforms } of this.looks) {
      uniforms.coloring!.value = ["height", "intensity", "color"].indexOf(color);
      uniforms.range!.value.set(low, high);
      uniforms.size!.value = size * this.renderer.getPixelRatio();
    }
  }

  /** Marks the points in a box, and gets those around it ready for the side views. */
  setBox(cloud: Cloud, box: Box | null, reach: number): void {
    for (const { uniforms } of this.looks) {
      uniforms.boxed!.value = box !== null;
      if (!box) continue;
      const axes = axesOf(box).map((axis, i) =>
        new Vector3(...axis).multiplyScalar(2 / box.size[i]!),
      ) as [Vector3, Vector3, Vector3];
      const center = new Vector3(...box.center);
      const rows = axes.flatMap((axis) => [axis.x, axis.y, axis.z, -axis.dot(center)]);
      uniforms.toBox!.value.fromArray([...rows, 0, 0, 0, 1]).transpose();
    }
    const here = { cloud, back: STILL, some: this.some };
    for (const { cloud, back, some } of [here, ...this.others]) {
      some.geometry.clearGroups();
      if (!box) continue;
      const [x, y] = placed(back, box.center);
      for (const [start, count] of runsNear(cloud, x, y, reach))
        some.geometry.addGroup(start, count, 0);
    }
  }

  private aim(lens: Lens, height: number): void {
    const { x, y, width, height: tall } = lens.rect;
    this.renderer.setViewport(x, height - y - tall, width, tall);
    this.renderer.setScissor(x, height - y - tall, width, tall);
  }

  /** Empties the canvas. Without it, the last view of the whole scan stays behind other views. */
  clear(width: number, height: number): void {
    this.renderer.setScissor(0, 0, width, height);
    this.renderer.clear();
  }

  /** @param few Draws only a sample, to stay fast while the view moves. */
  drawMain(lens: Lens, height: number, cloud: Cloud, few: boolean): void {
    this.aim(lens, height);
    this.points.geometry.setDrawRange(0, few ? cloud.sample : cloud.count);
    for (const { cloud, points } of this.others)
      points.geometry.setDrawRange(0, few ? cloud.sample : cloud.count);
    this.renderer.render(this.everything, lens.camera);
  }

  /** @param around How far around the box points are shown, in halves of its size. */
  drawSide(lens: Lens, height: number, around: readonly [number, number, number]): void {
    this.aim(lens, height);
    for (const look of [this.closeLook, this.otherCloseLook]) {
      look.uniforms.around!.value.set(...around);
      look.uniformsNeedUpdate = true;
    }
    this.renderer.render(this.nearby, lens.camera);
  }

  destroy(): void {
    for (const { all, close } of this.known.values()) {
      all.dispose();
      close.dispose();
    }
    for (const thing of [this.grid.geometry, this.grid.material, ...this.looks]) thing.dispose();
    this.renderer.dispose();
  }
}
