// Configuration, read once at start-up and checked. `pg` reads the PG* variables itself; they are checked here
// so a missing one stops the server at start rather than at its first query.
import { createPrivateKey } from "node:crypto";
import { z } from "zod";
import { DEFAULT_LANGFUSE_BASE_URL, type LangfuseSettings } from "./langfuse.ts";
import { REPO_FULL_NAME } from "./repo-name.ts";
import { TOTAL_SPENDING_LIMIT_USD } from "./spending.ts";

/** Clerk's Frontend API host, which a publishable key carries as base64 of `<host>$`. */
function frontendApiHost(publishableKey: string): string | undefined {
  const encoded = /^pk_(?:test|live)_(.+)$/.exec(publishableKey)?.[1];
  if (encoded === undefined) return undefined;
  const decoded = Buffer.from(encoded, "base64").toString("utf8");
  const host = decoded.endsWith("$") ? decoded.slice(0, -1) : "";
  return /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(host) ? host : undefined;
}

/**
 * A Cloud Run Job's resource name: the project (its id or number), the region and the job. A project id may hold a
 * dot (`example.com:my-project`), but never is `.` or `..`, which the starter's URL would normalise to another path.
 */
const JOB_NAME = /^projects\/(?!\.\.?\/)[a-z0-9.:-]+\/locations\/[a-z0-9-]+\/jobs\/[a-z0-9-]+$/;

/**
 * A setting's value, or undefined when it counts as unset: none, empty (`.envrc` exports "" when a keyring entry is
 * missing) or whitespace only (#1123). A set value is answered as given, never trimmed.
 */
export function setting(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === "" ? undefined : value;
}

/** A setting that must be set: empty or whitespace only counts as missing. */
const required = z.string().refine((value) => setting(value) !== undefined, {
  message: "is empty",
});
/** A setting that may be unset: empty or whitespace only reads as unset. */
const optional = z.string().optional().transform(setting);

/** An optional 32-byte key, given as 64 hex digits: its bytes, or undefined when it's unset or empty. */
const optionalKey = optional
  .refine((value) => value === undefined || /^[0-9a-f]{64}$/i.test(value), {
    message: "isn't 64 hex digits",
  })
  .transform((value) => (value === undefined ? undefined : Buffer.from(value, "hex")));

/**
 * A dollar amount: digits, with a decimal point and digits or none. Unset or empty, it is `fallback`. Anything else (a
 * sign, a dollar sign, a comma) refuses the setting.
 */
const dollars = (fallback: number) =>
  optional
    .refine((value) => value === undefined || /^\d+(\.\d+)?$/.test(value), {
      message: "isn't a dollar amount, such as 0.50",
    })
    .transform((value) => (value === undefined ? fallback : Number(value)));

/** WARDEN_TOTAL_SPENDING_LIMIT_USD, read alike by `loadConfig` and `judgeSettings` (#1710). */
const totalSpendingLimit = dollars(TOTAL_SPENDING_LIMIT_USD);

/** A Clerk user id, as a session token's `sub` holds it. */
const CLERK_USER_ID = /^user_[A-Za-z0-9_]+$/;

/**
 * An optional list of Clerk user ids, comma-separated, each trimmed: empty when unset or empty, so a list of who may
 * do something fails closed. Anything in it that isn't a Clerk user id refuses the whole setting, never printing it.
 */
const clerkUserIds = optional.transform((value, ctx) => {
  if (value === undefined) return [];
  const ids = value.split(",").map((id) => id.trim());
  if (!ids.every((id) => CLERK_USER_ID.test(id))) {
    ctx.addIssue({ code: "custom", message: "holds something that isn't a Clerk user id" });
    return z.NEVER;
  }
  return ids;
});

const Env = z.object({
  CLERK_SECRET_KEY: required,
  CLERK_JWT_KEY: optional,
  VITE_CLERK_PUBLISHABLE_KEY: required.transform((key, ctx) => {
    const host = frontendApiHost(key);
    if (host === undefined) {
      ctx.addIssue({ code: "custom", message: "holds no Clerk Frontend API host" });
      return z.NEVER;
    }
    return host;
  }),
  PGHOST: required,
  PGUSER: required,
  PGDATABASE: required,
  /**
   * 0 is any free port, which the "listening" line names (the start-up tests' servers, #1056). A whitespace-only value
   * is refused, not coerced to 0, so a mistyped PORT never starts on a random port (#1064).
   */
  PORT: z
    .string()
    .trim()
    .min(1)
    .transform(Number)
    .pipe(z.number().int().min(0).max(65535))
    .default(8080),
  /** The dashboard origins a Clerk session token may be made for (its `azp`), comma-separated. */
  CLERK_AUTHORIZED_PARTIES: optional.transform((value, ctx) => {
    if (value === undefined) return undefined;
    const origins = value.split(",").map((origin) => origin.trim());
    if (!origins.every(isOrigin)) {
      ctx.addIssue({ code: "custom", message: "holds something that isn't an origin" });
      return z.NEVER;
    }
    return origins;
  }),
  /** The Scan Job's resource name (ADR 0009), which the Cloud Run starter runs. */
  WARDEN_SCAN_JOB: optional.refine((value) => value === undefined || JOB_NAME.test(value), {
    message: "isn't projects/<project>/locations/<region>/jobs/<job>",
  }),
  /** The key every Team's pseudonym key is derived from (docs/data.md, "The pseudonym"): 64 hex digits. */
  WARDEN_PSEUDONYM_KEY: optionalKey,
  /** The key Laptop profiles' Application keys are sealed with (docs/data.md, "Laptop profiles"): 64 hex digits. */
  WARDEN_PROFILE_SECRETS_KEY: optionalKey,
  /**
   * Who may create a new Team (#723): Clerk user ids, comma-separated. Unset or empty, nobody may: the list fails
   * closed, so invite-only doesn't rest on the Clerk Dashboard's sign-up setting alone.
   */
  WARDEN_TEAM_CREATORS: clerkUserIds,
  /**
   * Who reads and deletes Feedback (#1712), the Operators: Clerk user ids, comma-separated, read as the Team creators
   * are. Unset or empty, nobody does: the list fails closed, and the Feedback page and its API answer 404 to everyone.
   */
  WARDEN_OPERATORS: clerkUserIds,
  /**
   * Each person's Total spending limit (#1710): the dollars Warden pays for their paid model calls, across every Team
   * and never reset, before their Judge runs and Ask Warden questions stop. Unset or empty, $0.50.
   */
  WARDEN_TOTAL_SPENDING_LIMIT_USD: totalSpendingLimit,
  /**
   * The Team creation limit (spec #845, ADR 0011): `discord` (the default, unset or empty) lets in the Discord server's
   * members and the Team creators list; `open` lets anyone in. Any other value, in any case, stops the start.
   */
  WARDEN_TEAM_CREATION_LIMIT: z.enum(["discord", "open"]).default("discord"),
  /** The Discord server whose members may create a Team under `discord` (spec #845): a Discord id, 17 to 20 digits. */
  WARDEN_DISCORD_SERVER_ID: z
    .string()
    .regex(/^\d{17,20}$/)
    .optional(),
  /** The OpenRouter key Ask Warden's calls use (spec #1072); unset or empty, its route answers 503. */
  OPENROUTER_API_KEY: optional,
});

/** The App's private key as GitHub downloads it (PKCS#1 PEM): it signs the App's JWTs, so it must be RSA. */
const appPrivateKey = required.refine(isRsaPrivateKey, { message: "isn't an RSA private key" });

/** A GitHub App's settings, checked. The client id is the JWT's issuer, as GitHub recommends, and the user flow's client. */
const GitHubApp = z.object({
  clientId: required,
  clientSecret: required,
  privateKey: appPrivateKey,
});

/**
 * One GitHub App's settings from its three variables, `<prefix>_CLIENT_ID`, `<prefix>_CLIENT_SECRET` and
 * `<prefix>_PRIVATE_KEY`, read only when one of them is set (whitespace only counts as unset): they come together or
 * not at all. Answers the settings (undefined with none set), or the variables that are missing or malformed, never
 * their values.
 */
function readGitHubApp(
  present: Record<string, string | undefined>,
  prefix: "GITHUB_APP" | "GITHUB_WRITE_APP",
): { settings: GitHubAppSettings | undefined; invalid: string[] } {
  const variables = {
    clientId: `${prefix}_CLIENT_ID`,
    clientSecret: `${prefix}_CLIENT_SECRET`,
    privateKey: `${prefix}_PRIVATE_KEY`,
  } satisfies Record<keyof GitHubAppSettings, string>;
  if (!Object.values(variables).some((name) => setting(present[name]) !== undefined)) {
    return { settings: undefined, invalid: [] };
  }
  const parsed = GitHubApp.safeParse({
    clientId: present[variables.clientId],
    clientSecret: present[variables.clientSecret],
    privateKey: present[variables.privateKey],
  });
  if (parsed.success) return { settings: parsed.data, invalid: [] };
  const failed = new Set(parsed.error.issues.map((issue) => issue.path[0]));
  return {
    settings: undefined,
    invalid: Object.entries(variables).flatMap(([setting, name]) =>
      failed.has(setting) ? [name] : [],
    ),
  };
}

/** Whether Node can read `pem` as an RSA private key, which RS256 signs with. */
function isRsaPrivateKey(pem: string): boolean {
  try {
    return createPrivateKey(pem).asymmetricKeyType === "rsa";
  } catch {
    return false;
  }
}

/** `https://host[:port]` and nothing more: what a token's `azp` holds. */
function isOrigin(value: string): boolean {
  try {
    return new URL(value).origin === value;
  } catch {
    return false;
  }
}

/** Where Guard Local's releases are read: the repo, and the read-only App's installation on it. */
export type GuardLocalReleaseSettings = { owner: string; name: string; installationId: number };

/**
 * GUARD_LOCAL_RELEASE_REPO and GUARD_LOCAL_RELEASE_INSTALLATION_ID, read from `present` (empty values already left
 * out): undefined with neither, the settings with both, or the variables that are missing or malformed, never their
 * values. They come together or not at all, as an App's do.
 */
function readGuardLocalRelease(present: Record<string, string | undefined>): {
  settings: GuardLocalReleaseSettings | undefined;
  invalid: string[];
} {
  const repo = present.GUARD_LOCAL_RELEASE_REPO;
  const id = present.GUARD_LOCAL_RELEASE_INSTALLATION_ID;
  if (repo === undefined && id === undefined) return { settings: undefined, invalid: [] };
  const match = REPO_FULL_NAME.exec(repo ?? "");
  const installationId = /^[1-9][0-9]*$/.test(id ?? "") ? Number(id) : NaN;
  const invalid = [
    ...(match === null ? ["GUARD_LOCAL_RELEASE_REPO"] : []),
    ...(Number.isSafeInteger(installationId) ? [] : ["GUARD_LOCAL_RELEASE_INSTALLATION_ID"]),
  ];
  const [, owner, name] = match ?? [];
  if (invalid.length > 0 || owner === undefined || name === undefined) {
    return { settings: undefined, invalid };
  }
  return { settings: { owner, name, installationId }, invalid: [] };
}

/** The dashboard's origin under `pnpm dev` (Vite's port), allowed when no origins are set off Cloud Run. */
const LOCAL_DASHBOARD_ORIGIN = "http://localhost:5173";

export type Config = {
  port: number;
  /** On Cloud Run, the client's address comes from X-Forwarded-For (see `clientAddress`). */
  behindCloudRun: boolean;
  /** The Scan Job on Cloud Run, `projects/<project>/locations/<region>/jobs/<job>`; unset, Scans start another way. */
  scanJob: string | undefined;
  clerk: {
    secretKey: string;
    jwtKey: string | undefined;
    frontendApiHost: string;
    /** Only a token made for one of these origins signs anyone in; another app's on the same instance doesn't. */
    authorizedParties: string[];
  };
  /** The read-only GitHub App, which a Team's repos are linked through; unset, none can be linked. */
  github: GitHubAppSettings | undefined;
  /** The write GitHub App, which Fix PRs go through with a Team's write grant; unset, none can be opened. */
  githubWrite: GitHubAppSettings | undefined;
  /**
   * Guard Local's release repo, read through the read-only App (`github`); unset, or without that App, Guard Local's
   * download routes answer 503.
   */
  guardLocalRelease: GuardLocalReleaseSettings | undefined;
  /** The pseudonym key's 32 bytes, which the hook endpoint derives each Team's key from; unset, it answers 503. */
  pseudonymKey: Buffer | undefined;
  /**
   * The Laptop profiles' secrets key's 32 bytes, which seal each profile's Application key; unset, creating or editing
   * a Laptop profile answers 503 and listing them still answers.
   */
  profileSecretsKey: Buffer | undefined;
  /** WARDEN_JUDGE_LOCALHOST: an Admin may name a local Judge model on localhost (local development only). */
  judgeLocalhost: boolean;
  /** WARDEN_TEAM_CREATORS: the Clerk user ids who may create a new Team; empty, nobody may. */
  teamCreators: string[];
  /** WARDEN_OPERATORS: the Clerk user ids who read and delete Feedback (#1712); empty, nobody does. */
  operators: string[];
  /** WARDEN_TOTAL_SPENDING_LIMIT_USD: each person's Total spending limit, in dollars (#1710). */
  totalSpendingLimitUsd: number;
  /** WARDEN_TEAM_CREATION_LIMIT: who besides the Team creators list may create a Team (spec #845). */
  teamCreationLimit: TeamCreationLimit;
  /** WARDEN_DISCORD_SERVER_ID: the Discord server `discord` checks; none, and `discord` is the Team creators list alone. */
  discordServerId: string | undefined;
  /** OPENROUTER_API_KEY: Ask Warden's model calls go to OpenRouter with it; unset, Ask Warden isn't set up (503). */
  openRouterApiKey: string | undefined;
  /** LANGFUSE_*: the Langfuse project Ask Warden's questions are traced to (#1136); unset, none is traced. */
  langfuse: LangfuseSettings | undefined;
};

/** Who besides the Team creators list may create a Team: the Discord server's members, or anyone (spec #845). */
export type TeamCreationLimit = "discord" | "open";

/**
 * Whether this is a Cloud Run service: K_SERVICE is set, as Cloud Run sets it in every service container (its container
 * contract). Unlike the other settings, a whitespace-only value counts as set, so a blank one never turns off the
 * protections that hang on it (#1123); only none or empty counts as unset.
 */
function onCloudRunService(env: Record<string, string | undefined>): boolean {
  return Boolean(env.K_SERVICE);
}

/**
 * WARDEN_JUDGE_LOCALHOST, which lets a Team's own Judge model be on `localhost`, `127.0.0.1` or `[::1]`: `1` turns it
 * on, unset or empty leaves it off, and any other value throws ConfigError naming it. On Cloud Run (K_SERVICE in a
 * service, CLOUD_RUN_JOB in a Job's container) it throws too, so the live app never runs with it. A whitespace-only
 * value throws as any other does, not read as unset as #1123's rule would: that would let a start it refuses go
 * ahead (#1254).
 */
function readJudgeLocalhost(env: Record<string, string | undefined>): boolean {
  const value = env.WARDEN_JUDGE_LOCALHOST || undefined;
  if (value === undefined) return false;
  const onCloudRun = onCloudRunService(env) || Boolean(env.CLOUD_RUN_JOB);
  if (value !== "1" || onCloudRun) throw new ConfigError(["WARDEN_JUDGE_LOCALHOST"]);
  return true;
}

/** A GitHub App's settings: its client id and secret, and the private key it signs its JWTs with. */
export type GitHubAppSettings = { clientId: string; clientSecret: string; privateKey: string };

/** A variable is missing or malformed. Its message names the variables, never their values. */
export class ConfigError extends Error {
  readonly variables: string[];
  constructor(variables: string[]) {
    super(`Missing or invalid environment variable(s): ${variables.join(", ")}`);
    this.name = "ConfigError";
    this.variables = variables;
  }
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  // An empty value counts as unset: `.envrc` exports "" when a keyring entry is missing. A whitespace-only one stays
  // here, so PORT and the settings with their own check refuse it; `required`, `optional` and the readers below read
  // it as unset (#1123).
  const present = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ""));
  const parsed = Env.safeParse(present);
  // One of an App's settings without the others links nothing, and is a mistake to say at start, with the rest.
  const github = readGitHubApp(present, "GITHUB_APP");
  const githubWrite = readGitHubApp(present, "GITHUB_WRITE_APP");
  const guardLocalRelease = readGuardLocalRelease(present);
  const invalid = [
    ...(parsed.error?.issues ?? []).map((issue) => String(issue.path[0])),
    ...github.invalid,
    ...githubWrite.invalid,
    ...guardLocalRelease.invalid,
  ];
  if (!parsed.success || invalid.length > 0) throw new ConfigError([...new Set(invalid)]);
  const { data } = parsed;
  const behindCloudRun = onCloudRunService(present);
  // On Cloud Run the origins must be named: a default there would be the local one, and refuse every real token.
  if (behindCloudRun && data.CLERK_AUTHORIZED_PARTIES === undefined) {
    throw new ConfigError(["CLERK_AUTHORIZED_PARTIES"]);
  }
  const judgeLocalhost = readJudgeLocalhost(present);
  const langfuse = readLangfuse(present);
  return {
    port: data.PORT,
    behindCloudRun,
    scanJob: data.WARDEN_SCAN_JOB,
    clerk: {
      secretKey: data.CLERK_SECRET_KEY,
      jwtKey: data.CLERK_JWT_KEY,
      frontendApiHost: data.VITE_CLERK_PUBLISHABLE_KEY,
      authorizedParties: data.CLERK_AUTHORIZED_PARTIES ?? [LOCAL_DASHBOARD_ORIGIN],
    },
    github: github.settings,
    githubWrite: githubWrite.settings,
    guardLocalRelease: guardLocalRelease.settings,
    pseudonymKey: data.WARDEN_PSEUDONYM_KEY,
    profileSecretsKey: data.WARDEN_PROFILE_SECRETS_KEY,
    judgeLocalhost,
    teamCreators: data.WARDEN_TEAM_CREATORS,
    operators: data.WARDEN_OPERATORS,
    totalSpendingLimitUsd: data.WARDEN_TOTAL_SPENDING_LIMIT_USD,
    teamCreationLimit: data.WARDEN_TEAM_CREATION_LIMIT,
    discordServerId: data.WARDEN_DISCORD_SERVER_ID,
    openRouterApiKey: data.OPENROUTER_API_KEY,
    langfuse,
  };
}

/** What the Scan Job reads repos with: the App's client id and private key, never its client secret. */
export type GitHubReaderSettings = { clientId: string; privateKey: string };

const GitHubReader = z
  .object({ GITHUB_APP_CLIENT_ID: required, GITHUB_APP_PRIVATE_KEY: appPrivateKey })
  .transform((app) => ({
    clientId: app.GITHUB_APP_CLIENT_ID,
    privateKey: app.GITHUB_APP_PRIVATE_KEY,
  }));

const GITHUB_READER_VARIABLES = ["GITHUB_APP_CLIENT_ID", "GITHUB_APP_PRIVATE_KEY"] as const;

/**
 * The Scan Job's GitHub settings, or undefined with neither variable set: a Guard Scan then fails, as GitHub isn't set
 * up for it. An empty or whitespace-only value counts as unset, as in `loadConfig`. One without the other, or a key
 * that isn't RSA, throws ConfigError naming the variables, never their values. GITHUB_APP_CLIENT_SECRET is ignored.
 */
export function gitHubReaderSettings(
  env: Record<string, string | undefined>,
): GitHubReaderSettings | undefined {
  const present = Object.fromEntries(
    GITHUB_READER_VARIABLES.flatMap((name) => {
      const value = setting(env[name]);
      return value === undefined ? [] : [[name, value]];
    }),
  );
  if (Object.keys(present).length === 0) return undefined;
  const parsed = GitHubReader.safeParse(present);
  if (!parsed.success) {
    throw new ConfigError([...new Set(parsed.error.issues.map((issue) => String(issue.path[0])))]);
  }
  return parsed.data;
}

/**
 * WARDEN_PROFILE_SECRETS_KEY's 32 bytes, read as `loadConfig` reads them, for a process that doesn't load the whole
 * config (the demo seed): undefined when unset or empty, and ConfigError naming only the variable when it isn't 64 hex
 * digits.
 */
export function profileSecretsKeyOf(env: Record<string, string | undefined>): Buffer | undefined {
  const parsed = optionalKey.safeParse(env.WARDEN_PROFILE_SECRETS_KEY);
  if (!parsed.success) throw new ConfigError(["WARDEN_PROFILE_SECRETS_KEY"]);
  return parsed.data;
}

/** Claude Haiku 5.5's OpenRouter slug (openrouter.ai/api/v1/models): the Judge's model unless WARDEN_JUDGE_MODEL names one. */
export const DEFAULT_JUDGE_MODEL = "anthropic/claude-haiku-5.5";

/**
 * The key and model a Judge run calls OpenRouter with, whether a Team's own model may be on localhost
 * (WARDEN_JUDGE_LOCALHOST), and the Langfuse project its traces go to (none: no tracing).
 */
export type JudgeSettings = {
  apiKey: string | undefined;
  model: string;
  allowLocalhost: boolean;
  langfuse: LangfuseSettings | undefined;
  /**
   * WARDEN_TOTAL_SPENDING_LIMIT_USD (#1710), which `judgeSettings` always reads; left out (tests' own settings), no
   * Total spending limit stops a run, and its person is still charged.
   */
  totalSpendingLimitUsd?: number;
};

/**
 * LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY, with LANGFUSE_BASE_URL or Langfuse's EU region: undefined with neither
 * key, so nothing is traced and the base URL isn't read. One key without the other, or with the keys a base URL that
 * isn't https, throws ConfigError naming the variable, never its value. The Scan Job's `judgeSettings` and the
 * service's `loadConfig` both read it.
 */
function readLangfuse(env: Record<string, string | undefined>): LangfuseSettings | undefined {
  const publicKey = setting(env.LANGFUSE_PUBLIC_KEY);
  const secretKey = setting(env.LANGFUSE_SECRET_KEY);
  if (publicKey === undefined && secretKey === undefined) return undefined;
  const baseUrl = setting(env.LANGFUSE_BASE_URL) ?? DEFAULT_LANGFUSE_BASE_URL;
  if (!URL.canParse(baseUrl) || new URL(baseUrl).protocol !== "https:") {
    throw new ConfigError(["LANGFUSE_BASE_URL"]);
  }
  if (publicKey === undefined) throw new ConfigError(["LANGFUSE_PUBLIC_KEY"]);
  if (secretKey === undefined) throw new ConfigError(["LANGFUSE_SECRET_KEY"]);
  return { publicKey, secretKey, baseUrl };
}

/**
 * The Scan Job's settings for a Judge run: OPENROUTER_API_KEY, WARDEN_JUDGE_MODEL or `DEFAULT_JUDGE_MODEL`,
 * WARDEN_JUDGE_LOCALHOST, read as `loadConfig` reads it (a bad value, or one on Cloud Run, throws ConfigError), and the
 * LANGFUSE_* variables (`readLangfuse`). An empty or whitespace-only value counts as unset, as in `loadConfig`. An
 * unset key isn't refused here: the run refuses it after reading the session, before it reserves anything for its
 * model call, so a session with nothing to judge (or one judged by the Team's own model) runs without it.
 */
export function judgeSettings(env: Record<string, string | undefined>): JudgeSettings {
  return {
    apiKey: setting(env.OPENROUTER_API_KEY),
    model: setting(env.WARDEN_JUDGE_MODEL) ?? DEFAULT_JUDGE_MODEL,
    allowLocalhost: readJudgeLocalhost(env),
    langfuse: readLangfuse(env),
    totalSpendingLimitUsd: readTotalSpendingLimit(env),
  };
}

/** WARDEN_TOTAL_SPENDING_LIMIT_USD, as `loadConfig` reads it; a bad value throws ConfigError naming the variable. */
function readTotalSpendingLimit(env: Record<string, string | undefined>): number {
  const parsed = totalSpendingLimit.safeParse(env.WARDEN_TOTAL_SPENDING_LIMIT_USD);
  if (!parsed.success) throw new ConfigError(["WARDEN_TOTAL_SPENDING_LIMIT_USD"]);
  return parsed.data;
}
