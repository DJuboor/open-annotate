/** Looks for items by what is in them. It starts to look when somebody stops typing. */
import { useEffect, useId, useState } from "react";
import { useAddress } from "@/lib/address";
import { useShortcuts } from "@/lib/shortcuts";
import { SearchInput, TextButton } from "@/ui";

export function FindInput({ className, autoFocus }: { className?: string; autoFocus?: boolean }) {
  const { one, set } = useAddress();
  const words = one("find") ?? "";
  const [text, setText] = useState(words);
  useEffect(() => setText(words), [words]);
  useEffect(() => {
    if (text.trim() === words) return;
    const timer = setTimeout(() => set({ find: text.trim() || null, like: null }), 450);
    return () => clearTimeout(timer);
  }, [text, words, set]);
  const id = useId();
  const focus = () => document.getElementById(id)?.focus();
  useShortcuts([{ keys: "/", label: "Search", group: "Items", run: focus }]);
  return (
    <SearchInput
      id={id}
      value={text}
      onChange={setText}
      size="md"
      placeholder="Describe it, or type its name"
      className={className}
      autoFocus={autoFocus}
    />
  );
}

/** From what is like some words to what has these words in it. */
export function OnlyWith({ words, className }: { words: string; className?: string }) {
  const { set } = useAddress();
  return (
    <TextButton className={className} onClick={() => set({ q: words, find: null })}>
      Only those that contain it
    </TextButton>
  );
}
