/**
 * How high somebody speaks, which resonances the mouth gives to it, and how loud it is.
 *
 * These are the methods that Praat uses, written from their descriptions, so that people find the
 * numbers they know. Pitch: P. Boersma, "Accurate short-term analysis of the fundamental frequency
 * and the harmonics-to-noise ratio of a sampled sound", 1993. Formants: linear prediction after
 * J. P. Burg, as in Markel and Gray, "Linear Prediction of Speech", 1976.
 */
import { tablesOf, transform } from "./fourier";

export interface VoiceRanges {
  /** Hz, between which the pitch lies. */
  floor: number;
  ceiling: number;
  /** Hz, below which the five formants lie: 5,000 for most men, 5,500 for most women. */
  formants: number;
}
export const USUAL: VoiceRanges = { floor: 75, ceiling: 500, formants: 5000 };

export const FORMANTS = 5;
/** Seconds between two values. */
export const stepsFor = ({ floor }: VoiceRanges) => ({
  pitch: 0.75 / floor,
  formants: 0.00625,
  loudness: 0.8 / floor,
});
/** Seconds of sound that are needed before and after what is measured. */
export const MARGIN = 0.6;

/** Values one after the other. The first is half a step after the beginning. NaN where there is none. */
export interface Voice {
  pitch: Float32Array<ArrayBuffer>;
  /** Five for each moment, the lowest first. */
  formants: Float32Array<ArrayBuffer>;
  loudness: Float32Array<ArrayBuffer>;
}

/**
 * Measures a part of a recording.
 *
 * @param sound Samples, with some before and after the part, so that it does not matter where
 *   recordings are cut to be measured.
 * @param from The sample at which the part begins.
 * @param seconds How long it is.
 * @param loudest Of the whole recording. What is much quieter has no voice.
 */
export function measure(
  sound: Float32Array,
  rate: number,
  from: number,
  seconds: number,
  ranges: VoiceRanges,
  loudest = 0,
): Voice {
  const steps = stepsFor(ranges);
  const times = (step: number) =>
    Float64Array.from({ length: Math.round(seconds / step) }, (_, i) => from / rate + (i + 0.5) * step); // biome-ignore format: one thought
  return {
    pitch: pitchOf(sound, rate, times(steps.pitch), from, seconds, ranges, loudest),
    formants: formantsOf(sound, rate, times(steps.formants), ranges.formants),
    loudness: loudnessOf(sound, rate, times(steps.loudness), ranges.floor),
  };
}

// --- Pitch -----------------------------------------------------------------------------------

const SILENCE = 0.03; // of the loudest, below which nothing is a voice
const VOICING = 0.45; // how much one period has to be like the next
const OCTAVE = 0.01; // what a pitch costs that is an octave lower
const JUMP = 0.35; // what a jump by an octave costs, and a change between voice and none:
const CHANGE = 0.14;
const CANDIDATES = 15;
const DEPTH = 30; // samples on each side from which values between samples are made
const SHARP = 120; // the same where what is too high is taken out, which moves the formants

interface Candidate {
  hz: number; // 0 for no voice
  strength: number;
}

function pitchOf(
  sound: Float32Array,
  rate: number,
  times: Float64Array,
  from: number,
  seconds: number,
  { floor, ceiling }: VoiceRanges,
  loudest: number,
): Float32Array<ArrayBuffer> {
  const step = 0.75 / floor;
  // The path to a value depends a little on those before and after it, so more is measured.
  const more = Math.floor(Math.min(from / rate, sound.length / rate - from / rate - seconds, MARGIN) / step); // biome-ignore format: one thought
  const all = Float64Array.from(
    { length: times.length + 2 * Math.max(0, more) },
    (_, i) => from / rate + (i - Math.max(0, more) + 0.5) * step,
  );
  const period = Math.floor(rate / floor);
  const halfPeriod = Math.floor(period / 2) + 1;
  const half = Math.floor(Math.floor((3 * rate) / floor) / 2) - 1;
  const size = 2 * half;
  const most = Math.min(Math.floor(size / 3) + 2, size);
  const reach = Math.floor(size / 2);
  let length = 1;
  while (length < size * 1.5) length *= 2;
  const tables = tablesOf(length);
  const re = new Float32Array(length);
  const im = new Float32Array(length);
  /** How much a piece is like itself a while later. */
  const likeness = (piece: Float32Array): Float32Array => {
    re.fill(0);
    im.fill(0);
    for (let i = 0; i < size; i++) re[tables.reversed[i]!] = piece[i]!;
    transform(re, im, tables);
    const power = new Float32Array(length);
    for (let k = 0; k < length; k++) power[k] = re[k]! ** 2 + im[k]! ** 2;
    re.fill(0);
    im.fill(0);
    for (let k = 0; k < length; k++) re[tables.reversed[k]!] = power[k]!;
    transform(re, im, tables);
    return re.slice(0, reach + 1);
  };
  const window = Float32Array.from({ length: size }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 1)) / (size + 1))); // biome-ignore format: one thought
  const ofWindow = likeness(window);
  const mean = sound.reduce((sum, v) => sum + v, 0) / (sound.length || 1);
  const top = loudest || sound.reduce((max, v) => Math.max(max, Math.abs(v - mean)), 0);

  const piece = new Float32Array(size);
  const r = new Float32Array(reach + 1);
  const frames = Array.from(all, (time): { intensity: number; candidates: Candidate[] } => {
    const right = Math.floor(time * rate - 0.5) + 1;
    let local = 0;
    for (let i = right - period; i < right + period; i++) local += sound[i] ?? 0;
    local /= 2 * period;
    for (let i = 0; i < size; i++) piece[i] = ((sound[right - half + i] ?? 0) - local) * window[i]!;
    let peak = 0;
    for (let i = half - halfPeriod; i < half + halfPeriod; i++)
      peak = Math.max(peak, Math.abs(piece[i] ?? 0));
    const candidates: Candidate[] = [{ hz: 0, strength: 0 }];
    const intensity = peak > top ? 1 : peak / (top || 1);
    if (!peak) return { intensity: 0, candidates };
    const own = likeness(piece);
    for (let i = 0; i <= reach; i++) r[i] = (own[i]! / own[0]!) * (ofWindow[0]! / ofWindow[i]!);
    r[0] = 1;
    const lags: { lag: number; value: number }[] = [];
    for (let i = 2; i < most && i < reach; i++) {
      if (r[i]! <= 0.5 * VOICING || r[i]! <= r[i - 1]! || r[i]! < r[i + 1]!) continue;
      const curve = 2 * r[i]! - r[i - 1]! - r[i + 1]!;
      const lag = i + (0.5 * (r[i + 1]! - r[i - 1]!)) / curve;
      const value = between(r, lag) - OCTAVE * Math.log2((floor * lag) / rate);
      lags.push({ lag: i, value });
    }
    lags.sort((a, b) => b.value - a.value);
    for (const { lag } of lags.slice(0, CANDIDATES - 1)) {
      const best = highest(r, lag);
      const hz = rate / best.at;
      if (hz > ceiling) continue; // as good as no voice
      candidates.push({ hz, strength: best.value > 1 ? 1 / best.value : best.value });
    }
    return { intensity, candidates };
  });
  return path(frames, step, ceiling).slice(Math.max(0, more), Math.max(0, more) + times.length);
}

/** A value between two samples. */
function between(r: Float32Array, at: number, depth = DEPTH): number {
  const left = Math.floor(at);
  const share = at - left;
  if (share < 1e-9) return r[left]!;
  let sum = 0;
  const width = depth + 1;
  const sine = Math.sin(Math.PI * share) / Math.PI;
  for (let k = 0; k < depth; k++) {
    const sign = k % 2 ? -1 : 1;
    const [a, b] = [share + k, 1 - share + k];
    // It is the same in both directions of time.
    sum += r[Math.abs(left - k)]! * sign * (sine / a) * (0.5 + 0.5 * Math.cos((Math.PI * a) / width)); // biome-ignore format: one thought
    sum += (r[left + 1 + k] ?? 0) * sign * (sine / b) * (0.5 + 0.5 * Math.cos((Math.PI * b) / width)); // biome-ignore format: one thought
  }
  return sum;
}

/** The highest place close to a sample that is higher than both next to it. */
function highest(r: Float32Array, lag: number): { at: number; value: number } {
  let [low, high] = [lag - 1, lag + 1];
  const golden = (Math.sqrt(5) - 1) / 2;
  let [a, b] = [high - golden * (high - low), low + golden * (high - low)];
  let [va, vb] = [between(r, a), between(r, b)];
  while (high - low > 1e-3) {
    if (va > vb) {
      [high, b, vb] = [b, a, va];
      a = high - golden * (high - low);
      va = between(r, a);
    } else {
      [low, a, va] = [a, b, vb];
      b = low + golden * (high - low);
      vb = between(r, b);
    }
  }
  const at = (low + high) / 2;
  return { at, value: between(r, at) };
}

/** Of all ways through the candidates the one that jumps least and is most like a voice. */
function path(
  frames: readonly { intensity: number; candidates: Candidate[] }[],
  step: number,
  ceiling: number,
): Float32Array<ArrayBuffer> {
  const often = 0.01 / step;
  const came: Int16Array[] = [];
  let before: number[] = [];
  frames.forEach(({ intensity, candidates }, n) => {
    const silent = Math.max(0, 2 - intensity / (SILENCE / (1 + VOICING)));
    const own = candidates.map(({ hz, strength }) =>
      hz ? strength - OCTAVE * Math.log2(ceiling / hz) : VOICING + silent,
    );
    const from = new Int16Array(own.length);
    const last = frames[n - 1]?.candidates;
    if (last)
      own.forEach((value, i) => {
        let best = Number.NEGATIVE_INFINITY;
        last.forEach((other, k) => {
          const [a, b] = [candidates[i]!.hz, other.hz];
          const jump = a && b ? JUMP * Math.abs(Math.log2(a / b)) : a || b ? CHANGE : 0;
          const total = before[k]! - jump * often + value;
          if (total > best) [best, from[i]] = [total, k];
        });
        own[i] = best;
      });
    came.push(from);
    before = own;
  });
  const found = new Float32Array(frames.length);
  let at = before.indexOf(Math.max(...before));
  for (let n = frames.length - 1; n >= 0; n--) {
    found[n] = frames[n]!.candidates[at]?.hz || Number.NaN;
    at = came[n]![at]!;
  }
  return found;
}

// --- Formants --------------------------------------------------------------------------------

const HALF_WINDOW = 0.025; // seconds
const EMPHASIS = 50; // Hz, above which high sounds are made as loud as low ones
const SAFE = 50; // Hz from both ends, where no formant can be

function formantsOf(
  sound: Float32Array,
  rate: number,
  times: Float64Array,
  ceiling: number,
): Float32Array<ArrayBuffer> {
  const top = 2 * ceiling;
  const values = Math.abs(top / rate - 1) < 1e-9 ? Float32Array.from(sound) : slower(sound, rate, top); // biome-ignore format: one thought
  const factor = Math.exp((-2 * Math.PI * EMPHASIS) / top);
  for (let i = values.length - 1; i > 0; i--) values[i] = values[i]! - factor * values[i - 1]!;
  const half = Math.floor(Math.floor(2 * HALF_WINDOW * top) / 2);
  const size = 2 * half;
  const edge = Math.exp(-12);
  const window = Float64Array.from({ length: size }, (_, i) => {
    const middle = 0.5 * (size + 1);
    return (Math.exp((-48 * (i + 1 - middle) ** 2) / (size + 1) ** 2) - edge) / (1 - edge);
  });
  const found = new Float32Array(times.length * FORMANTS).fill(Number.NaN);
  const piece = new Float64Array(size);
  times.forEach((time, n) => {
    const right = Math.floor(time * top - 0.5) + 1;
    let isSilent = true;
    for (let i = 0; i < size; i++) {
      piece[i] = (values[right - half + i] ?? 0) * window[i]!;
      isSilent &&= !piece[i];
    }
    if (isSilent) return;
    const hz = resonances(predictor(piece, 2 * FORMANTS), ceiling);
    hz.slice(0, FORMANTS).forEach((f, i) => {
      found[n * FORMANTS + i] = f;
    });
  });
  return found;
}

/** The same sound with other samples a second, without what is too high for them. */
export function slower(sound: Float32Array, rate: number, wanted: number): Float32Array {
  const step = rate / wanted;
  const cut = Math.min(1, 1 / step);
  const reach = Math.ceil(SHARP / cut);
  const found = new Float32Array(Math.floor(sound.length / step));
  // Each place between two samples is one of a few, and the weights for it are kept.
  const fine = 512;
  const weights = new Map<number, Float32Array>();
  const weightsAt = (share: number) => {
    let own = weights.get(share);
    if (!own) {
      own = Float32Array.from({ length: 2 * reach + 1 }, (_, i) => {
        const x = i - reach - share / fine;
        const bell = Math.abs(x) >= reach + 1 ? 0 : 0.5 + 0.5 * Math.cos((Math.PI * x) / (reach + 1));
        return cut * (x ? Math.sin(Math.PI * x * cut) / (Math.PI * x * cut) : 1) * bell;
      }); // biome-ignore format: one thought
      weights.set(share, own);
    }
    return own;
  };
  for (let n = 0; n < found.length; n++) {
    const at = (n + 0.5) * step - 0.5;
    let middle = Math.floor(at);
    let share = Math.round((at - middle) * fine);
    if (share === fine) [middle, share] = [middle + 1, 0];
    const own = weightsAt(share);
    let sum = 0;
    for (let i = Math.max(0, reach - middle); i < own.length; i++)
      sum += own[i]! * (sound[middle - reach + i] ?? 0);
    found[n] = sum;
  }
  return found;
}

/** How each sample follows from those before it, by Burg's method. */
function predictor(piece: Float64Array, order: number): Float64Array {
  const size = piece.length;
  let coefficients = new Float64Array(order);
  const forward = Float64Array.from(piece);
  const backward = Float64Array.from(piece);
  for (let m = 0; m < order; m++) {
    let above = 0;
    let below = 0;
    for (let i = m + 1; i < size; i++) {
      above += forward[i]! * backward[i - 1]!;
      below += forward[i]! ** 2 + backward[i - 1]! ** 2;
    }
    const k = below ? (2 * above) / below : 0;
    const next = Float64Array.from(coefficients);
    next[m] = k;
    for (let i = 0; i < m; i++) next[i] = coefficients[i]! - k * coefficients[m - 1 - i]!;
    coefficients = next;
    for (let i = size - 1; i > m; i--) {
      const [f, b] = [forward[i]!, backward[i - 1]!];
      forward[i] = f - k * b;
      backward[i] = b - k * f;
    }
  }
  return coefficients;
}

/** The frequencies at which a predictor rings, the lowest first. */
function resonances(coefficients: Float64Array, nyquist: number): number[] {
  const order = coefficients.length;
  // All roots at once, after Aberth: each step moves every root away from the others.
  const re = new Float64Array(order);
  const im = new Float64Array(order);
  for (let i = 0; i < order; i++) {
    const angle = (2 * Math.PI * (i + 0.37)) / order;
    [re[i], im[i]] = [0.9 * Math.cos(angle), 0.9 * Math.sin(angle)];
  }
  for (let round = 0; round < 60; round++) {
    let moved = 0;
    for (let i = 0; i < order; i++) {
      const [x, y] = [re[i]!, im[i]!];
      let [pr, pi, dr, di] = [1, 0, 0, 0]; // the polynomial and how it changes
      for (let k = 0; k < order; k++) {
        [dr, di] = [dr * x - di * y + pr, dr * y + di * x + pi];
        [pr, pi] = [pr * x - pi * y - coefficients[k]!, pr * y + pi * x];
      }
      const bottom = dr * dr + di * di || 1e-300;
      const [nr, ni] = [(pr * dr + pi * di) / bottom, (pi * dr - pr * di) / bottom];
      let [sr, si] = [0, 0];
      for (let k = 0; k < order; k++) {
        if (k === i) continue;
        const [a, b] = [x - re[k]!, y - im[k]!];
        const far = a * a + b * b || 1e-300;
        sr += a / far;
        si -= b / far;
      }
      const [cr, ci] = [1 - (nr * sr - ni * si), -(nr * si + ni * sr)];
      const size = cr * cr + ci * ci || 1e-300;
      const [wr, wi] = [(nr * cr + ni * ci) / size, (ni * cr - nr * ci) / size];
      re[i] = x - wr;
      im[i] = y - wi;
      moved = Math.max(moved, Math.abs(wr) + Math.abs(wi));
    }
    if (moved < 1e-10) break;
  }
  const found: number[] = [];
  for (let i = 0; i < order; i++) {
    if (im[i]! < 0) continue;
    const hz = (Math.abs(Math.atan2(im[i]!, re[i]!)) * nyquist) / Math.PI;
    if (hz >= SAFE && hz <= nyquist - SAFE) found.push(hz);
  }
  return found.sort((a, b) => a - b);
}

// --- Loudness --------------------------------------------------------------------------------

const HEARD = 4e-10; // the square of the quietest sound that people hear, in Pa

/** In dB, as if the samples were the pressure of the air. */
function loudnessOf(
  sound: Float32Array,
  rate: number,
  times: Float64Array,
  floor: number,
): Float32Array<ArrayBuffer> {
  const length = 6.4 / floor;
  const half = Math.floor((0.5 * length * rate) | 0);
  const window = Float64Array.from({ length: 2 * half + 1 }, (_, i) => {
    const x = (i - half) / rate / (0.5 * length);
    return x * x >= 1 ? 0 : bessel((2 * Math.PI ** 2 + 0.5) * Math.sqrt(1 - x * x));
  });
  return Float32Array.from(times, (time) => {
    const middle = Math.round(time * rate - 0.5);
    const first = Math.max(0, middle - half);
    const last = Math.min(sound.length - 1, middle + half);
    let mean = 0;
    for (let i = first; i <= last; i++) mean += sound[i]!;
    mean /= Math.max(1, last - first + 1);
    let [power, all] = [0, 0];
    for (let i = first; i <= last; i++) {
      const weight = window[i - middle + half]!;
      power += (sound[i]! - mean) ** 2 * weight;
      all += weight;
    }
    return 10 * Math.log10(Math.max(1e-30, power / (all || 1) / HEARD));
  });
}

/** The modified Bessel function of order 0. */
function bessel(x: number): number {
  let [sum, term] = [1, 1];
  for (let k = 1; term > 1e-12 * sum; k++) {
    term *= (x / (2 * k)) ** 2;
    sum += term;
  }
  return sum;
}
