/** The signs of the International Phonetic Alphabet, as its table has them (2020). */

export interface Sign {
  readonly text: string;
  readonly name: string;
}

/** With the places where they can be divided. */
export const PLACES = ["Bilabial", "Labio\u00addental", "Dental", "Alveolar", "Post\u00adalveolar", "Retro\u00adflex", "Palatal", "Velar", "Uvular", "Pharyn\u00adgeal", "Glottal"]; // biome-ignore format: one table

/** Without a voice and with one, for each place. "_" where nothing is. */
const CONSONANTS: [string, string][] = [
  ["Plosive", "pb __ __ td __ ʈɖ cɟ kɡ qɢ __ ʔ_"],
  ["Nasal", "_m _ɱ __ _n __ _ɳ _ɲ _ŋ _ɴ __ __"],
  ["Trill", "_ʙ __ __ _r __ __ __ __ _ʀ __ __"],
  ["Tap", "__ _ⱱ __ _ɾ __ _ɽ __ __ __ __ __"],
  ["Fricative", "ɸβ fv θð sz ʃʒ ʂʐ çʝ xɣ χʁ ħʕ hɦ"],
  ["Lateral fricative", "__ __ __ ɬɮ __ __ __ __ __ __ __"],
  ["Approximant", "__ _ʋ __ _ɹ __ _ɻ _j _ɰ __ __ __"],
  ["Lateral approximant", "__ __ __ _l __ _ɭ _ʎ _ʟ __ __ __"],
];
export const BACKNESS = ["Front", "Central", "Back"];
/** With spread lips and with round ones. */
const VOWELS: [string, string][] = [
  ["Close", "iy ɨʉ ɯu"],
  ["Near-close", "ɪʏ __ _ʊ"],
  ["Close-mid", "eø ɘɵ ɤo"],
  ["Mid", "__ ə_ __"],
  ["Open-mid", "ɛœ ɜɞ ʌɔ"],
  ["Near-open", "æ_ ɐ_ __"],
  ["Open", "aɶ __ ɑɒ"],
];

export interface SignRow {
  readonly name: string;
  readonly cells: readonly (Sign | null)[];
}
const rows = (
  table: [string, string][],
  nameOf: (row: string, column: number, second: boolean) => string,
): SignRow[] =>
  table.map(([name, cells]) => ({
    name,
    cells: [...cells.replaceAll(" ", "")].map((text, i) =>
      text === "_" ? null : { text, name: nameOf(name, i >> 1, i % 2 > 0) },
    ),
  }));

export const consonants = rows(CONSONANTS, (manner, place, voiced) =>
  `${voiced ? "Voiced" : "Voiceless"} ${PLACES[place]!.replace("\u00ad", "")} ${manner}`.toLowerCase(),
);
export const vowels = rows(VOWELS, (height, back, round) =>
  `${height} ${BACKNESS[back]!} ${round ? "rounded" : "unrounded"}`.toLowerCase(),
);

/** Signs, each with a space and its name after it. */
const named = (all: string): Sign[] =>
  all.split(/,\s+/).map((one) => {
    const at = one.indexOf(" ");
    return { text: one.slice(0, at), name: one.slice(at + 1) };
  });
export const groups: { name: string; signs: Sign[] }[] = [
  {
    name: "Length, stress and breaks",
    signs: named(`ː long, ˑ half-long, ˈ primary stress, ˌ secondary stress, \u0361 tie bar,
      \u0306 extra-short, | minor group, ‖ major group, ‿ linking`),
  },
  {
    name: "More about a sound",
    signs: named(`ʰ aspirated, ʷ labialized, ʲ palatalized, ˠ velarized, ˤ pharyngealized,
      ʼ ejective, \u0303 nasalized, \u0325 voiceless, \u032c voiced, \u0329 syllabic,
      \u032f non-syllabic, \u032a dental, \u0330 creaky voice, \u0324 breathy voice,
      \u0308 centralized, \u031f advanced, \u0320 retracted, \u031d raised, \u031e lowered,
      \u031a no audible release, ˞ rhotic`),
  },
  {
    name: "Tones",
    signs: named(`˥ extra high, ˦ high, ˧ mid, ˨ low, ˩ extra low, \u0301 high, \u0304 mid,
      \u0300 low, \u030c rising, \u0302 falling, ꜜ downstep, ꜛ upstep, ↗ global rise,
      ↘ global fall`),
  },
  {
    name: "Clicks, implosives and others",
    signs: named(`ʘ bilabial click, ǀ dental click, ǃ alveolar click, ǂ palatal click,
      ǁ lateral click, ɓ bilabial implosive, ɗ alveolar implosive, ʄ palatal implosive,
      ɠ velar implosive, ʛ uvular implosive, w voiced labial-velar approximant,
      ʍ voiceless labial-velar fricative, ɥ labial-palatal approximant,
      ɕ voiceless alveolo-palatal fricative, ʑ voiced alveolo-palatal fricative,
      ɺ alveolar lateral flap, ɧ sj-sound, ʜ voiceless epiglottal fricative,
      ʢ voiced epiglottal fricative, ʡ epiglottal plosive, ɫ velarized l`),
  },
];

const names = new Map(
  [
    ...[...consonants, ...vowels].flatMap((row) => row.cells.flatMap((c) => c ?? [])),
    ...groups.flatMap((g) => g.signs),
  ].map((s) => [s.text, s.name]),
);

/** What to look for when somebody presses a letter that looks or sounds like a sign. */
const LIKE = new Map(
  `aɑɐæʌɒ bβɓʙ cçɕ dðɖɗ eəɛɘɜ fɸ gɡɣɢɠ hħɦɥʰ iɪɨ jʝɟʲ lɬɭʎʟɫɮ mɱ nŋɲɳɴ oɔøœɵɤɒ pɸʘ rɹɾʀʁɻɽ sʃʂɕ
  tθʈ uʊʉɯʌ vʋʌⱱ wʍʷɯ xχ yʏʎɥ zʒʐʑ :ːˑ 'ˈˌʼ ?ʔʕʡ ~\u0303`
    .split(/\s+/)
    .map(([letter, ...signs]) => [letter!, signs] as const),
);
export const signsLike = (letter: string): string[] => {
  const key = letter.toLowerCase();
  return [...(LIKE.get(key) ?? []), ...(names.has(key) ? [key] : [])];
};

/** Signs that stand on another one are shown on a dotted circle. */
export const shownSign = (text: string): string => (/^\p{M}$/u.test(text) ? `◌${text}` : text);

/** The signs in texts that are on no keyboard, those that are used the most first. */
export function signsIn(texts: Iterable<string>, before: readonly string[] = []): Sign[] {
  const counts = new Map(before.map((text, i) => [text, 1 - i / 1000]));
  for (const text of texts)
    for (const sign of text.normalize("NFD"))
      if (/[^\p{ASCII}\p{P}\p{Z}]/u.test(sign) || names.has(sign))
        if (!/[a-z|]/.test(sign)) counts.set(sign, (counts.get(sign) ?? 0) + 1);
  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .map(([text]) => ({ text, name: names.get(text) ?? "used in this project" }));
}
