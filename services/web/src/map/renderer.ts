/**
 * Draws the points and the ground below them with WebGL2.
 *
 * The places stay in the graphics card. A point has one byte for its color, a number in a palette,
 * and one byte of flags, so coloring a million points differently sends one megabyte and no more.
 *
 * A frame has three passes. The first counts the points into a texture smaller than the window and
 * blurs it, which costs the same for any number of points except for counting them. The
 * second draws the ground and its outlines from that. The third draws the points, those that are
 * marked or selected last. The first is left out while the picture it made still fits.
 */
import { type Bits, has } from "./bits";
import type { Point, Size, View } from "./camera";
import { type Colors, toBytes } from "./colors";
import { FULL, type MapPoints } from "./find";

const HIDDEN = 1;
const FADED = 2;
const MARKED = 4;
const SELECTED = 8;
/** Is drawn as a picture instead, but counts for the ground. */
const PICTURED = 16;
/** Was not on the map before this one, or is not on it any more. */
const ARRIVING = 32;
const LEAVING = 64;

/** The last points leave after this share of the time, so that a crowd is a swarm and no block. */
const LATE = 0.22;
const TURNS = 16;

/** From this many points on, the ground is moved along while the view moves, and drawn anew later. */
const MANY = 150_000;
const MANY_ON_PHONE = 20_000;
const coarse = () => window.matchMedia?.("(pointer: coarse)").matches ?? false;

/**
 * Pixels of the window for a cell of the density. A wide blur hides larger cells. Without a graphics
 * card it takes most of the time of a picture, and cells twice as wide cost an eighth.
 */
const cellFor = (spread: number) => (spread < 16 ? 2 : 4);

const HEAD = `#version 300 es
precision highp float;
precision highp int;
`;

/** What the counting and the drawing of points have in common. */
const PLACE = `${HEAD}
layout(location = 0) in vec2 place;
layout(location = 1) in vec2 before;
layout(location = 2) in uint code;
layout(location = 3) in uint flags;
uniform vec3 view;
uniform float aspect, blend;
bool is(uint flag) { return (flags & flag) != 0u; }
/** Pixels from the middle of the window, y upwards. */
vec2 where() {
  // The same as in along().
  float late = float(gl_VertexID % ${TURNS}) / ${TURNS}. * ${LATE};
  float t = clamp((blend - late) / (1. - ${LATE}), 0., 1.);
  t = t < .5 ? 4. * t * t * t : 1. - pow(2. - 2. * t, 3.) / 2.;
  vec2 to = place * vec2(1., 1. / aspect);
  vec2 at = is(${LEAVING}u) ? before : is(${ARRIVING}u) ? to : mix(before, to, t);
  return (at - view.xy) * view.z * vec2(1., -1.);
}
/** From 0 to 1, how much of a point is there that is on one of two maps only. */
float presence() {
  if (is(${LEAVING}u)) return 1. - smoothstep(0., .45, blend);
  return is(${ARRIVING}u) ? smoothstep(.55, 1., blend) : 1.;
}
void nowhere() { gl_Position = vec4(2., 2., 2., 1.); gl_PointSize = 1.; }
`;

/** Shares every point between the four texels around it, so that it does not jump from one to the next. */
const COUNT_POINTS = `${PLACE}
uniform vec2 texels;
uniform float cell;
flat out vec2 part;
flat out vec3 weight;
void main() {
  part = vec2(0.);
  weight = vec3(is(${FADED}u) ? .1 : 1., is(${MARKED}u) ? 1. : 0., is(${SELECTED}u) ? 1. : 0.) * presence();
  if (is(${HIDDEN}u)) { nowhere(); return; }
  vec2 at = where() / cell + texels * .5 - .5;
  part = fract(at);
  gl_Position = vec4((floor(at) + 1.) / texels * 2. - 1., 0., 1.);
  gl_PointSize = 2.;
}`;
const COUNT_COLOR = `${HEAD}
flat in vec2 part;
flat in vec3 weight;
out vec4 color;
void main() {
  vec2 share = mix(1. - part, part, vec2(step(.5, gl_PointCoord.x), step(gl_PointCoord.y, .5)));
  color = vec4(weight * share.x * share.y, 1.);
}`;

const WHOLE_WINDOW = `${HEAD}
out vec2 uv;
void main() {
  uv = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(uv * 2. - 1., 0., 1.);
}`;

/** One direction of a blur. Reading between two texels gives the sum of both in one go. */
const BLUR = `${HEAD}
in vec2 uv;
out vec4 color;
uniform sampler2D source;
uniform vec2 along;
uniform float spread;
void main() {
  vec3 sum = texture(source, uv).rgb;
  float reach = 3.3 * spread;
  for (float i = 1.; i < reach; i += 2.) {
    float a = exp(-i * i / (2. * spread * spread));
    float b = exp(-(i + 1.) * (i + 1.) / (2. * spread * spread));
    vec2 away = along * (i + b / (a + b));
    sum += (a + b) * (texture(source, uv + away).rgb + texture(source, uv - away).rgb);
  }
  color = vec4(sum, 1.);
}`;

const GROUND = `${HEAD}
in vec2 uv;
out vec4 color;
uniform sampler2D density;
uniform vec4 moved;
uniform vec3 base, low, high, line, need, accent;
uniform float strength, dark, thick, calm;
void main() {
  vec3 d = texture(density, (uv - .5) * moved.xy + .5 + moved.zw).rgb * strength;
  float v = log(1. + d.r * 2.6);
  float t = clamp(v / 2.6, 0., 1.);
  vec3 c = mix(base, low, smoothstep(0., .28, t));
  c = mix(c, high, smoothstep(.22, 1., t));
  // Outlines at even steps of the density: the outermost is the clearest, and where they would lie
  // too close to each other there are none.
  float steps = v * 1.55 + .42;
  float width = fwidth(steps);
  float l = 1. - smoothstep(0., 1.35 * thick, abs(fract(steps - .5) - .5) / max(width, 1e-5));
  float outer = 1. - step(1., steps - .5);
  l *= smoothstep(.46, .6, steps) * (1. - smoothstep(.25, .9, width * thick)) * mix(.45, 1., outer);
  c = mix(c, line, l * mix(.40, .34, dark) * (1. - calm));
  c = mix(c, need, clamp(log(1. + d.g * 3.) / 1.9, 0., 1.) * mix(.12, .15, dark));
  c = mix(c, accent, clamp(log(1. + d.b * 3.) / 1.9, 0., 1.) * mix(.10, .12, dark));
  // Too little to see, and enough to keep dark areas from showing steps.
  float noise = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(.06711056, .00583715))));
  color = vec4(c + (noise - .5) / 255., 1.);
}`;

const POINTS = `${PLACE}
layout(location = 4) in uint codeBefore;
uniform sampler2D palette;
uniform vec2 size;
uniform float dot, glow, sheer, top;
uniform vec3 need, accent;
flat out vec4 color;
flat out float radius, reach, ring, lit;
void main() {
  bool special = is(${MARKED | SELECTED}u);
  color = vec4(0.);
  radius = reach = ring = lit = 0.;
  if (is(${HIDDEN | PICTURED}u) || special != (top > .5)) { nowhere(); return; }
  // Where the other map has other colors, they change when most of the points are there.
  float turned = is(${LEAVING}u) ? 0. : smoothstep(.5, 1., blend);
  vec3 was = texelFetch(palette, ivec2(int(codeBefore), 1), 0).rgb;
  vec3 own = mix(was, texelFetch(palette, ivec2(int(code), 0), 0).rgb, turned);
  color = vec4(is(${MARKED}u) ? need : own, .8 * sheer);
  if (special) color.a = .96 * pow(sheer, .6);
  // In a crowd, rings would cover everything, so there the points themselves turn.
  bool ringed = is(${SELECTED}u) && sheer > .6;
  if (is(${SELECTED}u) && !ringed) color.rgb = mix(color.rgb, accent, .55);
  if (is(${FADED}u)) color.a *= .2;
  lit = is(${FADED}u) ? 0. : is(${MARKED}u) ? 1. : .4;
  color.a *= presence();
  lit *= presence();
  radius = dot * .5 * (special ? mix(.72, is(${MARKED}u) ? 1. : .82, sheer) : .72);
  // Smaller than a pixel, a point gets fainter instead.
  if (radius < .75) { color.a *= radius * radius / .5625; radius = .75; }
  ring = ringed ? max(radius * .36, 1.) : 0.;
  reach = max(mix(radius + 1., radius * 3.33, glow * step(.01, lit)), radius + 2. * ring + 1.);
  gl_Position = vec4(where() / size * 2., 0., 1.);
  gl_PointSize = reach * 2.;
}`;
const POINT_COLOR = `${HEAD}
flat in vec4 color;
flat in float radius, reach, ring, lit;
uniform vec3 accent;
uniform float glow;
out vec4 result;
void main() {
  float r = length(gl_PointCoord * 2. - 1.) * reach;
  float disc = 1. - smoothstep(radius - .5, radius + .5, r);
  float a = disc * color.a;
  vec3 c = color.rgb * a;
  // Light around points in the dark theme. In a crowd it covers what is below instead of adding up.
  float s = r / (radius * 3.33);
  s *= s;
  float light = lit * glow * max(0., 1. - s) * (.34 * exp(-6. * s) + .1 * exp(-2.4 * s));
  c += color.rgb * light * (1. - disc);
  float edge = ring * smoothstep(-.5, .5, r - radius - ring * .7)
    * (1. - smoothstep(-.5, .5, r - radius - ring * 1.9)) / max(ring, 1e-3);
  a += light * (1. - disc) * (1. - glow);
  result = vec4(mix(c, accent, edge), mix(a, 1., edge));
}`;

/** What every point has, in the order of the places in the shaders. */
const NUMBERS = ["place", "before", "code", "flags", "codeBefore"] as const;
type Numbers = (typeof NUMBERS)[number];
/** Only there while there is a map before this one. */
const OF_BEFORE: ReadonlySet<Numbers> = new Set(["before", "codeBefore"]);

/** The way from the map before this one. Those that leave come after the points of this map. */
interface Crossing {
  /** x and y with the width of the map as 1, for the points of this map and those that leave. */
  readonly places: Float32Array<ArrayBuffer>;
  readonly codes: Uint8Array<ArrayBuffer>;
  readonly origins: Int32Array;
  readonly leaving: Uint8Array<ArrayBuffer>;
  /** How many points there were, as `crowd` has it. */
  readonly crowd: number;
}

/** How far a point is when a share of the time has passed. */
export function along(n: number, share: number): number {
  const late = ((n % TURNS) / TURNS) * LATE;
  const t = Math.min(1, Math.max(0, (share - late) / (1 - LATE)));
  return t < 0.5 ? 4 * t ** 3 : 1 - (2 - 2 * t) ** 3 / 2;
}

interface Program {
  readonly program: WebGLProgram;
  /** Where the value of a uniform goes. */
  readonly at: (name: string) => WebGLUniformLocation | null;
}

interface Resources {
  readonly count: Program;
  readonly blur: Program;
  readonly ground: Program;
  readonly points: Program;
  readonly buffers: Record<Numbers | "top", WebGLBuffer>;
  readonly layout: WebGLVertexArrayObject;
  readonly nothing: WebGLVertexArrayObject;
  readonly palette: WebGLTexture;
  /** The density, and the other half of the blur. */
  readonly fields: readonly [Field, Field];
}

interface Field {
  readonly texture: WebGLTexture;
  readonly target: WebGLFramebuffer;
}

/** The view that a density texture was made for. */
interface Drawn {
  readonly view: View;
  readonly width: number;
  readonly height: number;
  readonly cell: number;
}

export interface Sets {
  /** The others are not there. */
  readonly shown: Bits | null;
  /** The others step back. */
  readonly bright: Bits | null;
  readonly marked: Bits | null;
  readonly selected: Bits | null;
}

export class Renderer {
  /** The size of a point in the last frame, in pixels of the window. */
  dot = 5;
  /** From 0 to 1 when the ground has no outlines, because pictures show already what is where. */
  calm = 0;
  /** Called when the graphics card is there again after the browser took it away. */
  onRestored: () => void = () => {};

  private readonly gl: WebGL2RenderingContext;
  private made: Resources | null = null;
  /** Whether textures can hold more than one byte, without which there is no ground. */
  private deep = false;

  private points: MapPoints = { count: 0, places: new Uint16Array(), aspect: 1 };
  private crossing: Crossing | null = null;
  private codes: Uint8Array<ArrayBuffer> = new Uint8Array();
  private flags: Uint8Array<ArrayBuffer> = new Uint8Array();
  private top: Uint32Array<ArrayBuffer> = new Uint32Array();
  /** The colors of now, and below them those of before. */
  private palette: Uint8Array<ArrayBuffer> = new Uint8Array(2048);
  private colors: Record<string, readonly number[]> = {};
  private dark = false;
  private shown = 0;
  private pictured: ReadonlySet<number> = new Set();

  private drawn: Drawn | null = null;
  private frames = 0;

  /** @throws When the browser has no WebGL2. */
  constructor(private readonly canvas: HTMLCanvasElement) {
    const gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      powerPreference: "high-performance",
    });
    if (!gl) throw new Error("This browser has no WebGL2.");
    this.gl = gl;
    canvas.addEventListener("webglcontextlost", (event) => {
      event.preventDefault(); // or the browser never gives it back
      this.made = null;
    });
    canvas.addEventListener("webglcontextrestored", () => {
      this.build();
      this.onRestored();
    });
    this.build();
  }

  destroy(): void {
    this.made = null;
    this.onRestored = () => {};
    // A page may have only so many of these at once, and the garbage collector is in no hurry.
    this.gl.getExtension("WEBGL_lose_context")?.loseContext();
  }

  // --- What is drawn ---------------------------------------------------------------------------

  /**
   * @param origins Where each point was among those before, or -1. Without it, points that are as
   *   many as before are the same ones.
   * @param share How far the points were on their way until now.
   */
  setPoints(points: MapPoints, origins: Int32Array | null, share: number): void {
    const { count, aspect, places } = this.points;
    const same = points.count === count && points.aspect === aspect && points.places !== places;
    this.crossing =
      origins || same
        ? this.cross(points, origins ?? Int32Array.from({ length: count }, (_, n) => n), share)
        : null;
    this.palette.copyWithin(1024, 0, 1024);
    this.uploadPalette();
    if (points.count !== count || origins) {
      this.codes = new Uint8Array(points.count);
      this.flags = new Uint8Array(points.count);
      this.top = new Uint32Array();
      this.pictured = new Set();
      this.shown = points.count;
    }
    this.points = points;
    this.uploadPoints();
    this.drawn = null;
  }

  private cross({ count }: MapPoints, origins: Int32Array, share: number): Crossing {
    const stays = new Uint8Array(this.points.count);
    for (const old of origins) if (old >= 0) stays[old] = 1;
    const left: number[] = [];
    stays.forEach((is, old) => {
      if (!is && !(this.flags[old]! & HIDDEN)) left.push(old);
    });
    const places = new Float32Array(2 * (count + left.length));
    const codes = new Uint8Array(count + left.length);
    const put = (old: number, n: number) => {
      if (old < 0) return;
      places.set(this.placeAt(old, share), 2 * n);
      codes[n] = this.codes[old]!;
    };
    origins.forEach(put);
    left.forEach((old, i) => {
      put(old, count + i);
    });
    const leaving = Uint8Array.from(left, (old) => (this.flags[old]! & FADED) | LEAVING);
    return { places, codes, origins, leaving, crowd: this.shown * this.points.aspect };
  }

  /** Where a point is after a share of the time, with the width of the map as 1. */
  placeAt(n: number, share: number): Point {
    const { points, crossing } = this;
    const x = points.places[2 * n]! / FULL;
    const y = points.places[2 * n + 1]! / FULL / points.aspect;
    if (!crossing || share === 1 || crossing.origins[n]! < 0) return [x, y];
    const [fromX, fromY] = [crossing.places[2 * n]!, crossing.places[2 * n + 1]!];
    const t = along(n, share);
    return [fromX + (x - fromX) * t, fromY + (y - fromY) * t];
  }

  /** Whether the points can move from where they were to where they are. */
  get canBlend(): boolean {
    return this.crossing !== null;
  }

  setCodes(codes: Uint8Array<ArrayBuffer>): void {
    this.codes = codes;
    this.upload("code", this.withLeaving(codes));
  }

  /** A byte for each point of this map, and then for each that leaves. */
  private withLeaving(own: Uint8Array<ArrayBuffer>, theirs?: Uint8Array): Uint8Array<ArrayBuffer> {
    const more = this.crossing?.leaving.length;
    if (!more) return own;
    const all = new Uint8Array(own.length + more);
    all.set(own);
    if (theirs) all.set(theirs, own.length);
    return all;
  }

  setSets({ shown, bright, marked, selected }: Sets): void {
    const { count } = this.points;
    const flags = new Uint8Array(count);
    const top: number[][] = [[], []];
    this.shown = 0;
    for (let n = 0; n < count; n++) {
      if (shown && !has(shown, n)) {
        flags[n] = HIDDEN;
        continue;
      }
      this.shown += 1;
      const isMarked = marked !== null && has(marked, n);
      const isSelected = selected !== null && has(selected, n);
      flags[n] =
        (bright && !has(bright, n) ? FADED : 0) |
        (isMarked ? MARKED : 0) |
        (isSelected ? SELECTED : 0);
      if (isMarked || isSelected) top[isMarked ? 1 : 0]!.push(n);
    }
    for (const n of this.pictured) flags[n]! |= PICTURED;
    this.crossing?.origins.forEach((old, n) => {
      if (old < 0) flags[n]! |= ARRIVING;
    });
    this.flags = flags;
    this.top = Uint32Array.from(top.flat());
    this.upload("flags", this.withLeaving(flags, this.crossing?.leaving));
    this.uploadTop();
    this.drawn = null;
  }

  /** Leaves out the points that are drawn as pictures. */
  setPictured(pictured: ReadonlySet<number>): void {
    const { gl, made, flags } = this;
    if (made) gl.bindBuffer(gl.ARRAY_BUFFER, made.buffers.flags);
    const turn = (n: number) => {
      flags[n]! ^= PICTURED;
      if (made) gl.bufferSubData(gl.ARRAY_BUFFER, n, flags, n, 1);
    };
    for (const n of pictured) if (!this.pictured.has(n)) turn(n);
    for (const n of this.pictured) if (!pictured.has(n)) turn(n);
    this.pictured = pictured;
  }

  setColors(colors: Colors, palette: readonly string[]): void {
    const { map, low, high, line, need, accent, point } = colors;
    const names = { base: map, low, high, line, need, accent };
    const bytes = toBytes(Object.values(names));
    this.colors = Object.fromEntries(
      Object.keys(names).map((name, i) => [
        name,
        Array.from(bytes.subarray(4 * i, 4 * i + 3), (byte) => byte / 255),
      ]),
    );
    this.dark = colors.dark;
    this.palette.set(toBytes(Array.from({ length: 256 }, (_, i) => palette[i] ?? point)));
    this.uploadPalette();
  }

  // --- A frame ---------------------------------------------------------------------------------

  /**
   * @param ratio Pixels of the screen for one of the window.
   * @param blend The share of the time that points have to come from where they were before.
   */
  draw(view: View, size: Size, ratio: number, moving: boolean, blend: number): void {
    const { gl, canvas, made } = this;
    if (!made || gl.isContextLost()) return;
    const [width, height] = [Math.round(size.width * ratio), Math.round(size.height * ratio)];
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    this.frames += 1;
    const look = this.lookAt(view, blend);
    if (this.deep && !this.fits(view, size, moving, blend))
      this.count(view, size, look.spread, blend);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, width, height);
    gl.disable(gl.BLEND);
    if (this.drawn) this.drawGround(made, view, size, look.strength, ratio);
    else {
      const [r, g, b] = this.colors.base!;
      gl.clearColor(r!, g!, b!, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    this.dot = look.dot;
    const { points } = made;
    this.bindPoints(points, view, blend);
    gl.bindTexture(gl.TEXTURE_2D, made.palette);
    gl.uniform2f(points.at("size"), size.width, size.height);
    gl.uniform1f(points.at("dot"), look.dot * ratio);
    gl.uniform1f(points.at("glow"), this.dark ? look.glow : 0);
    gl.uniform1f(points.at("sheer"), look.sheer);
    this.color(points, "need");
    this.color(points, "accent");
    gl.uniform1f(points.at("top"), 0);
    gl.drawArrays(gl.POINTS, 0, this.drawnNow(blend));
    if (this.top.length) {
      gl.uniform1f(points.at("top"), 1);
      gl.drawElements(gl.POINTS, this.top.length, gl.UNSIGNED_INT, 0);
    }
  }

  /** How many points there are to draw: those that leave as well, until they are gone. */
  private drawnNow(blend: number): number {
    return this.points.count + (blend < 1 ? (this.crossing?.leaving.length ?? 0) : 0);
  }

  /** How things look at this distance. The numbers were found by looking at maps of all sizes. */
  private lookAt({ scale }: View, blend: number) {
    const close = scale / 900;
    const now = this.shown * this.points.aspect;
    const before = this.crossing?.crowd ?? now;
    // 1 when points lie as close to each other as 2,100 of them on a map that fills a laptop.
    const crowd = Math.max((before + (now - before) * blend) / scale ** 2 / 0.004, 1e-6);
    const reach = Math.min(118, 26 + 36 * close);
    const below = (crowd * reach ** 2) / 62 ** 2;
    const sparse = Math.max(1, crowd ** -0.25); // few points may be larger
    const dot = Math.max(1.3, Math.min(15, 6.6 * sparse * close ** 0.42, 9.5 * crowd ** -0.45));
    return {
      /** Of the blur, in pixels of the window. */
      spread: reach / 3,
      strength: (0.16 * Math.min(close, 8) ** 0.55) / Math.max(1, below / 1.8),
      dot,
      /** Points on top of each other let each other through, so that crowds look like crowds. */
      sheer: Math.min(1, 80 / (crowd * dot ** 2)) ** 0.7,
      glow: Math.min(1, Math.max(0, 1 - Math.log(crowd / 7) / Math.log(6))),
    };
  }

  /** Whether the density that was counted last still does for this view. */
  private fits(view: View, size: Size, moving: boolean, blend: number): boolean {
    const { drawn } = this;
    if (!drawn) return false;
    const many = this.shown > (coarse() ? MANY_ON_PHONE : MANY);
    if (blend < 1 && !(many && this.frames % 6)) return false;
    const grown = view.scale / drawn.view.scale;
    if (grown !== 1 && !(many && moving && grown > 0.8 && grown < 1.25)) return false;
    const spare = (length: number, room: number, away: number) =>
      Math.abs(away) * drawn.view.scale + room / grown / 2 <= length / 2;
    return (
      spare(drawn.width, size.width, view.x - drawn.view.x) &&
      spare(drawn.height, size.height, view.y - drawn.view.y)
    );
  }

  private count(view: View, size: Size, spread: number, blend: number): void {
    const { gl } = this;
    const { count, blur, fields, nothing } = this.made!;
    // Around the window as well: points just outside of it matter inside, and the view can move.
    const margin = this.shown > MANY ? 280 : 120;
    const cell = cellFor(spread);
    const width = Math.ceil((size.width + 2 * margin) / cell);
    const height = Math.ceil((size.height + 2 * margin) / cell);
    const { drawn } = this;
    if (drawn?.cell !== cell || drawn.width !== width * cell || drawn.height !== height * cell) {
      for (const { texture } of fields) {
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null);
      }
    }
    this.drawn = { view, width: width * cell, height: height * cell, cell };
    gl.viewport(0, 0, width, height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fields[0].target);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    this.bindPoints(count, view, blend);
    gl.uniform2f(count.at("texels"), width, height);
    gl.uniform1f(count.at("cell"), cell);
    gl.drawArrays(gl.POINTS, 0, this.drawnNow(blend));

    gl.disable(gl.BLEND);
    gl.useProgram(blur.program);
    gl.bindVertexArray(nothing);
    gl.uniform1f(blur.at("spread"), spread / cell);
    for (const [from, to, x, y] of [
      [fields[0], fields[1], 1 / width, 0],
      [fields[1], fields[0], 0, 1 / height],
    ] as const) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, to.target);
      gl.bindTexture(gl.TEXTURE_2D, from.texture);
      gl.uniform2f(blur.at("along"), x, y);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
  }

  private drawGround(
    { ground, fields, nothing }: Resources,
    view: View,
    size: Size,
    strength: number,
    ratio: number,
  ): void {
    const { gl } = this;
    const { view: then, width, height } = this.drawn!;
    const shrunk = then.scale / view.scale;
    gl.useProgram(ground.program);
    gl.bindVertexArray(nothing);
    gl.bindTexture(gl.TEXTURE_2D, fields[0].texture);
    gl.uniform4f(
      ground.at("moved"),
      (size.width * shrunk) / width,
      (size.height * shrunk) / height,
      ((view.x - then.x) * then.scale) / width,
      ((then.y - view.y) * then.scale) / height,
    );
    for (const name of ["base", "low", "high", "line", "need", "accent"]) this.color(ground, name);
    gl.uniform1f(ground.at("strength"), strength);
    gl.uniform1f(ground.at("dark"), this.dark ? 1 : 0);
    gl.uniform1f(ground.at("calm"), this.calm);
    gl.uniform1f(ground.at("thick"), Math.max(1, ratio * 0.7));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private bindPoints(program: Program, view: View, blend: number): void {
    const { gl } = this;
    gl.useProgram(program.program);
    gl.bindVertexArray(this.made!.layout);
    gl.uniform3f(program.at("view"), view.x, view.y, view.scale);
    gl.uniform1f(program.at("aspect"), this.points.aspect);
    gl.uniform1f(program.at("blend"), blend);
  }

  private color(program: Program, name: string): void {
    this.gl.uniform3fv(program.at(name), this.colors[name]!);
  }

  // --- In the graphics card --------------------------------------------------------------------

  private build(): void {
    const { gl } = this;
    this.deep =
      !!gl.getExtension("EXT_color_buffer_float") ||
      !!gl.getExtension("EXT_color_buffer_half_float");
    const buffers = {
      place: gl.createBuffer(),
      before: gl.createBuffer(),
      code: gl.createBuffer(),
      flags: gl.createBuffer(),
      codeBefore: gl.createBuffer(),
      top: gl.createBuffer(),
    };
    const layout = gl.createVertexArray();
    gl.bindVertexArray(layout);
    for (const [at, name] of NUMBERS.entries()) {
      gl.bindBuffer(gl.ARRAY_BUFFER, buffers[name]);
      if (name === "place") gl.vertexAttribPointer(at, 2, gl.UNSIGNED_SHORT, true, 0, 0);
      else if (name === "before") gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
      else gl.vertexAttribIPointer(at, 1, gl.UNSIGNED_BYTE, 0, 0);
      if (!OF_BEFORE.has(name)) gl.enableVertexAttribArray(at);
    }
    // Every point has this until there is a map before this one.
    gl.vertexAttribI4ui(NUMBERS.indexOf("codeBefore"), 0, 0, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buffers.top);
    const texture = (filter: number) => {
      const made = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, made);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return made;
    };
    const field = (): Field => {
      const made = texture(gl.LINEAR);
      const target = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, target);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, made, 0);
      return { texture: made, target };
    };
    this.made = {
      count: this.compile(COUNT_POINTS, COUNT_COLOR),
      blur: this.compile(WHOLE_WINDOW, BLUR),
      ground: this.compile(WHOLE_WINDOW, GROUND),
      points: this.compile(POINTS, POINT_COLOR),
      buffers,
      layout,
      nothing: gl.createVertexArray(),
      palette: texture(gl.NEAREST),
      fields: [field(), field()],
    };
    this.drawn = null;
    this.uploadPoints();
    this.uploadPalette();
  }

  private uploadPoints(): void {
    const { gl, made, points, crossing } = this;
    if (!made) return;
    const places = new Uint16Array(2 * (points.count + (crossing?.leaving.length ?? 0)));
    places.set(points.places);
    this.upload("place", places);
    gl.bindVertexArray(made.layout);
    for (const name of OF_BEFORE) {
      const at = NUMBERS.indexOf(name);
      if (crossing) gl.enableVertexAttribArray(at);
      else gl.disableVertexAttribArray(at);
    }
    if (crossing) {
      this.upload("before", crossing.places);
      this.upload("codeBefore", crossing.codes);
    }
    this.upload("code", this.withLeaving(this.codes));
    this.upload("flags", this.withLeaving(this.flags, crossing?.leaving));
    this.uploadTop();
  }

  private compile(vertex: string, fragment: string): Program {
    const { gl } = this;
    const program = gl.createProgram();
    for (const [type, source] of [
      [gl.VERTEX_SHADER, vertex],
      [gl.FRAGMENT_SHADER, fragment],
    ] as const) {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost())
        throw new Error(gl.getShaderInfoLog(shader) ?? "A shader does not compile.");
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost())
      throw new Error(gl.getProgramInfoLog(program) ?? "The shaders do not fit together.");
    const places = new Map<string, WebGLUniformLocation | null>();
    const at = (name: string) => {
      if (!places.has(name)) places.set(name, gl.getUniformLocation(program, name));
      return places.get(name)!;
    };
    return { program, at };
  }

  private upload(name: Numbers, data: ArrayBufferView): void {
    if (!this.made) return;
    const { gl } = this;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.made.buffers[name]);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
  }

  private uploadTop(): void {
    if (!this.made) return;
    const { gl } = this;
    gl.bindVertexArray(this.made.layout);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.made.buffers.top);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, this.top, gl.STATIC_DRAW);
  }

  private uploadPalette(): void {
    if (!this.made) return;
    const { gl } = this;
    gl.bindTexture(gl.TEXTURE_2D, this.made.palette);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.palette);
  }
}
