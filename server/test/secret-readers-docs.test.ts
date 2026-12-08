// #337: the threat model's G4 and docs/google-cloud.md's `warden-run` row name every account that reads the read-only
// GitHub app's secrets, as `scripts/gcp-setup.sh` grants them. Previews share the live read-only app (#275), so its
// client secret has two readers and its private key four. #1135: the same for the Judge's three secrets, which the two
// Scan Jobs' accounts and, for Ask Warden, the two services' accounts read: TB4 names their readers, and
// docs/google-cloud.md's service rows name each one their account is granted.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../${path}`, import.meta.url)), "utf8");
const setup = read("scripts/gcp-setup.sh");
const threatModel = read("docs/threat-model.md");
const googleCloud = read("docs/google-cloud.md");

/** Each `local <name>_sa="<account>@…"` in the setup script: the variable's name to its account. */
const accounts = new Map(
  [...setup.matchAll(/local (\w+_sa)="(warden-[a-z-]+)@/g)].map((m) => [m[1], m[2]] as const),
);

/** Each top-level `NAME=(…)` array in the setup script, which may span lines: its name to its words. */
const arrays = new Map(
  [...setup.matchAll(/^([A-Z_]+)=\(([^)]*)\)/gm)].map(
    (m) => [m[1], (m[2] ?? "").split(/\s+/).filter(Boolean)] as const,
  ),
);

/** A `grant_secrets` line's secrets, each `${NAME[@]+"${NAME[@]}"}` resolved to that array's words. */
const secretsIn = (words: string) =>
  words.split(/\s+/).flatMap((word) => {
    const array = /^\$\{([A-Z_]+)\[@\]\+"\$\{\1\[@\]\}"\}$/.exec(word)?.[1];
    return array === undefined ? [word] : (arrays.get(array) ?? []);
  });

/** The accounts the setup script grants `secret` to, from its `grant_secrets "$project" "$<account>" …` lines. */
const readersOf = (secret: string) =>
  [...setup.matchAll(/^\s*grant_secrets "\$project" "\$(\w+)" (.*)$/gm)]
    .filter(([, , secrets = ""]) => secretsIn(secrets).includes(secret))
    .map(([, account = ""]) => accounts.get(account))
    .sort();

/** The accounts a piece of text names, in backticks. */
const named = (text: string) =>
  [...new Set([...text.matchAll(/`(warden-[a-z-]+)`/g)].map((m) => m[1]))]
    .filter((name) => [...accounts.values()].includes(name))
    .sort();

const row = (doc: string, first: string) =>
  doc.split("\n").find((line) => line.startsWith(`| ${first} |`)) ?? "";

/** The clause of a threat model row (split at each ". " and "; ") that first names `secret`. */
const clauseOn = (rowId: string, secret: string) =>
  row(threatModel, rowId)
    .split(/[.;] /)
    .find((part) => part.includes(`\`${secret}\``));

const READ_APP_SECRETS = ["warden-github-app-client-secret", "warden-github-app-private-key"];
const JUDGE_SECRETS = [
  "warden-openrouter-api-key",
  "warden-langfuse-public-key",
  "warden-langfuse-secret-key",
];

describe("the read-only GitHub app's secret readers", () => {
  it.each(READ_APP_SECRETS)("the setup script grants %s to at least one account", (secret) => {
    expect(readersOf(secret)).not.toEqual([]);
  });

  it.each(READ_APP_SECRETS)(
    "G4's clause on %s names exactly the accounts that read it",
    (secret) => {
      const clause = clauseOn("G4", secret);
      expect(clause, `G4 has no clause naming \`${secret}\``).toBeDefined();
      expect(named(clause ?? "")).toEqual(readersOf(secret));
    },
  );

  it("docs/google-cloud.md's warden-run row names every account that reads the client secret", () => {
    const wardenRun = row(googleCloud, "`warden-run`");
    for (const reader of readersOf("warden-github-app-client-secret")) {
      expect(wardenRun).toContain(`\`${reader}\``);
    }
  });
});

describe("the Judge's secret readers (#1135)", () => {
  it("the setup script's JUDGE_SECRETS array holds the Judge's three", () => {
    expect(arrays.get("JUDGE_SECRETS")).toEqual(JUDGE_SECRETS);
  });

  it.each(JUDGE_SECRETS)("the setup script grants %s to at least one account", (secret) => {
    expect(readersOf(secret)).not.toEqual([]);
  });

  it.each(JUDGE_SECRETS)("TB4's clause on %s names exactly the accounts that read it", (secret) => {
    const clause = clauseOn("TB4 Secret Manager", secret);
    expect(clause, `TB4 has no clause naming \`${secret}\``).toBeDefined();
    expect(named(clause ?? "")).toEqual(readersOf(secret));
  });

  it.each(["warden-run", "warden-preview-run"])(
    "docs/google-cloud.md's %s row names each Judge secret the setup script grants that account",
    (account) => {
      const granted = JUDGE_SECRETS.filter((secret) => readersOf(secret).includes(account));
      expect(granted, `the setup script grants ${account} none of the Judge's secrets`).not.toEqual(
        [],
      );
      const accountRow = row(googleCloud, `\`${account}\``);
      for (const secret of granted) expect(accountRow).toContain(`\`${secret}\``);
    },
  );
});
