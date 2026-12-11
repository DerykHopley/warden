// Copying text for a person to paste: the helper and the two lines `CopyRow` shows, for Setup's agent hook (its token
// and block) and Guard Local's commands on Me and Setup (#1688), so a copy reads the same wherever it is.

/** Shown beside a Copy button once the clipboard took the text. */
export const COPIED = "Copied.";
/** Shown instead when the browser refused, or has no clipboard: the text is still on the page to select. */
export const CANT_COPY = "Couldn't copy. Select the text and copy it.";

/** Writes `text` to the clipboard: whether it took it. A browser with none, or one that refuses, didn't. */
export async function copied(text: string): Promise<boolean> {
  try {
    // A page over http, or one jsdom renders, has no clipboard at all.
    if (navigator.clipboard === undefined) return false;
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
