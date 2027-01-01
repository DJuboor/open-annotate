/**
 * Draws a scan with the graphics card. It holds the measured values themselves, so another window
 * is another number for it and no new picture, and it cuts the other planes out of the slices.
 *
 * One hidden canvas draws every plane, and what it drew is copied to the canvas of the plane. A scan
 * beside another one is cut along the slices of that one, whatever its own direction.
 */
import type { StageSize } from "../canvas/stage";
import { type Header, paint, type Slice, type Window } from "./copy";
import { type Lead, led, turned } from "./lead";
import type { Place, Plane } from "./planes";

/** Bytes of slices on the graphics card. A phone has less room, and shows one plane only. */
const roomFor = () => (window.matchMedia("(pointer: coarse)").matches ? 96e6 : 700e6);
/** From here on people want to see the pixels: so many of the screen for one of the picture. */
const SQUARES = 40;

export type Shades = Pick<Window, "center" | "width"> & { inverted: boolean };
/** From the lowest to the highest value, both inclusive. */
export type Range = readonly [number, number];

const VERTEX = `#version 300 es
in vec2 corner;
void main() { gl_Position = vec4(corner, 0.0, 1.0); }`;

/** Voxels are read one by one and mixed here, because cards cannot mix whole numbers. */
const fragment = (color: boolean) => `#version 300 es
precision highp float;
precision highp int;
precision highp isampler2D;
precision highp ${color ? "sampler2DArray" : "isampler2DArray"};
uniform ${color ? "sampler2DArray" : "isampler2DArray"} slices;
uniform isampler2D places; // where in the array each slice is; below zero it is not there yet
uniform ivec3 size;
uniform vec3 origin, right, down; // from pixels of the screen to voxels
uniform float height;
uniform int fixedAxis; // 2 when it shows a slice as it is
uniform bool squares;
uniform int taps;
uniform vec4 shades; // slope, intercept, lowest, one over the width
uniform bool inverted;
uniform vec2 range; // values that get a color of their own, when the first is lower
uniform float heat; // how much it covers what is below, from dark red to white. 0 is gray
uniform bool numbers; // the stored values themselves, as two bytes
out vec4 result;

bool missing = false;

${color ? "vec3" : "float"} at(ivec3 p) {
  p = clamp(p, ivec3(0), size - 1);
  int place = texelFetch(places, ivec2(p.z, 0), 0).r;
  if (place < 0) { missing = true; return ${color ? "vec3(0.0)" : "0.0"}; }
  return ${color ? "texelFetch(slices, ivec3(p.xy, place), 0).rgb" : "float(texelFetch(slices, ivec3(p.xy, place), 0).r)"};
}

${color ? "vec3" : "float"} flatAt(vec3 p, int z) {
  vec2 q = p.xy - 0.5;
  ivec2 b = ivec2(floor(q));
  vec2 f = q - floor(q);
  return mix(mix(at(ivec3(b, z)), at(ivec3(b + ivec2(1, 0), z)), f.x),
             mix(at(ivec3(b + ivec2(0, 1), z)), at(ivec3(b + 1, z)), f.x), f.y);
}

${color ? "vec3" : "float"} value(vec3 p) {
  if (squares) return at(ivec3(floor(p)));
  if (fixedAxis == 2) return flatAt(p, int(floor(p.z)));
  float z = p.z - 0.5;
  return mix(flatAt(p, int(floor(z))), flatAt(p, int(floor(z)) + 1), z - floor(z));
}

void main() {
  vec2 s = vec2(gl_FragCoord.x, height - gl_FragCoord.y);
  vec3 p = origin + right * s.x + down * s.y;
  if (any(lessThan(p, vec3(0.0))) || any(greaterThanEqual(p, vec3(size)))) { result = vec4(0.0); return; }
  ${color ? "vec3" : "float"} sum = ${color ? "vec3(0.0)" : "0.0"};
  // Where many voxels fall on one pixel, the pixel shows all of them and not one by chance.
  for (int y = 0; y < taps; y++)
    for (int x = 0; x < taps; x++)
      sum += value(p + right * ((float(x) + 0.5) / float(taps) - 0.5) + down * ((float(y) + 0.5) / float(taps) - 0.5));
  ${color ? "" : "if (numbers && missing) { result = vec4(0.0, 0.0, 1.0, 1.0); return; }"}
  if (missing) { result = vec4(0.0); return; }
  sum /= float(taps * taps);
  ${
    color
      ? ""
      : `if (numbers) {
    float n = floor(sum + 0.5) + 32768.0;
    result = vec4(floor(n / 256.0) / 255.0, mod(n, 256.0) / 255.0, 0.0, 1.0);
    return;
  }`
  }
  ${
    color
      ? "vec3 gray = sum;"
      : "vec3 gray = vec3(clamp((sum * shades.x + shades.y - shades.z) * shades.w, 0.0, 1.0));"
  }
  if (heat > 0.0) {
    float cover = heat * smoothstep(0.0, 0.3, gray.x);
    result = vec4(clamp(gray * 2.6 - vec3(-0.25, 0.75, 1.6), 0.0, 1.0) * cover, cover);
    return;
  }
  gray = inverted ? 1.0 - gray : gray;
  ${
    color
      ? ""
      : `float value = sum * shades.x + shades.y;
  if (range.x < range.y && value >= range.x && value <= range.y)
    gray = mix(gray, vec3(0.1, 0.85, 0.95), 0.28);`
  }
  result = vec4(gray, 1.0);
}`;

const NAMES = [
  "slices",
  "places",
  "size",
  "origin",
  "right",
  "down",
  "height",
  "fixedAxis",
  "squares",
  "taps",
  "shades",
  "inverted",
  "range",
  "heat",
  "numbers",
] as const;

interface Card {
  gl: WebGL2RenderingContext;
  at: Record<(typeof NAMES)[number], WebGLUniformLocation | null>;
  /** How many slices fit. */
  most: number;
}

/** From pixels of the screen to voxels. */
interface Cut {
  origin: readonly number[];
  right: readonly number[];
  down: readonly number[];
  fixed: number;
  squares: boolean;
  taps: number;
}

const tapsFor = (voxels: number) => Math.max(1, Math.min(6, Math.ceil(voxels - 0.2)));

export function programOf(gl: WebGL2RenderingContext, vertex: string, code: string): WebGLProgram {
  const program = gl.createProgram();
  for (const [type, text] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, code],
  ] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, text);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.bindAttribLocation(program, 0, "corner");
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS))
    throw new Error(gl.getProgramInfoLog(program) ?? "The graphics card refused the program");
  return program;
}

/** Two triangles over everything. */
export function cover(gl: WebGL2RenderingContext): void {
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
}

/** Where a plane is drawn: a point of it is at point * scale + (x, y). */
export interface Framing {
  scale: number;
  tall?: number;
  x: number;
  y: number;
}

export class Screen {
  private readonly canvas = document.createElement("canvas");
  private card: Card | null = null;
  /** Which slice is where on the card. */
  private readonly places = new Map<number, number>();
  /** Without a card: the slice as a picture. */
  private readonly plain = document.createElement("canvas");
  private painted = "";
  /** So many columns and rows are one on the card, where it has too little room for all. */
  private step = 1;

  constructor(
    private readonly header: Header,
    /** The values of a slice, where the page has them. */
    private readonly now: (n: number) => Slice | undefined,
    /**
     * Bytes on the card for a scan beside another one. Its slices are all needed at once, so they
     * are kept coarser when they do not fit.
     */
    private readonly room?: number,
  ) {
    try {
      this.card = this.open();
    } catch {
      this.card = null;
    }
    this.canvas.addEventListener("webglcontextlost", () => {
      this.card = null;
      this.places.clear();
    });
  }

  destroy(): void {
    this.card?.gl.getExtension("WEBGL_lose_context")?.loseContext();
    this.card = null;
  }

  private open(): Card | null {
    const { slices, color } = this.header;
    const bytesFor = () => this.width * this.height * (color ? 4 : 2);
    while (this.room && !color && this.step < 8 && bytesFor() * slices > this.room) this.step *= 2;
    const { width, height } = this;
    const gl = this.canvas.getContext("webgl2", {
      antialias: false,
      depth: false,
      premultipliedAlpha: true,
    });
    if (!gl || Math.max(width, height) > gl.getParameter(gl.MAX_TEXTURE_SIZE)) return null;
    const most = Math.min(
      slices,
      gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS),
      Math.max(4, Math.floor((this.room ?? roomFor()) / bytesFor())),
    );
    const program = programOf(gl, VERTEX, fragment(color));
    // biome-ignore lint/correctness/useHookAtTopLevel: this is WebGL and no hook
    gl.useProgram(program);
    cover(gl);
    const at = Object.fromEntries(
      NAMES.map((name) => [name, gl.getUniformLocation(program, name)]),
    ) as Card["at"];
    const texture = (unit: number, target: number) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(target, gl.createTexture());
      for (const side of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER])
        gl.texParameteri(target, side, gl.NEAREST);
      for (const side of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T])
        gl.texParameteri(target, side, gl.CLAMP_TO_EDGE);
    };
    texture(1, gl.TEXTURE_2D);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.R16I,
      slices,
      1,
      0,
      gl.RED_INTEGER,
      gl.SHORT,
      new Int16Array(slices).fill(-1),
    );
    texture(0, gl.TEXTURE_2D_ARRAY);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, color ? gl.RGBA8 : gl.R16I, width, height, most);
    if (gl.getError()) return null; // there is not enough memory
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.uniform1i(at.slices, 0);
    gl.uniform1i(at.places, 1);
    gl.uniform3i(at.size, width, height, slices);
    return { gl, at, most };
  }

  /** The size of a slice on the card. */
  private get width(): number {
    return Math.floor(this.header.width / this.step);
  }
  private get height(): number {
    return Math.floor(this.header.height / this.step);
  }

  /** Without it only slices as they are can be shown. */
  get hasCard(): boolean {
    return !!this.card;
  }

  /** Other planes, and those of another scan, need every slice at once. */
  get hasPlanes(): boolean {
    return !!this.card && this.card.most >= this.header.slices;
  }

  get isFull(): boolean {
    return this.places.size >= this.header.slices;
  }

  /** How many slices can be there at once. */
  get most(): number {
    return this.card?.most ?? 40;
  }

  has(n: number): boolean {
    return this.card ? this.places.has(n) : this.now(n) !== undefined;
  }

  /** Puts a slice on the card, in place of the one that is furthest from where somebody is. */
  put(n: number, slice: Slice, at: number): void {
    const { card, places } = this;
    if (!card || places.has(n)) return;
    const { gl, most } = card;
    const { color } = this.header;
    const { width, height } = this;
    let place = places.size;
    if (place >= most) {
      let far = n;
      for (const k of places.keys()) if (Math.abs(k - at) >= Math.abs(far - at)) far = k;
      if (far === n) return;
      place = places.get(far)!;
      places.delete(far);
      this.note(far, -1);
    }
    const area = [0, 0, 0, place, width, height, 1] as const;
    gl.activeTexture(gl.TEXTURE0);
    if (color) {
      const pixels = new Uint8Array(width * height * 4);
      for (let i = 0, at = 0; i < pixels.length; i += 4, at += 3) {
        pixels[i] = slice[at]!;
        pixels[i + 1] = slice[at + 1]!;
        pixels[i + 2] = slice[at + 2]!;
      }
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, ...area, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    } else
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, ...area, gl.RED_INTEGER, gl.SHORT, this.coarse(slice));
    places.set(n, place);
    this.note(n, place);
  }

  private coarse(slice: Slice): Slice {
    const { step, width, height } = this;
    if (step < 2) return slice;
    const out = new Int16Array(width * height);
    for (let y = 0, i = 0; y < height; y++)
      for (let x = 0; x < width; x++, i++) {
        let sum = 0;
        for (let r = 0; r < step; r++)
          for (let c = 0; c < step; c++)
            sum += slice[(y * step + r) * this.header.width + x * step + c]!;
        out[i] = Math.round(sum / (step * step));
      }
    return out;
  }

  private note(n: number, place: number): void {
    const { gl } = this.card!;
    gl.activeTexture(gl.TEXTURE1);
    const value = new Int16Array([place]);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, n, 0, 1, 1, gl.RED_INTEGER, gl.SHORT, value);
  }

  /** Draws a plane at a place, as much of it as the canvas shows. */
  draw(
    ctx: CanvasRenderingContext2D,
    { width, height, ratio }: StageSize,
    plane: Plane,
    at: Place,
    { scale, tall = 1, x, y }: Framing,
    shades: Shades,
    range: Range | null = null,
  ): void {
    const [w, h] = [Math.round(width * ratio), Math.round(height * ratio)];
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (!w || !h) return;
    const { canvas } = this;
    if (!this.card) return this.drawPlain(ctx, ratio, at[2], { scale, tall, x, y }, shades);
    const slice = Math.floor(at[2]);
    const [sx, sy] = [scale * ratio, scale * tall * ratio];
    const origin: [number, number, number] = [at[0], at[1], slice + 0.5];
    const right: [number, number, number] = [0, 0, 0];
    const down: [number, number, number] = [0, 0, 0];
    const lay = (side: Plane["across"], start: number, step: number, length: number) => {
      origin[side.axis] = side.flipped ? length + start * step : -start * step;
      return side.flipped ? -step : step;
    };
    right[plane.across.axis] = lay(plane.across, x * ratio, 1 / sx, plane.width);
    down[plane.down.axis] = lay(plane.down, y * ratio, 1 / sy, plane.height);
    const taps = tapsFor(1 / Math.min(sx, sy));
    const squares = plane.fixed === 2 && Math.min(sx, sy) >= SQUARES;
    this.cut(w, h, { origin, right, down, fixed: plane.fixed, squares, taps }, shades, range);
    ctx.drawImage(canvas, 0, canvas.height - h, w, h, 0, 0, w, h);
  }

  /**
   * Draws what this scan shows at a slice of another one.
   *
   * @param lead From voxels of the other scan to voxels of this one.
   * @param heat With it, in colors over what is there already, which it covers so much.
   */
  drawAlong(
    ctx: CanvasRenderingContext2D,
    { width, height, ratio }: StageSize,
    lead: Lead,
    n: number,
    { scale, tall = 1, x, y }: Framing,
    shades: Shades,
    range: Range | null,
    heat = 0,
  ): void {
    const [w, h] = [Math.round(width * ratio), Math.round(height * ratio)];
    if (!w || !h || !this.card) return;
    const [sx, sy] = [scale * ratio, scale * tall * ratio];
    this.cut(w, h, this.along(lead, n, 1 / sx, 1 / sy, x * ratio, y * ratio), shades, range, heat);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    const { canvas } = this;
    ctx.drawImage(canvas, 0, canvas.height - h, w, h, 0, 0, w, h);
  }

  /**
   * The values of this scan at every voxel in a slice of another one. Null until all are here.
   * What lies outside of this scan has its lowest value.
   */
  valuesAlong(lead: Lead, n: number, width: number, height: number): Int16Array | null {
    if (!this.card) return null;
    const { gl, at } = this.card;
    gl.uniform1i(at.numbers, 1);
    const cut = { ...this.along(lead, n, 1, 1, 0, 0), taps: 1 };
    this.cut(width, height, cut, { center: 0, width: 1, inverted: false }, null);
    gl.uniform1i(at.numbers, 0);
    const bytes = new Uint8Array(width * height * 4);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
    const { lowest, slope, intercept } = this.header;
    const none = Math.round((lowest - intercept) / slope);
    const out = new Int16Array(width * height);
    for (let i = 0; i < out.length; i++) {
      const from = ((height - 1 - Math.floor(i / width)) * width + (i % width)) * 4; // from below
      if (bytes[from + 2]) return null;
      out[i] = bytes[from + 3] ? bytes[from]! * 256 + bytes[from + 1]! - 32768 : none;
    }
    return out;
  }

  private along(lead: Lead, n: number, across: number, down: number, x: number, y: number): Cut {
    const coarse = ([c, r, s]: readonly number[]) => [c! / this.step, r! / this.step, s!];
    const right = coarse(turned(lead, [across, 0, 0]));
    const below = coarse(turned(lead, [0, down, 0]));
    const most = Math.max(...[...right, ...below].map(Math.abs));
    const origin = coarse(led(lead, [-x * across, -y * down, n + 0.5]));
    return { origin, right, down: below, fixed: -1, squares: false, taps: tapsFor(most) };
  }

  private cut(w: number, h: number, cut: Cut, shades: Shades, range: Range | null, heat = 0): void {
    const { canvas, header } = this;
    const { gl, at: name } = this.card!;
    if (canvas.width < w || canvas.height < h) {
      canvas.width = Math.max(canvas.width, w);
      canvas.height = Math.max(canvas.height, h);
    }
    gl.viewport(0, 0, w, h);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform3fv(name.origin, cut.origin);
    gl.uniform3fv(name.right, cut.right);
    gl.uniform3fv(name.down, cut.down);
    gl.uniform1f(name.height, h);
    gl.uniform1i(name.fixedAxis, cut.fixed);
    gl.uniform1i(name.squares, cut.squares ? 1 : 0);
    gl.uniform1i(name.taps, cut.taps);
    gl.uniform1f(name.heat, heat);
    gl.uniform4f(
      name.shades,
      header.slope,
      header.intercept,
      shades.center - shades.width / 2,
      1 / (shades.width || 1),
    );
    gl.uniform1i(name.inverted, shades.inverted ? 1 : 0);
    gl.uniform2f(name.range, range?.[0] ?? 1, range?.[1] ?? 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private drawPlain(
    ctx: CanvasRenderingContext2D,
    ratio: number,
    z: number,
    { scale, tall = 1, x, y }: Framing,
    shades: Shades,
  ): void {
    const { plain, header } = this;
    const n = Math.floor(z);
    const slice = this.now(n);
    if (!slice) return;
    const key = `${n} ${shades.center} ${shades.width} ${shades.inverted}`;
    if (key !== this.painted) {
      [plain.width, plain.height] = [header.width, header.height];
      const into = plain.getContext("2d")!;
      const pixels = into.createImageData(header.width, header.height);
      paint(slice, { ...header, inverted: shades.inverted }, shades, pixels.data);
      into.putImageData(pixels, 0, 0);
      this.painted = key;
    }
    ctx.setTransform(ratio * scale, 0, 0, ratio * scale * tall, ratio * x, ratio * y);
    ctx.imageSmoothingEnabled = scale * ratio < SQUARES;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(plain, 0, 0);
  }
}
