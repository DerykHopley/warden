import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  FRONTEND_API_HOST,
  minimalEnv as env,
  testPublishableKey as publishableKey,
} from "../test/helpers.ts";
import {
  ConfigError,
  DEFAULT_JUDGE_MODEL,
  gitHubReaderSettings,
  judgeSettings,
  loadConfig,
} from "./config.ts";

/** A GitHub App's key as GitHub downloads it: PKCS#1 PEM, `BEGIN RSA PRIVATE KEY`. */
const { privateKey: appKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const ecKey = generateKeyPairSync("ec", {
  namedCurve: "P-256",
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey;

/** The write GitHub app's three settings, all set. */
const githubWrite = {
  GITHUB_WRITE_APP_CLIENT_ID: "Iv23li-write-client-id-value",
  GITHUB_WRITE_APP_CLIENT_SECRET: "write-client-secret-value",
  GITHUB_WRITE_APP_PRIVATE_KEY: appKey,
};

/** Whitespace-only values, which count as empty ones do (#1123). */
const WHITESPACE = [" ", "\t", " \n "];

/** The ConfigError `run` throws. */
function configError(run: () => unknown): ConfigError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return error as ConfigError;
  }
  throw new Error("loadConfig answered");
}

describe("loadConfig", () => {
  it("reads the variables and defaults PORT to 8080", () => {
    const config = loadConfig(env);
    expect(config.port).toBe(8080);
    expect(config.clerk.secretKey).toBe("clerk-secret-value");
    expect(config.clerk.jwtKey).toBeUndefined();
  });

  it("reads PORT and the optional JWT public key", () => {
    const config = loadConfig({ ...env, PORT: "9123", CLERK_JWT_KEY: "pem" });
    expect(config.port).toBe(9123);
    expect(config.clerk.jwtKey).toBe("pem");
  });

  it("finds Clerk's Frontend API host in the publishable key", () => {
    expect(loadConfig(env).clerk.frontendApiHost).toBe(FRONTEND_API_HOST);
  });

  it("names every missing required variable, empty counting as missing, and no value", () => {
    const error = configError(() =>
      loadConfig({
        VITE_CLERK_PUBLISHABLE_KEY: publishableKey,
        PGHOST: "",
        PGPASSWORD: "pw-value",
      }),
    );
    expect(error.variables).toEqual(["CLERK_SECRET_KEY", "PGHOST", "PGUSER", "PGDATABASE"]);
    expect(error.message).not.toContain("pw-value");
  });

  // A whitespace-only value counts as an empty one (#1123), so a blank required setting stops the start as a missing one.
  it.each(WHITESPACE)(
    "names every whitespace-only required variable %j as missing, and no value",
    (blank) => {
      const error = configError(() =>
        loadConfig({
          CLERK_SECRET_KEY: blank,
          VITE_CLERK_PUBLISHABLE_KEY: blank,
          PGHOST: blank,
          PGUSER: blank,
          PGDATABASE: blank,
          PGPASSWORD: "pw-value",
        }),
      );
      expect(error.variables).toEqual([
        "CLERK_SECRET_KEY",
        "VITE_CLERK_PUBLISHABLE_KEY",
        "PGHOST",
        "PGUSER",
        "PGDATABASE",
      ]);
      expect(error.message).toBe(
        "Missing or invalid environment variable(s): CLERK_SECRET_KEY, VITE_CLERK_PUBLISHABLE_KEY, PGHOST, PGUSER, PGDATABASE",
      );
    },
  );

  // Each optional setting, whitespace-only, reads as it does unset (#1123). K_SERVICE isn't one: a blank one still
  // counts as Cloud Run (below), and OPENROUTER_API_KEY has its own case in the Ask Warden block.
  it.each(
    [
      "CLERK_JWT_KEY",
      "CLERK_AUTHORIZED_PARTIES",
      "WARDEN_SCAN_JOB",
      "WARDEN_PSEUDONYM_KEY",
      "WARDEN_TEAM_CREATORS",
      "WARDEN_OPERATORS",
      "WARDEN_TOTAL_SPENDING_LIMIT_USD",
    ].flatMap((name) => WHITESPACE.map((blank) => [name, blank])),
  )("reads a whitespace-only %s %j as unset", (name, blank) => {
    expect(loadConfig({ ...env, [name]: blank })).toEqual(loadConfig(env));
  });

  it("refuses a publishable key that holds no Frontend API host, without printing it", () => {
    const bad = "pk_test_bm90LWEtaG9zdA";
    const run = () => loadConfig({ ...env, VITE_CLERK_PUBLISHABLE_KEY: bad });
    expect(run).toThrow(/VITE_CLERK_PUBLISHABLE_KEY/);
    expect(run).not.toThrow(new RegExp(bad));
  });

  it("refuses a PORT that isn't a port number", () => {
    expect(() => loadConfig({ ...env, PORT: "http" })).toThrow(/PORT/);
  });

  it("refuses a PORT past 65535", () => {
    expect(() => loadConfig({ ...env, PORT: "65536" })).toThrow(/PORT/);
  });

  // PORT 0 is any free port, which the "listening" line names: the start-up tests' servers take it, as a port picked
  // for them and released can be taken by another file's socket before they listen on it (#1056).
  it("reads PORT 0, any free port", () => {
    expect(loadConfig({ ...env, PORT: "0" }).port).toBe(0);
  });

  // A blank PORT would coerce to 0 and start on a random port, so only "0" itself means any free port (#1064).
  it.each([" "])("refuses a whitespace-only PORT %j, naming PORT", (port) => {
    expect(configError(() => loadConfig({ ...env, PORT: port })).variables).toEqual(["PORT"]);
  });

  it("reads an empty PORT as unset, 8080", () => {
    expect(loadConfig({ ...env, PORT: "" }).port).toBe(8080);
  });

  it("knows it's on Cloud Run when K_SERVICE is set, and not otherwise", () => {
    const onCloudRun = {
      ...env,
      K_SERVICE: "warden",
      CLERK_AUTHORIZED_PARTIES: "https://w.example",
    };
    expect(loadConfig(onCloudRun).behindCloudRun).toBe(true);
    expect(loadConfig(env).behindCloudRun).toBe(false);
    expect(loadConfig({ ...env, K_SERVICE: "" }).behindCloudRun).toBe(false);
  });

  it("reads the dashboard origins Clerk tokens may be made for, comma-separated", () => {
    const config = loadConfig({
      ...env,
      CLERK_AUTHORIZED_PARTIES: "https://warden.example, https://preview.warden.example",
    });
    expect(config.clerk.authorizedParties).toEqual([
      "https://warden.example",
      "https://preview.warden.example",
    ]);
  });

  it("defaults the origins to the local dashboard's, off Cloud Run only", () => {
    expect(loadConfig(env).clerk.authorizedParties).toEqual(["http://localhost:5173"]);
    expect(() => loadConfig({ ...env, K_SERVICE: "warden" })).toThrow(/CLERK_AUTHORIZED_PARTIES/);
  });

  // A blank value never turns a protection off: a whitespace-only K_SERVICE still counts as Cloud Run (#1123), as it
  // does for WARDEN_JUDGE_LOCALHOST, so the origins must still be named.
  it.each(WHITESPACE)(
    "counts a whitespace-only K_SERVICE %j as Cloud Run, so the origins must be named",
    (blank) => {
      expect(configError(() => loadConfig({ ...env, K_SERVICE: blank })).variables).toEqual([
        "CLERK_AUTHORIZED_PARTIES",
      ]);
      expect(
        loadConfig({ ...env, K_SERVICE: blank, CLERK_AUTHORIZED_PARTIES: "https://w.example" })
          .behindCloudRun,
      ).toBe(true);
    },
  );

  it("reads the Scan Job's resource name, and leaves it undefined when unset or empty", () => {
    const name = "projects/p/locations/europe-west1/jobs/warden-scan";
    expect(loadConfig({ ...env, WARDEN_SCAN_JOB: name }).scanJob).toBe(name);
    expect(loadConfig(env).scanJob).toBeUndefined();
    expect(loadConfig({ ...env, WARDEN_SCAN_JOB: "" }).scanJob).toBeUndefined();
  });

  it.each([
    "projects/example.com:my-project/locations/europe-west1/jobs/warden-scan",
    "projects/123456789/locations/europe-west1/jobs/warden-scan",
  ])("accepts a Scan Job in a domain-scoped project or a project number: %s", (name) => {
    expect(loadConfig({ ...env, WARDEN_SCAN_JOB: name }).scanJob).toBe(name);
  });

  it.each([
    ["a bare job name", "warden-scan"],
    ["a URL", "https://run.googleapis.com/v2/projects/p/locations/europe-west1/jobs/warden-scan"],
    ["a project of ..", "projects/../locations/r/jobs/j"],
    ["a project of .", "projects/./locations/r/jobs/j"],
  ])("refuses a Scan Job named by %s, naming only WARDEN_SCAN_JOB", (_name, value) => {
    const error = configError(() => loadConfig({ ...env, WARDEN_SCAN_JOB: value }));
    expect(error.variables).toEqual(["WARDEN_SCAN_JOB"]);
  });

  describe("the GitHub app's settings", () => {
    const github = {
      GITHUB_APP_CLIENT_ID: "Iv23li-client-id-value",
      GITHUB_APP_CLIENT_SECRET: "client-secret-value",
      GITHUB_APP_PRIVATE_KEY: appKey,
    };

    it("reads all three into github", () => {
      expect(loadConfig({ ...env, ...github }).github).toEqual({
        clientId: "Iv23li-client-id-value",
        clientSecret: "client-secret-value",
        privateKey: appKey,
      });
    });

    it("leaves github undefined when none is set, or all are empty", () => {
      expect(loadConfig(env).github).toBeUndefined();
      const empty = {
        GITHUB_APP_CLIENT_ID: "",
        GITHUB_APP_CLIENT_SECRET: "",
        GITHUB_APP_PRIVATE_KEY: "",
      };
      expect(loadConfig({ ...env, ...empty }).github).toBeUndefined();
    });

    it.each(WHITESPACE)(
      "leaves github undefined when all three are whitespace-only %j",
      (blank) => {
        const blanks = {
          GITHUB_APP_CLIENT_ID: blank,
          GITHUB_APP_CLIENT_SECRET: blank,
          GITHUB_APP_PRIVATE_KEY: blank,
        };
        expect(loadConfig({ ...env, ...blanks }).github).toBeUndefined();
      },
    );

    it.each(Object.keys(github).flatMap((name) => WHITESPACE.map((blank) => [name, blank])))(
      "names a whitespace-only %s %j beside the other two set, and no value",
      (name, blank) => {
        const error = configError(() => loadConfig({ ...env, ...github, [name]: blank }));
        expect(error.variables).toEqual([name]);
        expect(error.message).not.toContain(github.GITHUB_APP_CLIENT_SECRET);
        expect(error.message).not.toContain("BEGIN");
      },
    );

    it.each([
      [
        "only the client id",
        { GITHUB_APP_CLIENT_ID: github.GITHUB_APP_CLIENT_ID },
        ["GITHUB_APP_CLIENT_SECRET", "GITHUB_APP_PRIVATE_KEY"],
      ],
      [
        "the id and secret, the key empty",
        { ...github, GITHUB_APP_PRIVATE_KEY: "" },
        ["GITHUB_APP_PRIVATE_KEY"],
      ],
    ])("with %s, names each missing one and no value", (_name, some, missing) => {
      const error = configError(() => loadConfig({ ...env, ...some }));
      expect(error.variables).toEqual(missing);
      for (const value of Object.values(some).filter((value) => value !== "")) {
        expect(error.message).not.toContain(value);
      }
      expect(error.message).not.toContain("BEGIN");
    });

    it.each([
      ["a value that isn't a PEM", "not-a-key-value"],
      ["a public key", publicKey],
      ["a private key that isn't RSA", ecKey],
    ])("refuses a private key that is %s, naming only it and no value", (_name, value) => {
      const error = configError(() =>
        loadConfig({ ...env, ...github, GITHUB_APP_PRIVATE_KEY: value }),
      );
      expect(error.variables).toEqual(["GITHUB_APP_PRIVATE_KEY"]);
      expect(error.message).not.toContain(value);
      expect(error.message).not.toContain("BEGIN");
      expect(error.message).not.toContain(github.GITHUB_APP_CLIENT_SECRET);
    });

    it("names the missing ones along with a key that isn't one", () => {
      const error = configError(() =>
        loadConfig({
          ...env,
          GITHUB_APP_CLIENT_ID: github.GITHUB_APP_CLIENT_ID,
          GITHUB_APP_PRIVATE_KEY: "not-a-key-value",
        }),
      );
      expect(error.variables).toEqual(["GITHUB_APP_CLIENT_SECRET", "GITHUB_APP_PRIVATE_KEY"]);
      expect(error.message).not.toContain("not-a-key-value");
    });

    it("names a missing GitHub variable along with a missing required one", () => {
      const error = configError(() =>
        loadConfig({
          ...env,
          CLERK_SECRET_KEY: "",
          GITHUB_APP_CLIENT_ID: github.GITHUB_APP_CLIENT_ID,
        }),
      );
      expect(error.variables).toEqual([
        "CLERK_SECRET_KEY",
        "GITHUB_APP_CLIENT_SECRET",
        "GITHUB_APP_PRIVATE_KEY",
      ]);
    });
  });

  describe("the write GitHub app's settings", () => {
    it("reads all three into githubWrite, apart from the read app's", () => {
      const config = loadConfig({ ...env, ...githubWrite });
      expect(config.githubWrite).toEqual({
        clientId: "Iv23li-write-client-id-value",
        clientSecret: "write-client-secret-value",
        privateKey: appKey,
      });
      expect(config.github).toBeUndefined();
    });

    it("leaves githubWrite undefined when none is set", () => {
      expect(loadConfig(env).githubWrite).toBeUndefined();
    });

    it.each(WHITESPACE)(
      "leaves githubWrite undefined when all three are whitespace-only %j",
      (blank) => {
        const blanks = {
          GITHUB_WRITE_APP_CLIENT_ID: blank,
          GITHUB_WRITE_APP_CLIENT_SECRET: blank,
          GITHUB_WRITE_APP_PRIVATE_KEY: blank,
        };
        expect(loadConfig({ ...env, ...blanks }).githubWrite).toBeUndefined();
      },
    );

    it.each(Object.keys(githubWrite).flatMap((name) => WHITESPACE.map((blank) => [name, blank])))(
      "names a whitespace-only %s %j beside the other two set, and no value",
      (name, blank) => {
        const error = configError(() => loadConfig({ ...env, ...githubWrite, [name]: blank }));
        expect(error.variables).toEqual([name]);
        expect(error.message).not.toContain(githubWrite.GITHUB_WRITE_APP_CLIENT_SECRET);
        expect(error.message).not.toContain("BEGIN");
      },
    );

    it.each([
      [
        "only the client id",
        { GITHUB_WRITE_APP_CLIENT_ID: githubWrite.GITHUB_WRITE_APP_CLIENT_ID },
        ["GITHUB_WRITE_APP_CLIENT_SECRET", "GITHUB_WRITE_APP_PRIVATE_KEY"],
      ],
      [
        "the id and secret, the key empty",
        { ...githubWrite, GITHUB_WRITE_APP_PRIVATE_KEY: "" },
        ["GITHUB_WRITE_APP_PRIVATE_KEY"],
      ],
      [
        "only the secret and key",
        {
          GITHUB_WRITE_APP_CLIENT_SECRET: githubWrite.GITHUB_WRITE_APP_CLIENT_SECRET,
          GITHUB_WRITE_APP_PRIVATE_KEY: appKey,
        },
        ["GITHUB_WRITE_APP_CLIENT_ID"],
      ],
    ])("with %s, names each missing one and no value", (_name, some, missing) => {
      const error = configError(() => loadConfig({ ...env, ...some }));
      expect(error.variables).toEqual(missing);
      for (const value of Object.values(some).filter((value) => value !== "")) {
        expect(error.message).not.toContain(value);
      }
      expect(error.message).not.toContain("BEGIN");
    });

    // The read app's cases above cover each kind of bad key; this one shows the write app's key is checked the same way.
    it("refuses a private key that isn't RSA, naming only it and no value", () => {
      const error = configError(() =>
        loadConfig({ ...env, ...githubWrite, GITHUB_WRITE_APP_PRIVATE_KEY: ecKey }),
      );
      expect(error.variables).toEqual(["GITHUB_WRITE_APP_PRIVATE_KEY"]);
      expect(error.message).not.toContain("BEGIN");
      expect(error.message).not.toContain(githubWrite.GITHUB_WRITE_APP_CLIENT_SECRET);
    });

    it("names a missing write-app variable along with the read app's missing ones", () => {
      const error = configError(() =>
        loadConfig({
          ...env,
          GITHUB_APP_CLIENT_ID: "Iv23li-client-id-value",
          GITHUB_WRITE_APP_CLIENT_ID: githubWrite.GITHUB_WRITE_APP_CLIENT_ID,
        }),
      );
      expect(error.variables).toEqual([
        "GITHUB_APP_CLIENT_SECRET",
        "GITHUB_APP_PRIVATE_KEY",
        "GITHUB_WRITE_APP_CLIENT_SECRET",
        "GITHUB_WRITE_APP_PRIVATE_KEY",
      ]);
    });
  });

  describe("Ask Warden's OpenRouter key (OPENROUTER_API_KEY, spec #1072)", () => {
    it("leaves openRouterApiKey undefined when unset or empty, so Ask Warden answers 503", () => {
      expect(loadConfig(env).openRouterApiKey).toBeUndefined();
      expect(loadConfig({ ...env, OPENROUTER_API_KEY: "" }).openRouterApiKey).toBeUndefined();
    });

    // A blank key would be sent as a blank bearer token, a 502 after a call rather than a 503 with none (#1123).
    it.each(WHITESPACE)("leaves openRouterApiKey undefined when whitespace-only %j", (blank) => {
      expect(loadConfig({ ...env, OPENROUTER_API_KEY: blank }).openRouterApiKey).toBeUndefined();
    });

    it("reads a key with spaces around it as given, untrimmed", () => {
      expect(loadConfig({ ...env, OPENROUTER_API_KEY: " sk-or-v1-test " }).openRouterApiKey).toBe(
        " sk-or-v1-test ",
      );
    });

    it("reads the key when set", () => {
      expect(loadConfig({ ...env, OPENROUTER_API_KEY: "sk-or-v1-test" }).openRouterApiKey).toBe(
        "sk-or-v1-test",
      );
    });
  });

  describe("Langfuse's settings for Ask Warden's trace (LANGFUSE_*, #1136), read as judgeSettings reads them", () => {
    const keys = { LANGFUSE_PUBLIC_KEY: "pk-lf-1", LANGFUSE_SECRET_KEY: "sk-lf-1" };

    it("reads both keys, with Langfuse's EU region unless LANGFUSE_BASE_URL names another", () => {
      expect(loadConfig({ ...env, ...keys }).langfuse).toEqual({
        publicKey: "pk-lf-1",
        secretKey: "sk-lf-1",
        baseUrl: "https://cloud.langfuse.com",
      });
      expect(
        loadConfig({ ...env, ...keys, LANGFUSE_BASE_URL: "https://us.cloud.langfuse.com" })
          .langfuse,
      ).toEqual({
        publicKey: "pk-lf-1",
        secretKey: "sk-lf-1",
        baseUrl: "https://us.cloud.langfuse.com",
      });
    });

    it("leaves langfuse undefined with neither key, or both empty, so nothing is traced", () => {
      expect(loadConfig(env).langfuse).toBeUndefined();
      expect(
        loadConfig({
          ...env,
          LANGFUSE_PUBLIC_KEY: "",
          LANGFUSE_SECRET_KEY: "",
          LANGFUSE_BASE_URL: "",
        }).langfuse,
      ).toBeUndefined();
      expect(
        loadConfig({ ...env, LANGFUSE_BASE_URL: "http://langfuse.example" }).langfuse,
      ).toBeUndefined();
    });

    it.each(WHITESPACE)(
      "leaves langfuse undefined with both keys whitespace-only %j, so nothing is traced",
      (blank) => {
        expect(
          loadConfig({
            ...env,
            LANGFUSE_PUBLIC_KEY: blank,
            LANGFUSE_SECRET_KEY: blank,
            LANGFUSE_BASE_URL: blank,
          }).langfuse,
        ).toBeUndefined();
      },
    );

    it.each(WHITESPACE)(
      "takes Langfuse's EU region for a whitespace-only LANGFUSE_BASE_URL %j",
      (blank) => {
        expect(loadConfig({ ...env, ...keys, LANGFUSE_BASE_URL: blank }).langfuse?.baseUrl).toBe(
          "https://cloud.langfuse.com",
        );
      },
    );

    it.each<[string, Record<string, string>, string]>([
      [
        "LANGFUSE_PUBLIC_KEY alone",
        { LANGFUSE_PUBLIC_KEY: "pk-lf-planted" },
        "LANGFUSE_SECRET_KEY",
      ],
      [
        "LANGFUSE_PUBLIC_KEY beside an empty LANGFUSE_SECRET_KEY",
        { LANGFUSE_PUBLIC_KEY: "pk-lf-planted", LANGFUSE_SECRET_KEY: "" },
        "LANGFUSE_SECRET_KEY",
      ],
      ...WHITESPACE.map((blank): [string, Record<string, string>, string] => [
        `LANGFUSE_SECRET_KEY beside a whitespace-only LANGFUSE_PUBLIC_KEY ${JSON.stringify(blank)}`,
        { LANGFUSE_PUBLIC_KEY: blank, LANGFUSE_SECRET_KEY: "sk-lf-planted" },
        "LANGFUSE_PUBLIC_KEY",
      ]),
    ])("refuses %s at start, naming the one missing and no value", (_name, set, missing) => {
      const error = configError(() => loadConfig({ ...env, ...set }));
      expect(error.variables).toEqual([missing]);
      expect(error.message).not.toContain("planted");
    });

    it.each(["http://langfuse.example", "langfuse.example"])(
      "refuses LANGFUSE_BASE_URL=%s with the keys set, which isn't https, naming the variable",
      (url) => {
        const error = configError(() => loadConfig({ ...env, ...keys, LANGFUSE_BASE_URL: url }));
        expect(error.variables).toEqual(["LANGFUSE_BASE_URL"]);
        expect(error.message).not.toContain("langfuse.example");
      },
    );
  });

  describe("the pseudonym key (WARDEN_PSEUDONYM_KEY)", () => {
    const hex = "0123456789abcdefFEDCBA9876543210".repeat(2);

    it("leaves pseudonymKey undefined when unset or empty", () => {
      expect(loadConfig(env).pseudonymKey).toBeUndefined();
      expect(loadConfig({ ...env, WARDEN_PSEUDONYM_KEY: "" }).pseudonymKey).toBeUndefined();
    });

    it("reads 64 hex digits as the key's 32 bytes", () => {
      const key = loadConfig({ ...env, WARDEN_PSEUDONYM_KEY: hex }).pseudonymKey;
      expect(key).toEqual(Buffer.from(hex, "hex"));
      expect(key?.length).toBe(32);
    });

    it.each([
      ["63 hex digits", hex.slice(1)],
      ["a digit that isn't hex", `${hex.slice(1)}g`],
      ["spaces around it", ` ${hex} `],
    ])("refuses %s, naming only WARDEN_PSEUDONYM_KEY and never its value", (_name, value) => {
      const error = configError(() => loadConfig({ ...env, WARDEN_PSEUDONYM_KEY: value }));
      expect(error.variables).toEqual(["WARDEN_PSEUDONYM_KEY"]);
      expect(error.message).not.toContain(value.trim());
    });
  });

  describe("the Laptop profiles' secrets key (WARDEN_PROFILE_SECRETS_KEY)", () => {
    const hex = "fedcba9876543210FEDCBA9876543210".repeat(2);

    it("leaves profileSecretsKey undefined when unset or empty", () => {
      expect(loadConfig(env).profileSecretsKey).toBeUndefined();
      expect(
        loadConfig({ ...env, WARDEN_PROFILE_SECRETS_KEY: "" }).profileSecretsKey,
      ).toBeUndefined();
    });

    it("reads 64 hex digits as the key's 32 bytes", () => {
      const key = loadConfig({ ...env, WARDEN_PROFILE_SECRETS_KEY: hex }).profileSecretsKey;
      expect(key).toEqual(Buffer.from(hex, "hex"));
      expect(key?.length).toBe(32);
    });

    it.each([
      ["63 hex digits", hex.slice(1)],
      ["65 hex digits", `${hex}0`],
      ["a digit that isn't hex", `${hex.slice(1)}g`],
      ["spaces around it", ` ${hex} `],
    ])("refuses %s, naming only WARDEN_PROFILE_SECRETS_KEY and never its value", (_name, value) => {
      const error = configError(() => loadConfig({ ...env, WARDEN_PROFILE_SECRETS_KEY: value }));
      expect(error.variables).toEqual(["WARDEN_PROFILE_SECRETS_KEY"]);
      expect(error.message).not.toContain(value.trim());
    });
  });

  describe("Guard Local's release repo (GUARD_LOCAL_RELEASE_REPO, _INSTALLATION_ID)", () => {
    const release = {
      GUARD_LOCAL_RELEASE_REPO: "DerykHopley/warden",
      GUARD_LOCAL_RELEASE_INSTALLATION_ID: "12345678",
    };

    it("leaves guardLocalRelease undefined when both are unset or empty", () => {
      expect(loadConfig(env).guardLocalRelease).toBeUndefined();
      expect(
        loadConfig({
          ...env,
          GUARD_LOCAL_RELEASE_REPO: "",
          GUARD_LOCAL_RELEASE_INSTALLATION_ID: "",
        }).guardLocalRelease,
      ).toBeUndefined();
    });

    it("reads the repo's owner and name, and the installation id", () => {
      expect(loadConfig({ ...env, ...release }).guardLocalRelease).toEqual({
        owner: "DerykHopley",
        name: "warden",
        installationId: 12345678,
      });
    });

    // The edges of the form scripts/cloud-run-deploy.sh lets through (#733): what it accepts, this accepts too.
    it("reads a repo with `_`, `.` and `-`, and the largest safe installation id", () => {
      expect(
        loadConfig({
          ...env,
          GUARD_LOCAL_RELEASE_REPO: "Some_Org/repo.name-2",
          GUARD_LOCAL_RELEASE_INSTALLATION_ID: "9007199254740991",
        }).guardLocalRelease,
      ).toEqual({ owner: "Some_Org", name: "repo.name-2", installationId: 9007199254740991 });
    });

    it.each([
      [
        "the repo alone",
        { GUARD_LOCAL_RELEASE_REPO: "DerykHopley/warden" },
        "GUARD_LOCAL_RELEASE_INSTALLATION_ID",
      ],
      [
        "the id alone",
        { GUARD_LOCAL_RELEASE_INSTALLATION_ID: "12345678" },
        "GUARD_LOCAL_RELEASE_REPO",
      ],
    ])("refuses %s, naming the one missing", (_name, set, missing) => {
      const error = configError(() => loadConfig({ ...env, ...set }));
      expect(error.variables).toEqual([missing]);
    });

    it.each([
      ["no slash", "warden-repo-value"],
      ["two slashes", "owner-value/warden/extra"],
      ["an empty owner", "/warden-value"],
      ["a dot-dot name", "owner-value/.."],
      ["a space", "owner-value/war den"],
      ["a URL", "https://github.com/owner-value/warden"],
    ])(
      "refuses a repo with %s, naming only GUARD_LOCAL_RELEASE_REPO and never its value",
      (_name, value) => {
        const error = configError(() =>
          loadConfig({ ...env, ...release, GUARD_LOCAL_RELEASE_REPO: value }),
        );
        expect(error.variables).toEqual(["GUARD_LOCAL_RELEASE_REPO"]);
        expect(error.message).not.toContain(value);
      },
    );

    it.each([
      ["zero", "0"],
      ["a negative number", "-4242"],
      ["a decimal", "4242.5"],
      ["a word", "four-two-four-two"],
      ["a leading zero", "04242"],
      ["one past the safe integers", "9007199254740993"],
    ])(
      "refuses an id that's %s, naming only GUARD_LOCAL_RELEASE_INSTALLATION_ID and never its value",
      (_name, value) => {
        const error = configError(() =>
          loadConfig({ ...env, ...release, GUARD_LOCAL_RELEASE_INSTALLATION_ID: value }),
        );
        expect(error.variables).toEqual(["GUARD_LOCAL_RELEASE_INSTALLATION_ID"]);
        expect(error.message).not.toContain(value);
      },
    );
  });

  describe("the Judge's localhost setting (WARDEN_JUDGE_LOCALHOST)", () => {
    const onCloudRun = { K_SERVICE: "warden", CLERK_AUTHORIZED_PARTIES: "https://w.example" };

    it("is on with 1, and off unset or empty", () => {
      expect(loadConfig({ ...env, WARDEN_JUDGE_LOCALHOST: "1" }).judgeLocalhost).toBe(true);
      expect(loadConfig(env).judgeLocalhost).toBe(false);
      expect(loadConfig({ ...env, WARDEN_JUDGE_LOCALHOST: "" }).judgeLocalhost).toBe(false);
    });

    it("refuses any other value, naming the variable", () => {
      const error = configError(() => loadConfig({ ...env, WARDEN_JUDGE_LOCALHOST: "yes" }));
      expect(error.variables).toEqual(["WARDEN_JUDGE_LOCALHOST"]);
    });

    // Not #1123's rule: reading a blank value as unset would let the server start where it refuses to (#1254).
    it("still refuses a whitespace-only value, naming the variable", () => {
      const error = configError(() => loadConfig({ ...env, WARDEN_JUDGE_LOCALHOST: " " }));
      expect(error.variables).toEqual(["WARDEN_JUDGE_LOCALHOST"]);
    });

    it.each([
      ["K_SERVICE", onCloudRun],
      ["CLOUD_RUN_JOB", { CLOUD_RUN_JOB: "warden-scan" }],
    ])("refuses 1 on Cloud Run (%s set), naming the variable", (_name, cloudRun) => {
      const error = configError(() =>
        loadConfig({ ...env, ...cloudRun, WARDEN_JUDGE_LOCALHOST: "1" }),
      );
      expect(error.variables).toEqual(["WARDEN_JUDGE_LOCALHOST"]);
      expect(loadConfig({ ...env, ...cloudRun }).judgeLocalhost).toBe(false);
    });
  });

  describe("the Team creators list (WARDEN_TEAM_CREATORS)", () => {
    it("is empty, so nobody may create a Team, when unset or empty", () => {
      expect(loadConfig(env).teamCreators).toEqual([]);
      expect(loadConfig({ ...env, WARDEN_TEAM_CREATORS: "" }).teamCreators).toEqual([]);
    });

    it("reads Clerk user ids, comma-separated, trimming spaces", () => {
      expect(
        loadConfig({ ...env, WARDEN_TEAM_CREATORS: "user_2abc, user_e2e_ada" }).teamCreators,
      ).toEqual(["user_2abc", "user_e2e_ada"]);
    });

    it.each([
      ["an email address", "owner@example.com"],
      ["an empty entry", "user_2abc,,user_3def"],
      ["an organization id", "org_2abc"],
    ])("refuses %s, naming the variable and never its value", (_name, value) => {
      const error = configError(() => loadConfig({ ...env, WARDEN_TEAM_CREATORS: value }));
      expect(error.variables).toEqual(["WARDEN_TEAM_CREATORS"]);
      expect(error.message).not.toContain(value);
    });
  });

  describe("the Operators (WARDEN_OPERATORS, #1712)", () => {
    it("is empty, so nobody reads Feedback, when unset or empty", () => {
      expect(loadConfig(env).operators).toEqual([]);
      expect(loadConfig({ ...env, WARDEN_OPERATORS: "" }).operators).toEqual([]);
    });

    it("reads Clerk user ids, comma-separated, trimming spaces", () => {
      expect(loadConfig({ ...env, WARDEN_OPERATORS: "user_2abc, user_e2e_ada" }).operators).toEqual(
        ["user_2abc", "user_e2e_ada"],
      );
    });

    it.each([
      ["an email address", "owner@example.com"],
      ["an empty entry", "user_2abc,,user_3def"],
      ["an organization id", "org_2abc"],
    ])("refuses %s, naming the variable and never its value", (_name, value) => {
      const error = configError(() => loadConfig({ ...env, WARDEN_OPERATORS: value }));
      expect(error.variables).toEqual(["WARDEN_OPERATORS"]);
      expect(error.message).not.toContain(value);
    });
  });

  describe("the Total spending limit (WARDEN_TOTAL_SPENDING_LIMIT_USD, #1710)", () => {
    it("is $0.50 when unset or empty", () => {
      expect(loadConfig(env).totalSpendingLimitUsd).toBe(0.5);
      expect(
        loadConfig({ ...env, WARDEN_TOTAL_SPENDING_LIMIT_USD: "" }).totalSpendingLimitUsd,
      ).toBe(0.5);
    });

    it.each([
      ["0", 0],
      ["0.01", 0.01],
      ["2", 2],
      ["12.5", 12.5],
    ])("reads %s as $%s", (value, usd) => {
      expect(
        loadConfig({ ...env, WARDEN_TOTAL_SPENDING_LIMIT_USD: value }).totalSpendingLimitUsd,
      ).toBe(usd);
    });

    it.each([
      ["a dollar sign", "$0.50"],
      ["a negative amount", "-1"],
      ["a word", "half"],
      ["a comma", "0,50"],
      ["a bare point", "."],
    ])("refuses %s, naming the variable", (_name, value) => {
      const error = configError(() =>
        loadConfig({ ...env, WARDEN_TOTAL_SPENDING_LIMIT_USD: value }),
      );
      expect(error.variables).toEqual(["WARDEN_TOTAL_SPENDING_LIMIT_USD"]);
    });
  });

  describe("the Team creation limit (WARDEN_TEAM_CREATION_LIMIT, spec #845)", () => {
    it.each(["discord", "open"] as const)("reads %s", (limit) => {
      expect(loadConfig({ ...env, WARDEN_TEAM_CREATION_LIMIT: limit }).teamCreationLimit).toBe(
        limit,
      );
    });

    it("is discord when unset or empty", () => {
      expect(loadConfig(env).teamCreationLimit).toBe("discord");
      expect(loadConfig({ ...env, WARDEN_TEAM_CREATION_LIMIT: "" }).teamCreationLimit).toBe(
        "discord",
      );
    });

    it.each(["Discord"])("refuses %s, naming the variable", (value) => {
      const error = configError(() => loadConfig({ ...env, WARDEN_TEAM_CREATION_LIMIT: value }));
      expect(error.variables).toEqual(["WARDEN_TEAM_CREATION_LIMIT"]);
    });
  });

  describe("the Discord server (WARDEN_DISCORD_SERVER_ID, spec #845)", () => {
    it.each(["12345678901234567", "12345678901234567890"])("reads %s", (id) => {
      expect(loadConfig({ ...env, WARDEN_DISCORD_SERVER_ID: id }).discordServerId).toBe(id);
    });

    it("is none when unset or empty", () => {
      expect(loadConfig(env).discordServerId).toBeUndefined();
      expect(loadConfig({ ...env, WARDEN_DISCORD_SERVER_ID: "" }).discordServerId).toBeUndefined();
    });

    it.each([
      ["letters", "abc"],
      ["a 16-digit id", "1234567890123456"],
      ["a 21-digit id", "123456789012345678901"],
    ])("refuses %s, naming the variable", (_name, value) => {
      const error = configError(() => loadConfig({ ...env, WARDEN_DISCORD_SERVER_ID: value }));
      expect(error.variables).toEqual(["WARDEN_DISCORD_SERVER_ID"]);
    });
  });

  it.each([
    ["a path", "https://warden.example/app"],
    ["no scheme", "warden.example"],
    ["an empty entry", "https://warden.example,,"],
  ])("refuses an origin with %s", (_name, value) => {
    expect(() => loadConfig({ ...env, CLERK_AUTHORIZED_PARTIES: value })).toThrow(
      /CLERK_AUTHORIZED_PARTIES/,
    );
  });
});

describe("gitHubReaderSettings (the Scan Job's)", () => {
  const reader = { GITHUB_APP_CLIENT_ID: "Iv23li-client-id-value", GITHUB_APP_PRIVATE_KEY: appKey };

  it("answers undefined with neither variable, or both empty", () => {
    expect(gitHubReaderSettings({})).toBeUndefined();
    expect(
      gitHubReaderSettings({ GITHUB_APP_CLIENT_ID: "", GITHUB_APP_PRIVATE_KEY: "" }),
    ).toBeUndefined();
  });

  it.each(WHITESPACE)("answers undefined with both variables whitespace-only %j", (blank) => {
    expect(
      gitHubReaderSettings({ GITHUB_APP_CLIENT_ID: blank, GITHUB_APP_PRIVATE_KEY: blank }),
    ).toBeUndefined();
  });

  it("answers the client id and key with both, needing no client secret", () => {
    expect(gitHubReaderSettings(reader)).toEqual({
      clientId: reader.GITHUB_APP_CLIENT_ID,
      privateKey: appKey,
    });
  });

  it("ignores the client secret, set or alone", () => {
    expect(
      gitHubReaderSettings({ ...reader, GITHUB_APP_CLIENT_SECRET: "client-secret-value" }),
    ).toEqual({ clientId: reader.GITHUB_APP_CLIENT_ID, privateKey: appKey });
    expect(
      gitHubReaderSettings({ GITHUB_APP_CLIENT_SECRET: "client-secret-value" }),
    ).toBeUndefined();
  });

  // A Scan only reads (G4): the write app's settings never reach the Scan Job's GitHub client.
  describe("the write app's settings", () => {
    it("answers undefined when only they are set", () => {
      expect(gitHubReaderSettings(githubWrite)).toBeUndefined();
    });

    it("are ignored when the read app's are set too", () => {
      const { privateKey: otherKey } = generateKeyPairSync("rsa", {
        modulusLength: 2048,
        privateKeyEncoding: { type: "pkcs1", format: "pem" },
        publicKeyEncoding: { type: "spki", format: "pem" },
      });
      expect(
        gitHubReaderSettings({ ...reader, ...githubWrite, GITHUB_WRITE_APP_PRIVATE_KEY: otherKey }),
      ).toEqual({ clientId: reader.GITHUB_APP_CLIENT_ID, privateKey: appKey });
    });

    it("don't fill in a read-app variable that's missing", () => {
      const error = configError(() =>
        gitHubReaderSettings({ GITHUB_APP_CLIENT_ID: reader.GITHUB_APP_CLIENT_ID, ...githubWrite }),
      );
      expect(error.variables).toEqual(["GITHUB_APP_PRIVATE_KEY"]);
    });
  });

  it.each<[string, Record<string, string>, string]>([
    [
      "the client id alone",
      { GITHUB_APP_CLIENT_ID: reader.GITHUB_APP_CLIENT_ID },
      "GITHUB_APP_PRIVATE_KEY",
    ],
    ["the key alone", { GITHUB_APP_PRIVATE_KEY: appKey }, "GITHUB_APP_CLIENT_ID"],
    [
      "the key with an empty client id",
      { ...reader, GITHUB_APP_CLIENT_ID: "" },
      "GITHUB_APP_CLIENT_ID",
    ],
    ...WHITESPACE.map((blank): [string, Record<string, string>, string] => [
      `the key with a whitespace-only client id ${JSON.stringify(blank)}`,
      { ...reader, GITHUB_APP_CLIENT_ID: blank },
      "GITHUB_APP_CLIENT_ID",
    ]),
  ])("refuses %s, naming the missing variable and no value", (_name, some, missing) => {
    const error = configError(() => gitHubReaderSettings(some));
    expect(error.variables).toEqual([missing]);
    expect(error.message).not.toContain("BEGIN");
    expect(error.message).not.toContain(reader.GITHUB_APP_CLIENT_ID);
  });

  it.each([
    ["a value that isn't a PEM", "not-a-key-value"],
    ["a public key", publicKey],
    ["a private key that isn't RSA", ecKey],
  ])("refuses a key that is %s, naming GITHUB_APP_PRIVATE_KEY and no value", (_name, value) => {
    const error = configError(() =>
      gitHubReaderSettings({ ...reader, GITHUB_APP_PRIVATE_KEY: value }),
    );
    expect(error.variables).toEqual(["GITHUB_APP_PRIVATE_KEY"]);
    expect(error.message).not.toContain(value);
    expect(error.message).not.toContain("BEGIN");
  });
});

describe("judgeSettings (the Scan Job's, for a Judge run)", () => {
  it("reads the key and the model", () => {
    expect(
      judgeSettings({ OPENROUTER_API_KEY: "sk-or-v1-abc", WARDEN_JUDGE_MODEL: "test/model" }),
    ).toEqual({
      apiKey: "sk-or-v1-abc",
      model: "test/model",
      allowLocalhost: false,
      langfuse: undefined,
      totalSpendingLimitUsd: 0.5,
    });
  });

  it.each([
    ["unset", {}],
    [
      "empty",
      {
        OPENROUTER_API_KEY: "",
        WARDEN_JUDGE_MODEL: "",
        WARDEN_JUDGE_LOCALHOST: "",
        LANGFUSE_PUBLIC_KEY: "",
        LANGFUSE_SECRET_KEY: "",
        LANGFUSE_BASE_URL: "",
        WARDEN_TOTAL_SPENDING_LIMIT_USD: "",
      },
    ],
  ])(
    "leaves the key undefined, takes Claude Haiku 5.5, keeps localhost off and traces nothing when they're %s",
    (_name, env) => {
      expect(judgeSettings(env)).toEqual({
        apiKey: undefined,
        model: DEFAULT_JUDGE_MODEL,
        allowLocalhost: false,
        langfuse: undefined,
        totalSpendingLimitUsd: 0.5,
      });
      expect(DEFAULT_JUDGE_MODEL).toBe("anthropic/claude-haiku-5.5");
    },
  );

  // A blank key would reach OpenRouter as a blank bearer token, and a blank model as no model (#1123).
  it.each(WHITESPACE)(
    "leaves the key undefined and takes Claude Haiku 5.5 when they're whitespace-only %j",
    (blank) => {
      const settings = judgeSettings({ OPENROUTER_API_KEY: blank, WARDEN_JUDGE_MODEL: blank });
      expect(settings.apiKey).toBeUndefined();
      expect(settings.model).toBe(DEFAULT_JUDGE_MODEL);
    },
  );

  // Reading the keys and the region is loadConfig's: both read them with one reader. A key's value, and a URL that
  // isn't https (the keys would leave over plain HTTP), stay here as security rows.
  it.each([
    ["LANGFUSE_PUBLIC_KEY", { LANGFUSE_PUBLIC_KEY: "pk-lf-planted" }, "LANGFUSE_SECRET_KEY"],
    ["LANGFUSE_SECRET_KEY", { LANGFUSE_SECRET_KEY: "sk-lf-planted" }, "LANGFUSE_PUBLIC_KEY"],
  ])("refuses %s alone, naming the one missing and no value", (_name, env, missing) => {
    const error = configError(() => judgeSettings(env));
    expect(error.variables).toEqual([missing]);
    expect(error.message).not.toContain("planted");
  });

  it.each(["http://langfuse.example", "langfuse.example", "ftp://langfuse.example"])(
    "refuses LANGFUSE_BASE_URL=%s, which isn't https, naming the variable",
    (url) => {
      const error = configError(() =>
        judgeSettings({
          LANGFUSE_PUBLIC_KEY: "pk-lf-1",
          LANGFUSE_SECRET_KEY: "sk-lf-1",
          LANGFUSE_BASE_URL: url,
        }),
      );
      expect(error.variables).toEqual(["LANGFUSE_BASE_URL"]);
      expect(error.message).not.toContain("langfuse.example");
    },
  );

  // Read as loadConfig reads it, so the Judge and Ask Warden stop a person at the same total.
  it("reads the Total spending limit, and refuses a bad one naming the variable", () => {
    expect(judgeSettings({ WARDEN_TOTAL_SPENDING_LIMIT_USD: "0.02" }).totalSpendingLimitUsd).toBe(
      0.02,
    );
    expect(
      configError(() => judgeSettings({ WARDEN_TOTAL_SPENDING_LIMIT_USD: "-1" })).variables,
    ).toEqual(["WARDEN_TOTAL_SPENDING_LIMIT_USD"]);
  });

  it("turns localhost on with WARDEN_JUDGE_LOCALHOST=1", () => {
    expect(judgeSettings({ WARDEN_JUDGE_LOCALHOST: "1" }).allowLocalhost).toBe(true);
  });

  // Any other value than 1 is loadConfig's row; a whitespace-only one, below, is the same refusal here.
  it("still refuses a whitespace-only WARDEN_JUDGE_LOCALHOST", () => {
    expect(configError(() => judgeSettings({ WARDEN_JUDGE_LOCALHOST: " " })).variables).toEqual([
      "WARDEN_JUDGE_LOCALHOST",
    ]);
  });

  it.each(["K_SERVICE", "CLOUD_RUN_JOB"])(
    "refuses WARDEN_JUDGE_LOCALHOST=1 with %s set, naming the variable",
    (cloudRun) => {
      const error = configError(() =>
        judgeSettings({ WARDEN_JUDGE_LOCALHOST: "1", [cloudRun]: "warden-scan" }),
      );
      expect(error.variables).toEqual(["WARDEN_JUDGE_LOCALHOST"]);
    },
  );
});
