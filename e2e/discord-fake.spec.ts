// The Discord and Clerk fakes' casts (`fake-discord.ts`, spec #845, stories 4, 5 and 6): no person is in two casts,
// and no spec names a cast but its own, so a browser test's Clerk token read never lands in the Team creation API
// spec's count (#949). No page, no sign-in, and nothing the e2e server's own fake holds is changed.
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { CASTS } from "./fake-discord.ts";
import { expect, SIGNS_IN_ITSELF, test } from "./session.ts";

test(
  "the casts share no person, and no spec signs in as a cast but its own (#949)",
  SIGNS_IN_ITSELF,
  async () => {
    // A user id or token in two casts would let a browser test's Clerk token read land in the API spec's count.
    const staged = CASTS.flatMap(({ cast }) => Object.values(cast));
    const userIds = staged.map((person) => person.userId);
    expect(new Set(userIds).size).toBe(userIds.length);
    const tokens = staged.flatMap((person) => (person.token === null ? [] : [person.token]));
    expect(new Set(tokens).size).toBe(tokens.length);

    const specs = readdirSync(import.meta.dirname).filter((file) => file.endsWith(".spec.ts"));
    for (const { spec } of CASTS) expect(specs).toContain(spec);
    for (const spec of specs) {
      // This file reads every cast to check them, and signs in as no one.
      if (spec === basename(import.meta.filename)) continue;
      const text = readFileSync(join(import.meta.dirname, spec), "utf8");
      for (const { spec: owner, name, cast } of CASTS) {
        if (spec === owner) continue;
        // Each a yes or no, so a failure names the spec and what it names, not the whole file. `\b` doesn't split
        // `API_DISCORD_PEOPLE`, so `DISCORD_PEOPLE` finds the browser cast alone.
        expect(new RegExp(`\\b${name}\\b`).test(text), `${spec} names ${name}`).toBe(false);
        for (const { userId } of Object.values(cast))
          expect(text.includes(userId), `${spec} names ${userId}`).toBe(false);
      }
    }
  },
);
