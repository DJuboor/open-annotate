import { useEffect, useState } from "react";

/** What is typed shows at once, and is looked for a moment later. */
export function useWords(inUse: string, onChange: (words: string) => void) {
  const [words, setWords] = useState(inUse);
  const [last, setLast] = useState(inUse);
  if (inUse !== last) {
    setLast(inUse);
    if (inUse !== words.trim()) setWords(inUse);
  }
  useEffect(() => {
    if (words.trim() === last) return;
    const timer = setTimeout(() => onChange(words.trim()), 200);
    return () => clearTimeout(timer);
  });
  return [words, setWords] as const;
}
