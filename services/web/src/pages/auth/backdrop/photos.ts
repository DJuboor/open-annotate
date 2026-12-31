/**
 * The photos of the wall beside the sign-in, with the labels they have in the sample projects.
 * They are cut from files in services/api/openannotate_server/samples (street and animals), and
 * the labels moved along with the cut. All are CC0-1.0 or in the public domain.
 */

import bears from "./bears.webp";
import bison from "./bison.webp";
import boat from "./boat.webp";
import bus from "./bus.webp";
import deer from "./deer.webp";
import elephants from "./elephants.webp";
import fishingBoats from "./fishing-boats.webp";
import flamingos from "./flamingos.webp";
import giraffe from "./giraffe.webp";
import intersection from "./intersection.webp";
import motorway from "./motorway.webp";
import sheep from "./sheep.webp";

export interface Photo {
  src: string;
  width: number;
  height: number;
  /** Outlines in pixels of the picture, and where the name of the kind stands. */
  marks?: {
    what: keyof typeof KINDS;
    outline: string;
    box?: true;
    name?: [x: number, y: number];
  }[];
  /** What people answered about it. */
  answers?: string[];
  source: { page: string; author: string; license: string };
}

/** Name and color, as in the label schema of the sample. */
export const KINDS = {
  car: ["Car", "#0072B2"],
  bus: ["Bus", "#E69F00"],
  person: ["Person", "#D55E00"],
  two_wheeler: ["Bicycle or motorcycle", "#009E73"],
  boat: ["Boat", "#CC79A7"],
} as const;

export const PHOTOS: Photo[] = [
  {
    src: motorway,
    width: 720,
    height: 576,
    marks: [
      { what: "car", outline: "M400 152L467 152L467 198L400 198Z", box: true },
      { what: "car", outline: "M474 160L540 160L540 202L474 202Z", box: true },
      { what: "car", outline: "M594 230L656 230L656 271L594 271Z", box: true },
      {
        what: "two_wheeler",
        outline: "M445 275L477 275L477 309L445 309Z",
        box: true,
      },
      { what: "car", outline: "M76 286L152 286L152 339L76 339Z", box: true },
      { what: "car", outline: "M208 279L279 279L279 327L208 327Z", name: [206, 241], box: true },
      { what: "car", outline: "M29 492L120 492L120 540L29 540Z", box: true },
    ],
    source: {
      page: "https://commons.wikimedia.org/wiki/File:Rijksweg_7_in_Groningen_(24030197110).jpg",
      author: "www.Pixel.la Free Stock Photos",
      license: "CC0-1.0",
    },
  },
  {
    src: giraffe,
    width: 330,
    height: 540,
    answers: ["Giraffe", "1"],
    source: {
      page: "https://commons.wikimedia.org/wiki/File:Giraffe_posing_in_the_grass.jpg",
      author: "Joselodos",
      license: "CC0-1.0",
    },
  },
  {
    src: deer,
    width: 360,
    height: 295,
    answers: ["Deer", "1"],
    source: {
      page: "https://commons.wikimedia.org/wiki/File:Male_Deer_with_Albinism.jpg",
      author: "Gromithead",
      license: "CC0-1.0",
    },
  },
  {
    src: sheep,
    width: 360,
    height: 295,
    answers: ["Sheep", "6 or more"],
    source: {
      page: "https://commons.wikimedia.org/wiki/File:Sheep_on_Pasture_in_Voigtland,_Germany.jpg",
      author: "Straktur",
      license: "Public domain",
    },
  },
  {
    src: bus,
    width: 720,
    height: 304,
    marks: [
      {
        what: "bus",
        outline:
          "M138 70L140 87L136 100L130 140L134 142L151 139L158 145L157 152L146 156L143 161L145 184L154 187L158 194L168 201L175 214L226 226L241 226L300 215L318 224L324 221L325 207L330 202L336 202L344 213L354 203L494 176L513 179L525 167L551 157L552 81L550 75L542 72L533 73L268 36L219 33L148 40Z",
        name: [172, 46],
      },
      { what: "two_wheeler", outline: "M75 140L158 140L158 212L75 212Z", box: true },
    ],
    source: {
      page: "https://commons.wikimedia.org/wiki/File:MBTA_Bus,_Longfellow_Bridge,_August_10,_2013_(9494789018).jpg",
      author: "MassDOT",
      license: "Public domain",
    },
  },
  {
    src: boat,
    width: 720,
    height: 588,
    marks: [
      {
        what: "boat",
        outline:
          "M352 27L350 29L348 35L338 41L333 60L332 79L326 116L326 141L320 159L322 181L325 173L335 175L335 187L331 195L324 195L322 189L320 194L310 194L309 192L309 180L308 178L300 176L291 172L284 173L281 180L282 191L273 196L265 212L267 215L276 217L278 219L278 224L263 253L258 253L253 249L233 239L208 231L205 226L206 223L194 221L189 216L185 217L194 222L194 227L191 228L186 228L175 220L173 217L158 212L156 206L148 206L137 201L137 195L145 193L137 192L121 201L114 208L112 236L107 248L107 261L109 268L121 278L129 280L167 300L180 302L183 306L181 317L170 324L157 336L156 342L163 353L165 415L167 421L175 429L174 439L181 450L195 461L237 483L273 498L281 499L312 508L317 511L323 511L325 505L329 503L335 492L335 487L339 474L343 469L349 468L350 469L352 469L353 464L357 464L358 469L356 470L357 478L354 479L356 481L354 489L355 495L359 499L360 511L364 514L367 512L387 511L401 506L420 505L428 501L443 498L476 478L480 468L485 462L492 459L497 450L514 394L517 389L524 385L528 381L528 368L520 354L508 345L502 342L497 329L484 314L482 295L480 294L480 310L472 311L466 306L461 306L459 303L460 291L464 287L460 284L445 281L453 283L456 286L456 294L451 300L436 299L417 292L401 289L401 281L405 271L408 270L411 249L413 246L413 238L411 235L412 217L416 203L420 198L418 196L414 196L408 206L399 207L360 200L354 195L354 181L361 172L371 167L372 159L370 148L359 145L356 139L358 129L361 64L365 53L363 46L356 36L356 29Z",
        name: [104, 146],
      },
    ],
    source: {
      page: "https://commons.wikimedia.org/wiki/File:Sopot_fishing_boats_2.jpg",
      author: "Аимаина хикари",
      license: "CC0-1.0",
    },
  },
  {
    src: fishingBoats,
    width: 720,
    height: 301,
    marks: [
      {
        what: "boat",
        outline:
          "M208 136L207 134L196 135L197 117L192 116L192 108L190 102L185 103L182 111L168 110L167 106L163 106L160 107L162 109L161 113L157 112L145 114L138 113L129 104L127 113L125 114L123 123L120 123L119 126L115 126L112 120L108 120L107 123L104 125L89 126L64 125L62 131L64 135L64 145L66 152L69 155L86 155L84 147L84 140L91 137L95 133L106 132L129 132L130 131L129 128L126 129L125 125L129 124L131 120L138 120L138 119L141 119L143 116L149 117L148 123L145 124L146 132L143 133L143 135L150 138L151 140L155 140L156 142L158 143L167 141L168 143L175 143L176 146L205 147Z",
      },
      {
        what: "boat",
        outline:
          "M287 60L283 64L280 64L278 67L282 73L280 89L277 92L277 94L279 95L279 100L276 106L272 107L271 104L270 110L267 113L255 113L254 109L257 103L257 98L246 96L244 98L244 102L246 103L247 110L244 112L234 111L234 116L230 116L228 123L228 130L233 136L233 144L234 142L237 143L237 149L184 148L182 145L179 145L178 143L169 142L167 138L163 136L163 134L166 133L166 132L157 129L152 125L145 122L142 119L136 119L136 113L132 114L132 118L130 122L130 134L117 134L116 132L105 134L99 133L94 134L92 138L86 139L84 145L97 188L103 190L125 191L136 189L138 191L178 191L213 193L253 192L281 189L296 186L306 178L312 167L319 157L320 153L316 153L314 155L309 157L305 156L306 120L289 116L287 112L283 113L280 116L275 114L276 107L283 97L286 86L287 71L289 68Z",
      },
      {
        what: "boat",
        outline:
          "M605 17L602 14L599 14L598 38L593 41L591 65L590 72L588 74L580 74L577 78L577 81L581 85L585 86L588 90L588 93L581 97L583 104L581 106L571 106L562 102L555 100L552 96L550 97L550 101L553 103L554 110L552 112L545 112L542 110L534 115L529 115L525 112L525 107L532 100L531 90L529 82L524 82L504 110L500 118L486 136L485 140L479 147L477 147L476 152L471 159L465 164L457 168L449 176L429 175L429 166L428 162L424 161L426 158L423 154L416 152L415 148L411 147L409 145L407 145L403 149L400 149L392 146L382 140L379 143L378 149L377 151L362 149L351 150L349 148L338 147L337 149L334 149L333 153L329 154L323 160L322 164L324 166L326 174L330 212L336 230L341 233L382 231L449 233L485 232L488 231L521 231L538 228L571 227L594 220L620 220L623 218L627 218L631 217L633 214L633 210L636 208L639 208L639 201L644 189L650 184L652 178L649 173L649 158L651 122L654 120L651 116L651 113L654 112L655 110L642 107L613 107L605 105L606 96L602 94L604 67L606 66L615 54L611 48L606 42L605 39L602 35L603 21Z",
        name: [330, 96],
      },
    ],
    source: {
      page: "https://commons.wikimedia.org/wiki/File:Sopot_fishing_boats_1.jpg",
      author: "Аимаина хикари",
      license: "CC0-1.0",
    },
  },
  {
    src: intersection,
    width: 720,
    height: 579,
    marks: [
      { what: "car", outline: "M1 97L29 97L29 141L1 141Z", box: true },
      { what: "car", outline: "M1 74L32 74L32 106L1 106Z", box: true },
      { what: "car", outline: "M71 92L125 92L125 131L71 131Z", box: true },
      { what: "car", outline: "M311 368L690 368L690 529L311 529Z", name: [309, 330], box: true },
      { what: "person", outline: "M462 115L490 115L490 167L462 167Z", box: true },
      { what: "person", outline: "M498 107L518 107L518 164L498 164Z", box: true },
      { what: "person", outline: "M520 103L534 103L534 154L520 154Z", box: true },
      { what: "person", outline: "M489 93L508 93L508 136L489 136Z", name: [487, 55], box: true },
      { what: "person", outline: "M489 102L523 102L523 163L489 163Z", box: true },
      {
        what: "two_wheeler",
        outline: "M383 138L429 138L429 174L383 174Z",
        box: true,
      },
    ],
    source: {
      page: "https://commons.wikimedia.org/wiki/File:20250208_144556_Shuangshi_Ziyou_Intersaction_EW.jpg",
      author: "Saimmx",
      license: "CC0-1.0",
    },
  },
  {
    src: bison,
    width: 360,
    height: 295,
    answers: ["Bison", "1"],
    source: {
      page: "https://commons.wikimedia.org/wiki/File:American_Bison_In_Yellowstone_National_Park.jpg",
      author: "Graham Morazán",
      license: "CC0-1.0",
    },
  },
  {
    src: flamingos,
    width: 360,
    height: 295,
    answers: ["Flamingo", "6 or more"],
    source: {
      page: "https://commons.wikimedia.org/wiki/File:Flamingos_at_Bird_Paradise.jpg",
      author: "TravellerMya",
      license: "CC0-1.0",
    },
  },
  {
    src: bears,
    width: 360,
    height: 295,
    answers: ["Bear", "2"],
    source: {
      page: "https://commons.wikimedia.org/wiki/File:Happy_brown_bears.jpg",
      author: "Joselodos",
      license: "CC0-1.0",
    },
  },
  {
    src: elephants,
    width: 360,
    height: 295,
    answers: ["Elephant", "3 to 5"],
    source: {
      page: "https://commons.wikimedia.org/wiki/File:HERD_OF_ELEPHANTS_AT_MANAS_NATIONAL_PARK.jpg",
      author: "debanutosh",
      license: "CC0-1.0",
    },
  },
];
