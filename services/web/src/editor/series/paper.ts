/** The squares of ECG paper behind the line: 40 ms and 0.1 mV each, and a stronger line for five. */
import { type Channel, sourcesOf } from "./copy";
import { plain, volts } from "./lanes";

const SMALL = { ms: 40, mv: 0.1 };
const LEAST = 3.5; // pixels of a small square from where it is drawn
const LARGE = 9; // pixels of a large one
const LEAD = /^(ECG\d*|I|II|III|AV[RLF]|V\d|MLI*|MV\d)$/;

/** How many of its unit are a millivolt, for a channel that is an ECG. */
export function perMillivolt(channel: Channel): number | null {
  const unit = volts(channel.unit); // in µV
  const isLead = [channel.name, ...sourcesOf(channel)].some((name) => LEAD.test(plain(name)));
  return unit && isLead && !channel.isRough ? 1000 / unit : null;
}

export function drawSquares(
  ctx: CanvasRenderingContext2D,
  view: { from: number; scale: number },
  width: number,
  { top, height, zero, mv }: { top: number; height: number; zero: number; mv: number },
  color: string,
): void {
  const [across, up] = [SMALL.ms * view.scale, SMALL.mv * mv];
  if (across * 5 < LARGE || up * 5 < LARGE) return;
  ctx.fillStyle = color;
  const draw = (each: number, alpha: number) => {
    ctx.globalAlpha = alpha;
    const dy = up * each;
    for (let n = Math.ceil(view.from / (SMALL.ms * each)); ; n++) {
      const x = (n * SMALL.ms * each - view.from) * view.scale;
      if (x > width) break;
      ctx.fillRect(Math.round(x), top, 1, height);
    }
    for (let n = Math.ceil((top - zero) / dy); zero + n * dy < top + height; n++)
      ctx.fillRect(0, Math.round(zero + n * dy), width, 1);
  };
  if (across >= LEAST && up >= LEAST) draw(1, 0.1);
  draw(5, 0.24);
  ctx.globalAlpha = 1;
}
