// Word-level signals that read no language's vocabulary: they work the same in every language and script.

/** Words with at least one letter: a plain count, the same rule in every language. */
export const contentWords = (text: string): number => (text.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}'’-]*/gu) ?? []).filter((w) => /\p{L}/u.test(w)).length;

/** A name the line addresses: "Name, …" opening a sentence or "…, Name?" closing it. It needs a script with capital letters;
 *  in scripts without case a name comes from an introduction or the person's own pick. */
export function addressedName(text: string, notNames: Set<string>): string | null {
  const ok = (n: string) => n.length > 1 && !notNames.has(n.toLocaleLowerCase());
  const open = /(?:^|[.!?…]\s+)(\p{Lu}[\p{L}\p{M}'’-]+),\s/u.exec(text);
  if (open && ok(open[1]!)) return open[1]!.toLocaleLowerCase();
  const end = /[\p{Ll}\p{N}],\s+(\p{Lu}[\p{L}\p{M}'’-]+)\s*[?!.]*\s*$/u.exec(text);
  return end && ok(end[1]!) ? end[1]!.toLocaleLowerCase() : null;
}
