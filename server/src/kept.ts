// A value read from an outside service and kept for a while, as the GitHub clients keep an App's slug, an installation
// token or a release list: calls while a read runs share it, a read that fails isn't kept (the next call reads again),
// and a value the service has stopped taking can be dropped before its time.

export type Kept<T> = {
  /** The kept value, read again once its time is up, or when there's none. */
  get(): Promise<T>;
  /** Forgets `stale` when it's still the kept value, so the next `get` reads again; a newer value is kept. */
  drop(stale: T): void;
};

/** What `read` answers, kept until the time it names, by `now`. */
export function kept<T>(
  read: () => Promise<{ value: T; until: number }>,
  now: () => number,
): Kept<T> {
  type Entry = { reading: Promise<T>; read?: { value: T; until: number } };
  let current: Entry | undefined;
  return {
    get() {
      if (current === undefined || (current.read !== undefined && now() >= current.read.until)) {
        const entry: Entry = {
          reading: read().then(
            (answer) => {
              entry.read = answer;
              return answer.value;
            },
            (error: unknown) => {
              if (current === entry) current = undefined;
              throw error;
            },
          ),
        };
        current = entry;
      }
      return current.reading;
    },
    drop(stale) {
      if (current?.read !== undefined && current.read.value === stale) current = undefined;
    },
  };
}
