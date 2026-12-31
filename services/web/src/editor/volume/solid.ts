/** What is marked in a scan, seen as solid things from any side. */
import type { Label } from "../types";
import { isTrack } from "../types";
import type { Header } from "./copy";
import { columnsOf, stackOf } from "./cut";
import { spacingOf } from "./planes";
import { cover, programOf } from "./screen";
import { isArea } from "./stack";

const MOST = 112; // cells along the longest side, which is as fine as a small view can show

type Color = readonly [red: number, green: number, blue: number];
type Direction = readonly [left: number, back: number, up: number];

/** Where the axes of a file go in the patient. Without that, as it lies on the screen. */
const TOWARD: Record<string, Direction> = {
  L: [1, 0, 0],
  R: [-1, 0, 0],
  P: [0, 1, 0],
  A: [0, -1, 0],
  S: [0, 0, 1],
  I: [0, 0, -1],
};

export interface Solid {
  /** How much of each cell is filled, with its color multiplied by that. */
  cells: Uint8Array;
  size: readonly [number, number, number];
  /** Millimeters along each axis of the file. */
  sides: readonly [number, number, number];
}

/** The part of the scan that holds labels, in coarser cells. Null when nothing is marked. */
export function solidOf(
  labels: readonly Label[],
  header: Header,
  colorOf: (label: Label) => Color,
): Solid | null {
  const found: { color: Color; slices: [n: number, columns: Int32Array][] }[] = [];
  const low = [Infinity, Infinity, Infinity];
  const high = [0, 0, 0];
  for (const label of labels) {
    if (!isTrack(label.data)) continue;
    const slices: [number, Int32Array][] = [];
    for (const [n, { shape, hidden }] of stackOf(label.data, header.slices)) {
      if (hidden || !isArea(shape)) continue;
      const columns = columnsOf(shape, header.width, header.height);
      if (!columns.length) continue;
      slices.push([n, columns]);
      [low[2], high[2]] = [Math.min(low[2]!, n), Math.max(high[2]!, n + 1)];
      for (let i = 0; i < columns.length; i += 3) {
        low[0] = Math.min(low[0]!, columns[i]!);
        high[0] = Math.max(high[0]!, columns[i]! + 1);
        low[1] = Math.min(low[1]!, columns[i + 1]!);
        high[1] = Math.max(high[1]!, columns[i + 2]!);
      }
    }
    if (slices.length) found.push({ color: colorOf(label), slices });
  }
  if (!found.length) return null;

  const spacing = spacingOf(header);
  const longest = Math.max(...spacing.map((s, axis) => (high[axis]! - low[axis]!) * s));
  // Whole voxels in each cell, and an empty cell at every side, so that everything is closed.
  const by = spacing.map((s) => Math.max(1, Math.ceil(longest / MOST / s)));
  const size = by.map((n, axis) => Math.ceil((high[axis]! - low[axis]!) / n) + 2);
  const [w, h, d] = size as [number, number, number];
  const sums = new Uint32Array(w * h * d * 4);
  for (const { color, slices } of found)
    for (const [n, columns] of slices) {
      const slice = (Math.floor((n - low[2]!) / by[2]!) + 1) * w * h;
      for (let i = 0; i < columns.length; i += 3) {
        const x = Math.floor((columns[i]! - low[0]!) / by[0]!) + 1;
        for (let y = columns[i + 1]!; y < columns[i + 2]!; y++) {
          const cell = (slice + (Math.floor((y - low[1]!) / by[1]!) + 1) * w + x) * 4;
          sums[cell]! += color[0];
          sums[cell + 1]! += color[1];
          sums[cell + 2]! += color[2];
          sums[cell + 3]! += 255;
        }
      }
    }
  const full = by[0]! * by[1]! * by[2]!;
  const cells = new Uint8Array(sums.length);
  for (let i = 0; i < sums.length; i += 4) {
    const all = Math.max(full, sums[i + 3]! / 255); // several labels can lie on each other
    for (let c = 0; c < 4; c++) cells[i + c] = Math.round(sums[i + c]! / all);
  }
  const sides = size.map((n, axis) => n * by[axis]! * spacing[axis]!);
  return { cells, size: [w, h, d], sides: sides as [number, number, number] };
}

const VERTEX = `#version 300 es
in vec2 corner; out vec2 at;
void main() { at = corner; gl_Position = vec4(corner, 0.0, 1.0); }`;

// Goes along a line of sight until half of a cell is filled, and shades it as if a lamp was
// beside the eye.
const FRAGMENT = `#version 300 es
precision highp float; precision highp sampler3D;
uniform sampler3D cells; uniform mat3 turned; uniform mat3 axes; uniform vec3 sides;
uniform vec2 shape; uniform float radius; uniform vec3 cell;
in vec2 at; out vec4 color;
vec3 place(vec3 p) { return (p * axes) / sides + 0.5; }
float full(vec3 p) { return texture(cells, p).a; }
void main() {
  vec3 side = turned[0], ahead = turned[1], up = turned[2];
  vec3 from = radius * (at.x * shape.x * side + at.y * shape.y * up - ahead);
  float stride = 2.0 * radius / 220.0;
  float t = 0.0; bool hit = false;
  for (int i = 0; i < 220; i++, t += stride) if (full(place(from + ahead * t)) > 0.5) { hit = true; break; }
  if (!hit) { color = vec4(0.0); return; }
  float a = t - stride, b = t;
  for (int i = 0; i < 6; i++) { float m = 0.5 * (a + b); if (full(place(from + ahead * m)) > 0.5) b = m; else a = m; }
  vec3 p = place(from + ahead * b);
  vec3 slope = vec3(0.0);
  for (int k = 1; k < 3; k++) {
    vec3 e = cell * float(k);
    slope += vec3(full(p - vec3(e.x, 0, 0)) - full(p + vec3(e.x, 0, 0)),
                  full(p - vec3(0, e.y, 0)) - full(p + vec3(0, e.y, 0)),
                  full(p - vec3(0, 0, e.z)) - full(p + vec3(0, 0, e.z))) / float(k);
  }
  vec3 out_ = normalize(axes * (slope / (cell * sides)) + 1e-6);
  vec4 found = texture(cells, p + slope * cell * -0.6);
  vec3 paint = found.a > 0.05 ? found.rgb / found.a : texture(cells, p).rgb * 2.0;
  vec3 lamp = normalize(-ahead + 0.35 * up - 0.25 * side);
  float light = 0.32 + 0.72 * max(0.0, dot(out_, lamp));
  color = vec4(paint * light, 1.0);
}`;

/** Draws them on a canvas of its own. */
export class SolidView {
  private readonly gl: WebGL2RenderingContext;
  private readonly program: WebGLProgram;
  private readonly axes: number[];
  private solid: Solid | null = null;

  constructor(canvas: HTMLCanvasElement, { letters }: Header) {
    const gl = canvas.getContext("webgl2", { premultipliedAlpha: true });
    if (!gl) throw new Error("This browser cannot draw in three dimensions");
    this.gl = gl;
    this.program = programOf(gl, VERTEX, FRAGMENT);
    // biome-ignore lint/correctness/useHookAtTopLevel: not a hook of React
    gl.useProgram(this.program);
    cover(gl);
    const toward = (letter: string | undefined, usual: Direction) => TOWARD[letter ?? ""] ?? usual;
    this.axes = [
      ...toward(letters?.right, TOWARD.L!),
      ...toward(letters?.bottom, TOWARD.P!),
      ...toward(letters?.last, TOWARD.S!),
    ];
  }

  show(solid: Solid | null): void {
    this.solid = solid;
    if (!solid) return;
    const { gl } = this;
    gl.deleteTexture(gl.getParameter(gl.TEXTURE_BINDING_3D));
    gl.bindTexture(gl.TEXTURE_3D, gl.createTexture());
    for (const side of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R])
      gl.texParameteri(gl.TEXTURE_3D, side, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    const [w, h, d] = solid.size;
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, w, h, d, 0, gl.RGBA, gl.UNSIGNED_BYTE, solid.cells);
  }

  /** @param around In radians, from the front of the patient. @param above How far from above. */
  draw(width: number, height: number, around: number, above: number): void {
    const { gl, solid, program } = this;
    if (gl.canvas.width !== width || gl.canvas.height !== height)
      [gl.canvas.width, gl.canvas.height] = [width, height];
    gl.viewport(0, 0, width, height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (!solid) return;
    const [ca, sa, cb, sb] = [Math.cos(around), Math.sin(around), Math.cos(above), Math.sin(above)];
    const at = (name: string) => gl.getUniformLocation(program, name);
    // What is to the right, ahead and up for somebody who looks at it.
    const turned = [ca, sa, 0, -sa * cb, ca * cb, -sb, -sa * sb, ca * sb, cb];
    gl.uniformMatrix3fv(at("turned"), false, turned);
    gl.uniformMatrix3fv(at("axes"), false, this.axes);
    gl.uniform3fv(at("sides"), solid.sides);
    gl.uniform3fv(
      at("cell"),
      solid.size.map((n) => 1 / n),
    );
    gl.uniform1f(at("radius"), Math.hypot(...solid.sides) / 2);
    const least = Math.min(width, height);
    gl.uniform2f(at("shape"), width / least, height / least);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  destroy(): void {
    this.gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
}
