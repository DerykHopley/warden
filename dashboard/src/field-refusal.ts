// Reading the server's 400 into one plain sentence by each field a form shows (#1215, #1232): `refusedBody` gives its
// words as `<path>: <words>` parts, joined by `; `. Each form says which sentence a part takes; a part it names no
// field on screen for is the form's line under its button instead. The server's own words never show.

/** A form's sentence for each of its fields with something wrong. */
export type Sentences<F extends string> = Partial<Record<F, string>>;

/** A 400 read: a sentence by each field it names on screen, and the line under the button, or null when none. */
export type FieldRefusal<F extends string> = { fields: Sentences<F>; general: string | null };

/** The sentences `found` adds, each field keeping the first it was given. */
export function firstPerField<F extends string>(found: [F, string][][]): Sentences<F> {
  const sentences: Sentences<F> = {};
  for (const [field, sentence] of found.flat()) sentences[field] ??= sentence;
  return sentences;
}

/**
 * The server's 400 `words`, read part by part with `sentencesOf` (a part's path and its words, to the sentences it
 * takes). A part with no `<path>:` shape, or one `sentencesOf` gives nothing for, is `general`'s line.
 */
export function readRefusal<F extends string>(
  words: string,
  sentencesOf: (path: string, said: string) => [F, string][],
  general: string,
): FieldRefusal<F> {
  let line: string | null = null;
  const found = words.split("; ").map((part) => {
    const colon = part.indexOf(":");
    const read =
      colon === -1 ? [] : sentencesOf(part.slice(0, colon), part.slice(colon + 1).trim());
    if (read.length === 0) line = general;
    return read;
  });
  return { fields: firstPerField(found), general: line };
}

/** The first of `order` with a sentence, which takes focus; undefined when none has one. */
export const firstWithSentence = <F extends string>(order: readonly F[], sentences: Sentences<F>) =>
  order.find((field) => sentences[field] !== undefined);
