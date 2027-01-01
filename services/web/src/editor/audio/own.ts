/**
 * Plays the samples themselves, for what an <audio> element cannot do: ten times slower, so that
 * bats are as low as birds, and only the frequencies of one box.
 */
import type { Sound } from "./samples";
import type { Band, Range } from "./segments";

const AHEAD = 1.2; // seconds of sound that are ready before they are heard
const CHUNK = 0.5; // seconds that are made at once
const OFTEN = 150; // ms between looking whether more is needed
const STEEP = [0.51, 0.6, 0.9, 2.56]; // Q of four filters that together have a sharp edge
const LOUD = 0.4; // of full volume, for the loudest at the beginning of what is played
const MOST_GAIN = 1000;
const LEAST = 10; // Hz, below which filters do nothing useful

export interface Wanted {
  sound: Sound;
  rate: number;
  band: Band | null;
}

export class OwnPlayer {
  private readonly context = new AudioContext();
  private chain: AudioNode[] = [];
  private timer = 0;
  /** Counts what was started, so that sound which comes late is not played. */
  private run = 0;
  private part: Range = { start: 0, end: 0 };
  private wanted: Wanted | null = null;
  /** When, on the clock of the context, the part began. */
  private began = 0;
  private made = 0; // seconds of the part, as they are heard, that are on their way
  private stoppedAt = 0;
  playing = false;

  constructor(
    private readonly change: () => void,
    private readonly failed: (error: unknown) => void,
  ) {}

  destroy(): void {
    this.stop();
    void this.context.close();
  }

  /** Where it is, in ms. */
  get now(): number {
    if (!this.playing || !this.wanted) return this.stoppedAt;
    const heard = Math.max(0, this.context.currentTime - this.began);
    return Math.min(this.part.end, this.part.start + heard * 1000 * this.wanted.rate);
  }

  async play(part: Range, wanted: Wanted): Promise<void> {
    this.stop();
    const run = ++this.run;
    Object.assign(this, { part, wanted, made: 0, stoppedAt: part.start, playing: true });
    this.began = Number.POSITIVE_INFINITY; // until the first sound is there
    this.change();
    try {
      await this.context.resume();
      const first = await this.chunk(0);
      const filters = filtersFor(this.context, wanted);
      const gain = await this.gainFor(first, wanted);
      if (run !== this.run) return;
      // What turns out louder than the beginning is held down.
      const most = { threshold: -14, knee: 6, ratio: 20, attack: 0.002, release: 0.2 };
      this.chain = [...filters, new GainNode(this.context, { gain })];
      this.chain.push(new DynamicsCompressorNode(this.context, most));
      connect(this.chain, this.context.destination);
      this.began = this.context.currentTime + 0.04;
      this.schedule(first);
      const more = async () => {
        while (run === this.run && this.needsMore) {
          const next = this.made;
          this.made += CHUNK;
          const sound = await this.chunk(next);
          if (run === this.run) this.schedule(sound, next);
        }
      };
      this.made = CHUNK;
      let busy = false;
      this.timer = window.setInterval(() => {
        if (busy) return;
        busy = true;
        more()
          .catch(this.fail)
          .finally(() => {
            busy = false;
          });
        this.change();
      }, OFTEN);
    } catch (error) {
      if (run === this.run) this.fail(error);
    }
  }

  private readonly fail = (error: unknown): void => {
    this.stop();
    this.failed(error);
  };

  private get needsMore(): boolean {
    const { start, end } = this.part;
    const heard = this.context.currentTime - this.began;
    return this.made < heard + AHEAD && start + this.made * 1000 * this.wanted!.rate < end;
  }

  stop(): void {
    this.stoppedAt = this.now;
    this.playing = false;
    this.run++;
    clearInterval(this.timer);
    for (const node of this.chain) node.disconnect();
    this.chain = [];
    this.change();
  }

  /** Sound as it is heard from so many seconds after the beginning on. */
  private async chunk(from: number): Promise<Float32Array<ArrayBuffer>> {
    const { sound, rate } = this.wanted!;
    const { sampleRate } = this.context;
    const step = (sound.rate * rate) / sampleRate; // samples for each one that is heard
    const first = (this.part.start / 1000) * sound.rate + from * sampleRate * step;
    const count = Math.round(CHUNK * sampleRate);
    const start = Math.floor(first) - 1;
    const values = await sound.read(start, Math.ceil(count * step) + 4);
    return resampled(values, first - start, step, count);
  }

  private schedule(values: Float32Array<ArrayBuffer>, from = 0): void {
    const buffer = this.context.createBuffer(1, values.length, this.context.sampleRate);
    buffer.copyToChannel(values, 0);
    const source = this.context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.chain[0]!);
    source.start(this.began + from);
  }

  /** Calls are often far away, so what is heard first is made as loud as speech. */
  private async gainFor(values: Float32Array<ArrayBuffer>, wanted: Wanted): Promise<number> {
    const offline = new OfflineAudioContext(1, values.length, this.context.sampleRate);
    const buffer = offline.createBuffer(1, values.length, offline.sampleRate);
    buffer.copyToChannel(values, 0);
    const source = new AudioBufferSourceNode(offline, { buffer });
    connect([source, ...filtersFor(offline, wanted)], offline.destination);
    source.start();
    const heard = (await offline.startRendering()).getChannelData(0);
    const loudest = heard.reduce((most, v) => Math.max(most, Math.abs(v)), 0);
    return Math.max(1, Math.min(MOST_GAIN, LOUD / (loudest || 1)));
  }
}

const connect = (nodes: AudioNode[], end: AudioNode): void => {
  for (const [i, node] of nodes.entries()) node.connect(nodes[i + 1] ?? end);
};

/** What the sound goes through: filters that are as steep as they can be without ringing. */
function filtersFor(context: BaseAudioContext, { band, rate }: Wanted): AudioNode[] {
  const nodes: AudioNode[] = [new GainNode(context)];
  const highest = context.sampleRate / 2;
  const add = (type: "highpass" | "lowpass", frequency: number) => {
    if (type === "highpass" ? frequency < LEAST : frequency >= highest) return;
    for (const q of STEEP) {
      const Q = 20 * Math.log10(q); // in decibels, for these two types
      nodes.push(new BiquadFilterNode(context, { type, frequency, Q }));
    }
  };
  if (band) {
    add("highpass", Math.min(highest * 0.95, band.low * rate));
    add("lowpass", band.high * rate);
  }
  return nodes;
}

/** Values at other places than they were measured: between them, or the mean of several. */
export function resampled(
  values: Float32Array,
  first: number,
  step: number,
  count: number,
): Float32Array<ArrayBuffer> {
  const found = new Float32Array(count);
  const at = (i: number) => values[i] ?? 0;
  for (let n = 0; n < count; n++) {
    const position = first + n * step;
    const i = Math.floor(position);
    if (step > 1) {
      const end = Math.max(i + 1, Math.floor(position + step));
      let sum = 0;
      for (let k = i; k < end; k++) sum += at(k);
      found[n] = sum / (end - i);
      continue;
    }
    // A curve through the four values around it.
    const t = position - i;
    const [a, b, c, d] = [at(i - 1), at(i), at(i + 1), at(i + 2)];
    found[n] = b + 0.5 * t * (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a)));
  }
  return found;
}
