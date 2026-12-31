/** Email addresses in whatever somebody pastes: a column of a sheet, a "To" line, a list. */
export function addressesIn(text: string): { found: string[]; unclear: string[] } {
  const found = new Set<string>();
  const unclear = new Set<string>();
  for (const word of text.split(/[\s,、，،;；؛:|<>()[\]"“”]+/)) {
    if (!word.includes("@")) {
      // "carl.acme.com" is an address whose @ was forgotten. Names and titles have no such end.
      if (/^[\w-]+(\.[\w-]+)*\.[a-z]{2,}$/i.test(word)) unclear.add(word);
      continue;
    }
    const address = word.replace(/^[.']+|[.']+$/g, "").toLowerCase();
    if (/^[^@]+@[^@.]+(\.[^@.]+)+$/.test(address)) found.add(address);
    else unclear.add(word);
  }
  return { found: [...found], unclear: [...unclear] };
}
