import { expect, it } from "vitest";
import { FORMANTS, measure, stepsFor, USUAL } from "./voice";

const RATE = 16_000;
const middle = (values: Float32Array) => values[values.length >> 1]!;

/** What comes out of a mouth that is like tubes with these resonances, when a voice goes through. */
function vowel(hz: number, resonances: readonly [hz: number, width: number][]): Float32Array {
  let sound = new Float32Array(2 * RATE);
  for (let t = 0; t < sound.length; t += RATE / hz) sound[Math.round(t)] = 1;
  for (const [at, width] of resonances) {
    const r = Math.exp((-Math.PI * width) / RATE);
    const a = 2 * r * Math.cos((2 * Math.PI * at) / RATE);
    const next = new Float32Array(sound.length);
    for (let i = 0; i < next.length; i++)
      next[i] = sound[i]! + a * (next[i - 1] ?? 0) - r * r * (next[i - 2] ?? 0);
    sound = next;
  }
  const loudest = sound.reduce((a, b) => Math.max(a, Math.abs(b)), 0);
  return sound.map((v) => (v / loudest) * 0.5);
}

it("finds the pitch, the formants and the loudness that Praat finds in a vowel", () => {
  const sound = vowel(125, [[700, 80], [1200, 90], [2600, 120], [3500, 150], [4300, 200]]); // biome-ignore format: a vowel
  const voice = measure(sound, RATE, 0.75 * RATE, 0.5, USUAL, 0.5);
  expect(middle(voice.pitch)).toBeCloseTo(125, 0);
  const at = FORMANTS * (voice.formants.length / FORMANTS / 2);
  const [first, second] = voice.formants.subarray(at, at + 2);
  // Praat 6.1.38 says 766.9 and 1239.6 Hz: harmonics 125 Hz apart hide where the tops are.
  expect(Math.abs(first! - 766.9)).toBeLessThan(5);
  expect(Math.abs(second! - 1239.6)).toBeLessThan(5);
  // 94 dB is a pressure of 1, as in Praat.
  const power = sound.slice(0.9 * RATE, 1.1 * RATE).reduce((a, b) => a + b * b, 0) / (0.2 * RATE);
  expect(middle(voice.loudness)).toBeCloseTo(10 * Math.log10(power / 4e-10), 0);
  expect(voice.pitch).toHaveLength(Math.round(0.5 / stepsFor(USUAL).pitch));
});

it("says that there is no voice in noise and in silence", () => {
  let seed = 1;
  const noise = Float32Array.from({ length: 2 * RATE }, () => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed / 2_147_483_647 - 0.5;
  });
  for (const sound of [noise, new Float32Array(2 * RATE)]) {
    const { pitch } = measure(sound, RATE, 0.75 * RATE, 0.5, USUAL, 0.5);
    expect(pitch.filter((hz) => !Number.isNaN(hz)).length / pitch.length).toBeLessThan(0.05);
  }
});
