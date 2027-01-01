/** What papers about a kind of data report, in words. */
interface Measure {
  title: string;
  says: (share: number) => string;
  paper: string;
}

const percent = (share: number) => `${Math.round(share * 100)}%`;

export const MEASURES: Record<string, Measure> = {
  overlap: {
    title: "Overlap",
    says: (s) => `${percent(s)} of what two people marked is the same`,
    paper: "Dice",
  },
  same_50: {
    title: "The same objects",
    says: (s) => `${percent(s)} of the objects were found by both, with half of the area in common`,
    paper: "F1 at IoU 0.5",
  },
  same_time: {
    title: "The same at every moment",
    says: (s) => `${percent(s)} of the time both gave the same class`,
    paper: "Observed agreement",
  },
};
