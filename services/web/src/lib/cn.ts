import { type ClassValue, clsx } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

const merge = extendTailwindMerge({
  extend: {
    classGroups: {
      "font-size": [
        { text: ["micro", "caption", "small", "body", "reading", "heading", "title", "display"] },
      ],
      shadow: [{ shadow: ["pop", "dialog"] }],
    },
  },
});

/** Joins class names. Later ones win over earlier ones that set the same property. */
export function cn(...classes: ClassValue[]): string {
  return merge(clsx(classes));
}
