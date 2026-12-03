/**
 * What `read` sees at the first DOM change where `find()` finds something, before anything after that commit runs. A
 * plain effect after an await runs a task later, so what it changes (focus, the shell's own state) isn't there yet
 * (#772); a `findBy…` or `waitFor` only sees it when that task happens to run first, which a loaded run doesn't wait
 * for (#1010). Call it before the change it waits for.
 */
export const whenShown = <T>(find: () => Element | null, read: (shown: Element) => T) =>
  new Promise<T>((resolve) => {
    const observer = new MutationObserver(() => {
      const shown = find();
      if (shown === null) return;
      observer.disconnect();
      resolve(read(shown));
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
