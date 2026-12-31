// The names list of a prepared meeting (glossary.txt) serves two readers. The recognizers take every line as a hint: a word heard
// right is right in any language. The translator may take only names, because what it is given is kept as written: an ordinary word of
// the meeting's title ("Offer", "Review") has to be translated like any other.

const words = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

/** Names to keep as written, and words only the recognizers hear of, each in the order of the list. The brief says who and what is a
 *  name; of the other lines, those that are a word of the title are not. */
export function meetingTerms(lines: readonly string[], brief: { title: string; counterparts: string }): { names: string[]; heard: string[] } {
  const known = new Set([...brief.counterparts.matchAll(/(?:name|org):\s*([^,}\]]+)/g)].map((m) => words(m[1]!).join(' ')));
  const title = new Set(words(brief.title)), names: string[] = [], heard: string[] = [];
  for (const line of lines) {
    const of = words(line);
    const inTitle = of.length === 1 && title.has(of[0]!) && !known.has(of[0]!);
    (inTitle ? heard : names).push(line);
  }
  return { names, heard };
}
