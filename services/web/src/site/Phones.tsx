import cloudDark from "./phones/cloud-dark.webp";
import cloudLight from "./phones/cloud-light.webp";
import outlineDark from "./phones/outline-dark.webp";
import outlineLight from "./phones/outline-light.webp";
import settleDark from "./phones/settle-dark.webp";
import settleLight from "./phones/settle-light.webp";
import voiceDark from "./phones/voice-dark.webp";
import voiceLight from "./phones/voice-light.webp";

/** Screens of the app, taken with `just pictures`. */
const SCREENS = [
  {
    light: outlineLight,
    dark: outlineDark,
    alt: "The bow of a fishing boat, enlarged, with an outline that follows its ropes and flags",
    says: "Tap an object and its outline is there. Two fingers zoom in to correct it.",
  },
  {
    light: settleLight,
    dark: settleDark,
    alt: "Seven aerial photos under the question: freeway or overpass?",
    says: "People saw these photos differently. Tap the ones on the wrong side, then settle them all.",
  },
  {
    light: cloudLight,
    dark: cloudDark,
    alt: "A street in a laser scan, with boxes around cars, cyclists and pedestrians",
    says: "Tap a car in a scan and a box closes around it. Two fingers move and turn the street.",
  },
  {
    light: voiceLight,
    dark: voiceDark,
    alt: "A recording of two speakers, with a waveform in two colors above what each of them says",
    says: "Listen, correct the words, and say who spoke.",
  },
];

export function Phones() {
  return (
    <section id="phone" className="section wide phones">
      <h2>The same work on a phone</h2>
      <p className="lead">Every editor has controls for fingers, the ones above included.</p>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: arrow keys move a row that is wider than the window */}
      <ul tabIndex={0}>
        {SCREENS.map(({ light, dark, alt, says }) => (
          <li key={says}>
            <picture>
              <source media="(prefers-color-scheme: dark)" srcSet={dark} />
              <img src={light} alt={alt} width="390" height="780" loading="lazy" />
            </picture>
            <p>{says}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}
