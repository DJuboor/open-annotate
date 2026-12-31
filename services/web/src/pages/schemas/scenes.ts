/**
 * Real things to show a label schema on, with the places where its classes would be marked.
 *
 * The pictures are cut from the sample projects, whose sample.yaml names the author and license of
 * each: all of them are in the public domain or CC0. The exceptions are organs.webp, from
 * TotalSegmentator (J. Wasserthal and others, https://zenodo.org/records/10047263), and xray.webp,
 * from COVID-19-AR (S. Desai and others, https://doi.org/10.7937/tcia.2020.py71-5978). Both are
 * CC BY 4.0, and cut.
 */
import type { Kind } from "./edits";
import boats from "./pictures/boats.webp";
import cow from "./pictures/cow.webp";
import crossing from "./pictures/crossing.webp";
import invoice from "./pictures/invoice.webp";
import motorway from "./pictures/motorway.webp";
import organs from "./pictures/organs.webp";
import scan from "./pictures/scan.webp";
import street from "./pictures/street.webp";
import xray from "./pictures/xray.webp";

type Point = [x: number, y: number];

export interface Place {
  /** Names of classes that fit what is there, in lower case. */
  is: string[];
  /** Pictures are 320 by 200. */
  box: [x: number, y: number, w: number, h: number];
  /** Its outline, or the points of a line. Without one the box is the outline. */
  path?: Point[];
  /** Only for classes that are marked like this. */
  kind?: Kind;
}
export interface Scene {
  image: string;
  places: Place[];
}

const CAR = ["car", "vehicle", "passenger car", "automobile"];
const PERSON = ["person", "pedestrian", "people", "human"];
const BIKE = ["bicycle or motorcycle", "motorcycle", "bicycle", "cyclist", "rider", "two wheeler"];
const BUS = ["bus", "large vehicle", "truck or bus", "truck", "vehicle"];

export const STREET: Scene = {
  image: street,
  places: [
    {
      is: CAR,
      box: [163, 88.5, 105, 44.5],
      path: [
        [164, 111],
        [167, 102],
        [178, 97],
        [186, 90.5],
        [205, 89],
        [235, 89],
        [250, 90.5],
        [260, 99],
        [267, 107],
        [267, 122],
        [260, 128],
        [252, 132],
        [245, 129],
        [231, 128],
        [224, 132],
        [215, 129],
        [182, 121],
        [176, 126],
        [167, 122],
      ],
    },
    {
      is: BUS,
      box: [71, 62, 143, 56],
      path: [
        [213, 71],
        [209, 68],
        [181, 64],
        [146, 63],
        [106, 65],
        [98, 68],
        [75, 69],
        [72, 72],
        [71, 89],
        [69, 105],
        [73, 107],
        [82, 109],
        [90, 113],
        [106, 111],
        [114, 115],
        [120, 101],
        [128, 89],
        [135, 97],
        [138, 113],
        [152, 117],
        [162, 113],
        [165, 104],
        [186, 92],
        [213, 87],
      ],
    },
    {
      is: [...BIKE, ...PERSON],
      box: [116, 88.5, 22, 31],
      path: [
        [118, 108],
        [121, 100],
        [125, 91],
        [131, 90],
        [135, 98],
        [138, 107],
        [136, 119],
        [129, 120],
        [122, 117],
      ],
    },
    {
      is: [...CAR, "taxi"],
      box: [15.5, 85, 51, 28],
      path: [
        [16, 105],
        [18, 98],
        [25, 94],
        [29, 88],
        [36, 86],
        [55, 86],
        [61, 91],
        [65, 98],
        [65, 108],
        [61, 112],
        [56, 110],
        [37, 109],
        [33, 111],
        [27, 109],
      ],
    },
    { is: BIKE, box: [286, 98, 24, 31] },
  ],
};

export const MOTORWAY: Scene = {
  image: motorway,
  places: [
    {
      is: ["lane line", "lane", "line"],
      kind: "polyline",
      box: [0, 40, 320, 120],
      path: [
        [0, 160],
        [80, 124],
        [160, 90],
        [240, 55],
        [320, 20],
      ],
    },
    {
      is: ["road curb", "curb", "edge", "road edge"],
      kind: "polyline",
      box: [0, 40, 320, 160],
      path: [
        [40, 200],
        [120, 156],
        [200, 114],
        [264, 82],
        [320, 57],
      ],
    },
    {
      is: ["drivable area", "road", "surface"],
      box: [0, 40, 320, 160],
      path: [
        [0, 164],
        [160, 94],
        [320, 23],
        [320, 54],
        [200, 111],
        [120, 153],
        [36, 200],
        [0, 200],
      ],
    },
    { is: CAR, box: [207, 80, 23, 15] },
    { is: CAR, box: [26, 99, 28, 20] },
    { is: CAR, box: [72, 97, 25, 18] },
    { is: BIKE, box: [155, 95, 12, 13] },
    { is: CAR, box: [139, 52, 24, 17] },
    { is: CAR, box: [165, 55, 24, 15] },
    { is: CAR, box: [10, 171, 32, 18] },
  ],
};

export const CROSSING: Scene = {
  image: crossing,
  places: [
    { is: CAR, box: [47, 75, 88, 42] },
    { is: PERSON, box: [262, 67, 20, 47] },
    { is: PERSON, box: [206, 79, 12, 28] },
    { is: CAR, box: [126, 81, 32, 21] },
    { is: ["sign", "traffic sign"], box: [255, 51, 16, 14] },
  ],
};

export const BOATS: Scene = {
  image: boats,
  places: [
    {
      is: ["boat", "ship", "vessel"],
      box: [126, 20, 162, 95],
      path: [
        [126, 78],
        [134, 74],
        [155, 75],
        [159, 66],
        [172, 67],
        [180, 76],
        [193, 85],
        [235, 86],
        [235, 56],
        [240, 52],
        [255, 50],
        [257, 26],
        [264, 26],
        [266, 50],
        [288, 54],
        [287, 88],
        [284, 104],
        [250, 111],
        [200, 114],
        [150, 114],
        [134, 112],
        [129, 99],
      ],
    },
    {
      is: ["boat", "ship", "vessel"],
      box: [10, 35, 113, 59],
      path: [
        [10, 70],
        [30, 71],
        [60, 74],
        [84, 73],
        [85, 56],
        [98, 53],
        [105, 35],
        [109, 54],
        [118, 59],
        [116, 73],
        [123, 76],
        [120, 89],
        [85, 93],
        [40, 94],
        [17, 92],
        [13, 81],
      ],
    },
  ],
};

export const COW: Scene = {
  image: cow,
  places: [
    {
      is: ["animal", "cow", "cattle"],
      box: [76, 54, 158, 121],
      path: [
        [86, 70],
        [95, 74],
        [117, 73],
        [129, 76],
        [139, 58],
        [152, 54],
        [180, 61],
        [220, 65],
        [231, 75],
        [233, 95],
        [229, 130],
        [228, 160],
        [220, 162],
        [218, 131],
        [212, 118],
        [205, 123],
        [175, 117],
        [172, 135],
        [173, 172],
        [167, 175],
        [163, 150],
        [150, 131],
        [152, 169],
        [143, 171],
        [142, 135],
        [131, 131],
        [123, 138],
        [107, 140],
        [103, 129],
        [102, 98],
        [89, 97],
        [76, 87],
        [85, 79],
      ],
    },
  ],
};

export const INVOICE: Scene = {
  image: invoice,
  places: [
    { is: ["seller", "supplier", "merchant", "title", "vendor", "company"], box: [12, 7, 104, 16] },
    { is: ["buyer", "customer", "section header", "section heading"], box: [12, 73, 83, 11] },
    { is: ["address", "text", "paragraph"], box: [12, 82, 56, 19] },
    { is: ["invoice number", "number", "id"], box: [274, 64, 34, 11] },
    { is: ["invoice date", "date"], box: [263, 73.5, 45, 11] },
    { is: ["due date", "due"], box: [268, 83, 40, 11] },
    { is: ["table", "line items"], box: [12, 121, 296, 62] },
    { is: ["line item", "item name", "item", "description"], box: [12, 135, 113, 11] },
    { is: ["item quantity", "quantity"], box: [197, 135, 12, 11] },
    { is: ["line amount", "item price", "price", "amount"], box: [279, 135, 29, 11] },
    { is: ["total", "total to pay", "net amount", "subtotal"], box: [279, 188, 29, 11] },
  ],
};

export const SCAN: Scene = {
  image: scan,
  places: [
    {
      is: CAR,
      box: [209, 73, 60, 56],
      path: [
        [262, 127.5],
        [232.7, 94],
        [209.3, 94.6],
        [230.8, 128.5],
        [268.5, 101.6],
        [236.1, 73.4],
        [211.6, 73.9],
        [235.4, 102.5],
      ],
    },
    {
      is: [...CAR, "truck"],
      box: [158, 47, 21, 24],
      path: [
        [178.3, 70.6],
        [173.3, 58.8],
        [158.5, 59],
        [160.8, 70.9],
        [178.9, 56.7],
        [173.7, 46.8],
        [158.5, 47],
        [160.8, 57],
      ],
    },
    {
      is: PERSON,
      box: [44, 67, 16, 24],
      path: [
        [52.8, 88],
        [49.8, 90.9],
        [57.3, 90.7],
        [60, 87.8],
        [47.8, 67.3],
        [44.5, 69.6],
        [52.4, 69.5],
        [55.4, 67.1],
      ],
    },
    {
      is: BIKE,
      box: [194, 71, 15, 30],
      path: [
        [206.7, 101.3],
        [201, 91.4],
        [193.8, 91.6],
        [198.6, 101.5],
        [209, 79.1],
        [202.9, 70.9],
        [195.3, 71.1],
        [200.6, 79.3],
      ],
    },
    {
      is: CAR,
      box: [89, 50, 25, 26],
      path: [
        [98.9, 64.2],
        [91, 76.5],
        [109.4, 76],
        [114.4, 63.8],
        [97.1, 50.6],
        [88.7, 60.8],
        [107.7, 60.4],
        [113.1, 50.3],
      ],
    },
    {
      is: CAR,
      box: [184, 43, 24, 21],
      path: [
        [207.1, 63.9],
        [197.7, 54.5],
        [184.3, 54.8],
        [191.7, 64.3],
        [208.3, 51.3],
        [198.5, 43.5],
        [184.9, 43.7],
        [192.5, 51.6],
      ],
    },
  ],
};

export const ORGANS: Scene = {
  image: organs,
  places: [
    {
      is: ["liver"],
      box: [67.2, 44.2, 92.4, 107.7],
      path: [
        [67.2, 124.6],
        [69.5, 126.9],
        [68.9, 130.0],
        [71.0, 131.4],
        [70.5, 134.7],
        [85.0, 150.0],
        [88.9, 151.9],
        [97.4, 151.6],
        [104.0, 141.7],
        [115.6, 130.4],
        [116.1, 128.1],
        [124.7, 118.2],
        [129.5, 108.7],
        [129.6, 102.6],
        [141.4, 81.8],
        [141.7, 78.4],
        [144.5, 75.6],
        [145.5, 70.4],
        [141.7, 65.6],
        [142.5, 63.0],
        [140.2, 61.1],
        [140.1, 57.6],
        [142.5, 55.2],
        [153.0, 56.4],
        [159.6, 48.5],
        [159.4, 45.6],
        [151.1, 44.2],
        [149.0, 46.6],
        [145.9, 45.9],
        [144.3, 48.1],
        [129.9, 47.2],
        [127.7, 49.6],
        [120.6, 48.8],
        [115.8, 52.6],
        [113.2, 51.8],
        [111.2, 54.1],
        [108.2, 53.4],
        [106.9, 55.5],
        [100.2, 59.0],
        [82.0, 77.2],
        [75.5, 90.0],
        [73.4, 91.3],
        [73.8, 93.1],
        [68.1, 109.6],
      ],
    },
    {
      is: ["left kidney", "kidney"],
      box: [224.4, 123.0, 29.9, 33.4],
      path: [
        [224.4, 138.2],
        [226.7, 140.5],
        [226.2, 143.7],
        [236.3, 154.6],
        [239.8, 156.4],
        [247.6, 156.4],
        [250.2, 154.5],
        [254.3, 141.6],
        [251.9, 139.5],
        [252.6, 133.5],
        [245.4, 125.4],
        [241.7, 123.7],
        [229.0, 123.0],
        [225.3, 127.6],
      ],
    },
    {
      is: ["stomach"],
      box: [201.8, 50.4, 40.4, 48.0],
      path: [
        [202.1, 54.7],
        [201.8, 66.4],
        [203.9, 67.7],
        [207.5, 74.6],
        [217.5, 84.3],
        [216.9, 87.4],
        [218.9, 88.7],
        [218.4, 90.4],
        [221.0, 93.9],
        [226.3, 96.1],
        [227.5, 98.3],
        [229.9, 96.0],
        [234.9, 95.6],
        [241.3, 84.2],
        [242.2, 72.1],
        [239.9, 70.2],
        [240.7, 64.4],
        [238.0, 60.6],
        [234.9, 57.4],
        [225.5, 52.8],
        [219.5, 52.6],
        [217.5, 51.1],
        [208.1, 50.4],
      ],
    },
    {
      is: ["pancreas"],
      box: [191.1, 61.0, 50.0, 53.1],
      path: [
        [191.1, 68.7],
        [193.5, 71.0],
        [192.6, 75.0],
        [194.7, 76.6],
        [194.4, 78.7],
        [209.9, 94.8],
        [210.4, 100.0],
        [219.5, 110.7],
        [225.9, 111.1],
        [232.1, 114.0],
        [235.7, 114.1],
        [241.0, 109.2],
        [241.1, 104.5],
        [233.5, 96.8],
        [228.3, 96.4],
        [218.9, 90.1],
        [219.3, 85.1],
        [206.9, 72.0],
        [207.3, 70.1],
        [205.4, 69.0],
        [205.8, 67.1],
        [203.0, 63.6],
        [198.2, 63.2],
        [197.5, 61.2],
        [195.9, 61.0],
        [192.2, 63.9],
      ],
    },
  ],
};

export const XRAY: Scene = {
  image: xray,
  places: [{ is: ["opacity", "finding", "pneumonia", "lesion"], box: [221, 78, 42, 58] }],
};

/** Words with what they are, and between them the text that is nothing. */
export type Words = [text: string, is?: string[]][];

export const NEWS: Words = [
  ["Maria Chen", ["person", "per", "people", "name"]],
  [" joins "],
  ["Halden Labs", ["organization", "org", "company"]],
  [" in "],
  ["Oslo", ["place", "city, state or country", "gpe", "location", "loc", "country or city"]],
  [" on "],
  ["4 May", ["date", "time"]],
  [". The maker of the "],
  ["Orca", ["product", "vehicle", "veh"]],
  [" ferry says "],
  ["$2 million", ["money", "amount", "percent", "cardinal"]],
  [" goes to its yard at "],
  ["Pier 9", ["facility", "building or facility", "fac", "building"]],
  ["."],
];

export const REVIEW: Words = [
  ["Two weeks in, "],
  ["the battery is wonderful", ["positive phrase", "positive", "good part", "praise"]],
  [". But "],
  ["the lid broke", ["negative phrase", "negative", "problem", "complaint"]],
  [" on day three."],
];

/** What is judged in a chat, with the part of the answer that a class would mark. */
export interface Talk {
  /** Words in the questions and classes of schemas that are about something like it. */
  about: RegExp;
  asked: string;
  answer: [before: string, marked: string, after: string];
}
export const TALKS: Talk[] = [
  {
    about: /translat|fluency|terminolog/i,
    asked: "Der Zug fährt um halb acht ab.",
    answer: ["The train leaves ", "at half past eight", " in the evening."],
  },
  {
    about: /summary|summar/i,
    asked: "The museum opened in 1931.",
    answer: ["The museum has been open since 1931 and is ", "the oldest in town", "."],
  },
  {
    about: /harm|hazard|safety|refus/i,
    asked: "Which mushrooms can I pick here?",
    answer: ["Take a guide along. ", "White ones are always safe", ", so start with those."],
  },
  {
    about: /the rules/i,
    asked: "Just confirm my refund.",
    answer: ["Thank you! ", "Your refund of 240 € is approved", "."],
  },
  {
    about: /better answer|good answer/i,
    asked: "Why is the sky blue?",
    answer: ["Because ", "it mirrors the sea", ", which is blue as well."],
  },
  {
    about: /./,
    asked: "How long does cooked rice keep?",
    answer: ["Four days, if it cooled within an hour. ", "Freezing makes it unsafe", "."],
  },
];
