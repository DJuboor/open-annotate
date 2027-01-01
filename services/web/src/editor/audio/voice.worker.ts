/** Measures voices away from the page, so that nothing stops while it does. */
import { measure, type Voice, type VoiceRanges } from "./voice";

export interface VoiceJob {
  id: number;
  sound: Float32Array<ArrayBuffer>;
  rate: number;
  from: number;
  seconds: number;
  ranges: VoiceRanges;
  loudest: number;
}
export type VoiceDone = Voice & { id: number };

self.onmessage = ({ data }: MessageEvent<VoiceJob>) => {
  const { id, sound, rate, from, seconds, ranges, loudest } = data;
  const voice = measure(sound, rate, from, seconds, ranges, loudest);
  const transfer = [voice.pitch.buffer, voice.formants.buffer, voice.loudness.buffer];
  self.postMessage({ id, ...voice } satisfies VoiceDone, { transfer });
};
