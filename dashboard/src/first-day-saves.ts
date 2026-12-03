// Saving an Admin's place in their first day (#945), one place after another, so the last sent is the one the server
// keeps. Only the newest place waiting is sent: an Admin who answers quickly never queues a save per answer. The Team
// is confirmed once (#603), and its token kept for the next saves; each save is kept alive past the page, and `flush`
// waits for the saves still waiting, so Take me there leaves only once the place is saved.
import type { FirstDayPlace } from "@warden/contracts";
import type { GetToken } from "./api.ts";
import { saveFirstDayPlace, type FirstDayPlaceSaveResult } from "./me.ts";
import { confirmTeam, type TeamCheckRefused } from "./products.ts";

export type PlaceSaveResult = FirstDayPlaceSaveResult | TeamCheckRefused;

export type PlaceSaver = {
  /** Saves `place` once the saves before it have answered; null when a newer place came first, so this one wasn't sent. */
  save: (place: FirstDayPlace) => Promise<PlaceSaveResult | null>;
  /** Answers once every save waiting has answered. */
  flush: () => Promise<void>;
};

/**
 * A saver for `team`'s first-day places: the Team the page was opened in. It confirms the Team as it's made, so a save
 * made after that sends its request at once, and a reload just after an answer doesn't lose it (#990). A save made
 * before the check answers waits for it; a check that didn't confirm the Team is asked again on the next save.
 */
export function createPlaceSaver(getToken: GetToken, team: string | null): PlaceSaver {
  let newest = 0;
  // The token /api/me last confirmed `team` with: a token for that Team, so a later save needn't ask again.
  let confirmed: GetToken | null = null;
  let queue: Promise<unknown> = confirmTeam(getToken, team).then(
    (inTeam) => {
      if (inTeam.kind === "confirmed") confirmed = inTeam.getToken;
    },
    () => undefined,
  );

  async function send(place: FirstDayPlace): Promise<PlaceSaveResult> {
    if (confirmed !== null) {
      const result = await saveFirstDayPlace(confirmed, place);
      // A kept token can expire: confirm the Team again, with a fresh one, and send once more.
      if (result.kind !== "session-ended") return result;
      confirmed = null;
    }
    const inTeam = await confirmTeam(getToken, team);
    if (inTeam.kind !== "confirmed") return inTeam;
    confirmed = inTeam.getToken;
    return saveFirstDayPlace(confirmed, place);
  }

  return {
    save(place) {
      const mine = ++newest;
      const run = queue.then(() => (mine === newest ? send(place) : null));
      queue = run.catch(() => undefined);
      return run;
    },
    flush: () => queue.then(() => undefined),
  };
}
