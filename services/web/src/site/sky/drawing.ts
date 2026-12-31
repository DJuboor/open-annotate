/**
 * Draws the galaxies as themselves with WebGL2. Each is a tile of one sheet of pictures. They add
 * their light like pictures on a screen, so the black around one never covers another.
 */
import type { Size, View } from "@/map/camera";
import type { MapPoints } from "@/map/find";

/** Tiles in a row and rows of each sheet, as in SHEETS of site-galaxies.py. */
const FAR = [44, 43] as const;
const NEAR = [40, 24] as const;
const NEAR_SHEETS = 2;

const VERTEX = `#version 300 es
precision highp float;
layout(location = 0) in vec2 place;
layout(location = 1) in vec3 state;
uniform vec3 view;
uniform vec2 size;
uniform float aspect, side, blend;
out vec2 at;
out vec2 look;
flat out int tile;
void main() {
  tile = gl_InstanceID;
  // At first they lie in rows, as the sheet does when it covers the window as a picture. Then each
  // goes to its place in its own time.
  float width = max(size.x, size.y * ${FAR[0]}. / ${FAR[1]}.) / ${FAR[0]}.;
  vec2 row = (vec2(tile % ${FAR[0]}, tile / ${FAR[0]}) + .5 - vec2(${FAR[0]}, ${FAR[1]}) * .5) * width;
  vec2 sorted = (place * vec2(1., 1. / aspect) - view.xy) * view.z;
  float late = fract(sin(float(tile) * 12.9898) * 43758.5453);
  float share = clamp(blend * 1.5 - late * .5, 0., 1.);
  share = share * share * share * (share * (share * 6. - 15.) + 10.);
  vec2 way = sorted - row;
  vec2 middle = mix(row, sorted, share) + vec2(-way.y, way.x) * sin(share * 3.14159) * .16;
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  vec2 pixels = middle + (corner - .5) * mix(width, side, share) * state.z;
  gl_Position = vec4(pixels / size * vec2(2., -2.), 0., 1.);
  at = corner;
  look = state.xy;
}`;
const FRAGMENT = `#version 300 es
precision highp float;
precision highp sampler2DArray;
in vec2 at;
in vec2 look;
flat in int tile;
uniform sampler2D far;
uniform sampler2DArray near;
uniform float sharp;
uniform vec3 need;
out vec4 color;
void main() {
  ivec2 f = ivec2(${FAR[0]}, ${FAR[1]}), k = ivec2(${NEAR[0]}, ${NEAR[1]});
  vec3 c = texture(far, (vec2(tile % f.x, tile / f.x) + at) / vec2(f)).rgb;
  if (sharp > 0.) {
    int one = k.x * k.y, n = tile % one;
    vec3 close = texture(near, vec3((vec2(n % k.x, n / k.x) + at) / vec2(k), tile / one)).rgb;
    c = mix(c, close, sharp);
  }
  float light = max(c.r, max(c.g, c.b));
  // Its brightest part stays nearly white, so that a pink galaxy still looks like one.
  vec3 pink = min(need * light * 1.25 + light * light * light * .35, 1.);
  color = vec4(mix(c * .9, pink, look.x) * look.y, 1.);
}`;

export class Drawing {
  private readonly gl: WebGL2RenderingContext;
  private readonly program: WebGLProgram;
  /** Pictures for up close are there, and how much of them shows. */
  hasNear = false;
  sharp = 0;

  /** @throws When the browser has no WebGL2. */
  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly points: MapPoints,
    sheet: ImageBitmap,
    ground: readonly number[],
    need: readonly number[],
  ) {
    const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false });
    if (!gl) throw new Error("This browser has no WebGL2");
    this.gl = gl;
    const program = gl.createProgram();
    for (const [type, source] of [
      [gl.VERTEX_SHADER, VERTEX],
      [gl.FRAGMENT_SHADER, FRAGMENT],
    ] as const) {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS))
      throw new Error(gl.getProgramInfoLog(program) ?? "The galaxies cannot be drawn here");
    // biome-ignore lint/correctness/useHookAtTopLevel: not a hook
    gl.useProgram(program);
    this.program = program;

    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, points.places, gl.STATIC_DRAW);
    gl.vertexAttribPointer(0, 2, gl.UNSIGNED_SHORT, true, 0, 0);
    // The buffer of the states stays bound, for setStates.
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);
    for (const at of [0, 1]) {
      gl.enableVertexAttribArray(at);
      gl.vertexAttribDivisor(at, 1);
    }

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, sheet);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, gl.createTexture());
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, 1, 1, 1);

    gl.uniform1i(this.at("far"), 0);
    gl.uniform1i(this.at("near"), 1);
    gl.uniform1f(this.at("aspect"), points.aspect);
    gl.uniform3f(this.at("need"), need[0]!, need[1]!, need[2]!);
    gl.clearColor(ground[0]!, ground[1]!, ground[2]!, 1);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_COLOR);
  }

  destroy(): void {
    this.gl.getExtension("WEBGL_lose_context")?.loseContext();
  }

  private at(name: string): WebGLUniformLocation | null {
    return this.gl.getUniformLocation(this.program, name);
  }

  /** Takes the pictures for up close, two sheets of the same size. */
  setNear(sheets: ImageBitmap[]): void {
    const { gl } = this;
    const { width, height } = sheets[0]!;
    if (width > gl.getParameter(gl.MAX_TEXTURE_SIZE)) return;
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, gl.createTexture());
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, width, height, NEAR_SHEETS);
    sheets.forEach((sheet, layer) => {
      const [type, of] = [gl.UNSIGNED_BYTE, gl.RGBA];
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, layer, width, height, 1, of, type, sheet);
    });
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    this.hasNear = true;
  }

  /** @param states For each galaxy how pink it is, how much light it has, and how large it is. */
  setStates(states: Float32Array): void {
    this.gl.bufferData(this.gl.ARRAY_BUFFER, states, this.gl.DYNAMIC_DRAW);
  }

  /**
   * @param side Pixels that a picture is wide.
   * @param blend From 0, where they lie in rows, to 1, where each is at its place.
   */
  draw(view: View, size: Size, ratio: number, side: number, blend: number): void {
    const { gl, canvas } = this;
    const [width, height] = [Math.round(size.width * ratio), Math.round(size.height * ratio)];
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
      gl.viewport(0, 0, width, height);
    }
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform3f(this.at("view"), view.x, view.y, view.scale);
    gl.uniform2f(this.at("size"), size.width, size.height);
    gl.uniform1f(this.at("side"), side);
    gl.uniform1f(this.at("blend"), blend);
    gl.uniform1f(this.at("sharp"), this.sharp);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.points.count);
  }
}
