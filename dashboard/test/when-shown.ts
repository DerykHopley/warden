/**
 * What `read` sees at the first DOM change where `find()` finds something, before anything after that commit runs. A
 * plain effect after an await runs a task later, so what it changes (focus, the shell's own state) isn't there yet
 * (#772); a `findBy…` or `waitFor` only sees it when that task happens to run first, which a loaded run doesn't wait
 * for (#1010). Call it before the change it waits for.
 *
 * When nothing shows within `withinMs`, it stops watching and fails with what it waited for, so the test fails on that
 * rather than on vitest's timeout, and no observer outlives its test.
 */
export const whenShown = <T>(
  find: () => Element | null,
  read: (shown: Element) => T,
  withinMs = 3000,
) =>
  new Promise<T>((resolve, reject) => {
    const observer = new MutationObserver(() => {
      const shown = find();
      if (shown === null) return;
      observer.disconnect();
      clearTimeout(giveUp);
      resolve(read(shown));
    });
    const giveUp = setTimeout(() => {
      observer.disconnect();
      reject(new Error(`whenShown: nothing shown within ${withinMs} ms (${find.toString()})`));
    }, withinMs);
    observer.observe(document.body, { childList: true, subtree: true });
  });
