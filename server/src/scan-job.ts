// The Scan Job (ADR 0009): runs one queued Scan. `POST /api/scans` queues the row and starts the Job with only the
// Scan's id and Team; the Job reads the rest from the row inside `withTeam`, runs the module's scanner through
// `findings.scan` under the Scan's id, and moves its state: running, then done or failed. While it runs, it records
// each Repo the Team dropped and each one the scanner reaches and finishes (#1275), and a progress write that fails is
// logged, never failing the Scan. A retried execution is harmless: a Scan already done changes nothing, and one whose
// Findings were applied reconciles again under the same id and start, which reconcile applies once. A rerun of an
// attempt that applied nothing starts afresh.
//
// A start-up file like index.ts (ADR 0005): it wires the modules' scanners and move rules from `wiring.ts`, the list
// the server shares, so the API's Rules and the Job's scanner can't drift apart.
//
// Started with WARDEN_SESSION_ID in place of WARDEN_SCAN_ID (#443), it runs Guard's Judge for that ended Agent session
// instead (`runJudgeJob`), with the Judge `wiring.ts` builds: one model call (and one retry when it fails), to the
// Team's own model when it set one (slice 6a) or else on OpenRouter, a Guard Spot run reported, then the session marked
// judged and the events it read dropped. A run that throws leaves the session unjudged with its events, and a retry
// over the same events reports the same Spot run, which changes nothing. A run another run already holds, or one for a
// Team at its daily spending limit (slice 7a), changes nothing and exits 0: the session stays unjudged with its events.
//
// As its own process (the local starter spawns it; the Cloud Run Job runs it from slice 1b):
// - WARDEN_SCAN_ID and WARDEN_TEAM name the Scan; either missing or blank exits 1 before connecting.
// - WARDEN_SESSION_ID and WARDEN_TEAM name a session to judge instead. Both WARDEN_SCAN_ID and WARDEN_SESSION_ID set,
//   or a session id outside the hook's session pattern, exits 1 before connecting, naming the variables, not their
//   values. OPENROUTER_API_KEY and WARDEN_JUDGE_MODEL give the Judge its model on OpenRouter; with the key unset, a
//   session to judge there exits 1 naming it, before any call. A Team's own model needs no key. WARDEN_JUDGE_LOCALHOST=1
//   (local development only) lets that model be on localhost; any other value, or 1 on Cloud Run, exits 1 before
//   connecting, naming it.
// - The pool is the PG* variables', as the app role, with the server's role check on connect: a role that can get
//   around row-level security exits 1, naming the role and why.
// - GITHUB_APP_CLIENT_ID and GITHUB_APP_PRIVATE_KEY give Guard its RepoReader; one without the other, or a key that
//   isn't RSA, exits 1 before connecting, naming the variables. Neither set, a Guard Scan fails.
// - It needs no Clerk variable, no admin password and no GitHub client secret. Exit 0 when the Scan is done; 1
//   otherwise.
import { assetKey } from "@warden/contracts";
import { z } from "zod";
import { ConfigError, gitHubReaderSettings, judgeSettings } from "./config.ts";
import { createPool, guardDatabaseRole } from "./database.ts";
import { createFindings, type Findings } from "./findings/index.ts";
import { createLogger, type Logger } from "./log.ts";
import {
  createScans,
  SCAN_ID_VARIABLE,
  SESSION_ID_PATTERN,
  SESSION_ID_RULE,
  SESSION_ID_VARIABLE,
  TEAM_VARIABLE,
  type ProgressChange,
  type Scanners,
  type ScanProgressReporter,
  type Scans,
} from "./scans.ts";
import {
  gitHubRepoReader,
  judge,
  MOVE_RULES,
  scanners,
  type Judge,
  type JudgeRunOutcome,
} from "./wiring.ts";
import { createWithTeam } from "./with-team.ts";

export async function runScanJob({
  scanId,
  team,
  scans,
  findings,
  scanners,
  logger,
}: {
  scanId: string;
  team: string;
  scans: Scans;
  findings: Pick<Findings, "scan">;
  scanners: Scanners;
  logger: Logger;
}): Promise<0 | 1> {
  const scan = await scans.get(team, scanId);
  if (scan === undefined) {
    logger.error("scan job: no such Scan in this Team; nothing changed", { scanId, team });
    return 1;
  }
  if (scan.state === "done") {
    logger.info("scan job: the Scan is already done; nothing changed", { scanId, team });
    return 0;
  }
  const { module, assets, rules } = scan;
  const scanner = scanners[module];
  if (scanner === undefined) {
    logger.error("scan job: the Scan's module has no scanner here; nothing changed", {
      scanId,
      team,
      module,
    });
    return 1;
  }

  // `move` sets the Scan's start to now, so the running limit counts from this attempt (#1307). Nothing moved means the
  // Scan has ended: another attempt finished it after this one read it, or the running limit ended it, which is final.
  const running = await scans.move(team, scanId, "running");
  if (running === undefined) {
    logger.info(
      "scan job: the Scan was finished by another attempt or ended by the running limit; nothing changed",
      {
        scanId,
        team,
      },
    );
    return 0;
  }

  // From here every exit ends the Scan: done, failed, or left running for the retry to finish.
  let outcome: Awaited<ReturnType<Findings["scan"]>>;
  let dropped = 0;
  try {
    // Reconciled under the start its id was already applied under, so a retry, or a rerun of an attempt that applied
    // its Findings, reconciles under the same pair and changes nothing (ADR 0009); otherwise under this attempt's start,
    // so a rerun of an attempt that applied nothing starts afresh.
    const startedAt = (await scans.appliedStart(team, scanId)) ?? running.started_at;
    if (startedAt === null) throw new Error("the Scan has no start after moving to running");
    // Story 15: the start checked the Assets when it was queued; the Team may have dropped one since. The Scan covers
    // only those it still holds, so a dropped one is never read and its Findings stay as they are.
    const held = scanner.held ? await scanner.held(team, assets) : assets;
    dropped = assets.length - held.length;
    // Each Repo dropped is done before the scan starts, so the Repos done reach `assets.length` once every Repo held
    // is reached, and a Scan with none held shows why it failed.
    const progress = progressReporter({ scans, scanId, team, logger });
    const kept = new Set(held.map(assetKey));
    for (const asset of assets) {
      if (asset.kind !== "repo" || kept.has(assetKey(asset))) continue;
      await progress.done({
        asset: { kind: "repo", ref: asset.ref },
        outcome: "dropped",
        found: 0,
      });
    }
    if (held.length === 0) {
      throw new Error(`the Team holds none of the Scan's Assets (${dropped} dropped)`);
    }
    outcome = await findings.scan(
      { id: scanId, started_at: startedAt, team, module, assets: held, rules },
      (recorder) => scanner.scan({ team, assets: held, rules, progress }, recorder),
    );
  } catch (error) {
    // findings.scan reconciles nothing when the scanner throws or a report is refused. The message stays in the log,
    // logged before the move so a failed move can't hide it.
    logger.error("scan job: the Scan failed; nothing was reconciled", {
      scanId,
      team,
      module,
      dropped,
      error,
    });
    try {
      await scans.move(team, scanId, "failed");
    } catch (moveError) {
      logger.error("scan job: the Scan couldn't be marked failed; it stays running", {
        scanId,
        team,
        error: moveError,
      });
    }
    return 1;
  }

  try {
    await scans.move(team, scanId, "done");
  } catch (error) {
    // The Findings are applied; a retry reconciles under the same id and start, changing nothing, then marks it done.
    logger.error("scan job: the Scan reconciled but couldn't be marked done; it stays running", {
      scanId,
      team,
      module,
      error,
    });
    return 1;
  }
  logger.info("scan job done", {
    scanId,
    team,
    module,
    dropped,
    opened: outcome.opened.length,
    fixed: outcome.fixed.length,
    reopened: outcome.reopened.length,
  });
  return 0;
}

/**
 * The Scan's progress reporter (#1275), writing each step through `Scans.recordProgress`. A write that throws is
 * caught, and the Scan goes on. It's logged with the Scan's id, its Team and the error's name and code only, as its
 * message may hold the Repo it was writing: as a warning when the database blips, as an error of its own when only a
 * code bug throws it (`codeBug`). A write `recordProgress` refuses (the running limit ended the Scan) changes nothing
 * and isn't a failure.
 */
function progressReporter({
  scans,
  scanId,
  team,
  logger,
}: {
  scans: Pick<Scans, "recordProgress">;
  scanId: string;
  team: string;
  logger: Logger;
}): ScanProgressReporter {
  const record = async (change: ProgressChange) => {
    try {
      await scans.recordProgress(team, scanId, change);
    } catch (error) {
      const fields = { scanId, team, error: errorName(error) };
      if (codeBug(error)) {
        logger.error(
          "scan job: a bug refused the Scan's progress write before the database; the Scan goes on",
          fields,
        );
      } else {
        logger.warn("scan job: the Scan's progress couldn't be recorded; the Scan goes on", fields);
      }
    }
  };
  return {
    reading: (repo) => record({ current: repo }),
    done: (entry) => record({ done: entry }),
  };
}

/**
 * Whether only a bug in the code throws `error`, never the database: a schema's refusal (ZodError), the language's own
 * (a TypeError and its kin), or a throw that isn't an Error. A plain Error stays a database blip, code or none, as pg
 * drops a connection with one that has no code ("Connection terminated unexpectedly").
 */
function codeBug(error: unknown): boolean {
  return (
    !(error instanceof Error) ||
    error instanceof z.ZodError ||
    error instanceof TypeError ||
    error instanceof RangeError ||
    error instanceof ReferenceError ||
    error instanceof SyntaxError
  );
}

/** An error's name and its system or database code, never its message. */
function errorName(error: unknown): { name: string; code?: string } {
  if (!(error instanceof Error)) return { name: typeof error };
  const { code } = error as Error & { code?: unknown };
  return typeof code === "string" ? { name: error.name, code } : { name: error.name };
}

/**
 * One Judge run for the Team's Agent session `sessionId` (#443): 0 when it judged the session, or found nothing to
 * judge (no such session in this Team, an open one, or one whose events are already dropped); 0 when another run holds
 * the session (busy), or the Team's spending today reached its daily limit (limited, slice 7a), each leaving the
 * session unjudged with its events; 1 when it threw, which leaves the session unjudged with its events. Its log lines
 * hold the Team, the session id, the outcome and the counts (and a limited run's spending): never an event's text, the
 * prompt, the model's answer, the key or the developer.
 */
export async function runJudgeJob({
  team,
  sessionId,
  judge,
  logger,
}: {
  team: string;
  sessionId: string;
  judge: Judge;
  logger: Logger;
}): Promise<0 | 1> {
  let run: JudgeRunOutcome;
  try {
    run = await judge.run(team, sessionId);
  } catch (error) {
    if (error instanceof ConfigError) {
      logger.error(`judge run failed: ${error.message}; the session stays unjudged`, {
        team,
        sessionId,
        variables: error.variables,
      });
    } else {
      logger.error("judge run failed; the session stays unjudged with its events", {
        team,
        sessionId,
        error,
      });
    }
    return 1;
  }
  if (run.kind === "skipped") {
    logger.info(
      "judge run: nothing to judge (no ended session with events in this Team); nothing changed",
      { team, sessionId },
    );
    return 0;
  }
  if (run.kind === "busy") {
    logger.info("judge run: another run is judging this session; nothing changed", {
      team,
      sessionId,
    });
    return 0;
  }
  if (run.kind === "limited") {
    logger.info(
      run.total === true
        ? "judge run: the person's Total spending limit is reached; the session stays unjudged"
        : "judge run: the Team's daily spending limit is reached; the session stays unjudged",
      { team, sessionId, spent: run.spent },
    );
    return 0;
  }
  logger.info("judge run done", {
    team,
    sessionId,
    outcome: run.outcome,
    eventsRead: run.eventsRead,
    eventsCut: run.eventsCut,
    opened: run.opened,
  });
  return 0;
}

/** The environment variable's value, or undefined when it's missing or blank. */
const named = (value: string | undefined) => (value?.trim() ? value : undefined);

/**
 * The settings `read` gives, or undefined after logging the ConfigError it threw, naming its variables, so the Job
 * exits 1 before connecting. Any other error is thrown on.
 */
function settingsOrExit<T>(read: () => T, logger: Logger): { settings: T } | undefined {
  try {
    return { settings: read() };
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    logger.error(`scan job failed before connecting: ${error.message}`, {
      variables: error.variables,
    });
    return undefined;
  }
}

/** The Job's database pool: the PG* variables', with the server's role check on connect. */
function jobPool(logger: Logger) {
  return createPool(logger, {
    max: 2,
    onConnect: guardDatabaseRole(({ role, reason }) => {
      logger.error(`scan job: its database role can bypass row-level security. ${reason}.`, {
        role,
        reason,
      });
    }),
  });
}

/** The Job for WARDEN_SESSION_ID: one Judge run for that session, in place of a Scan. */
async function judgeMain(
  env: NodeJS.ProcessEnv,
  logger: Logger,
  sessionId: string,
  team: string | undefined,
): Promise<number> {
  // Each problem names its variables, never their values.
  const problems: [reason: string, variables: string[]][] = [];
  if (named(env[SCAN_ID_VARIABLE]) !== undefined) {
    problems.push([
      `set ${SCAN_ID_VARIABLE} or ${SESSION_ID_VARIABLE}, not both`,
      [SCAN_ID_VARIABLE, SESSION_ID_VARIABLE],
    ]);
  }
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    problems.push([`${SESSION_ID_VARIABLE} ${SESSION_ID_RULE}`, [SESSION_ID_VARIABLE]]);
  }
  if (team === undefined) problems.push([`set ${TEAM_VARIABLE}`, [TEAM_VARIABLE]]);
  if (team === undefined || problems.length > 0) {
    const variables = [...new Set(problems.flatMap(([, names]) => names))];
    logger.error(
      `scan job failed before connecting: ${problems.map(([reason]) => reason).join("; ")}`,
      { variables },
    );
    return 1;
  }
  const judging = settingsOrExit(() => judgeSettings(env), logger);
  if (judging === undefined) return 1;
  const pool = jobPool(logger);
  try {
    await pool.query("select 1");
    // ADR 0005: Guard's Judge comes in through wiring.ts, as the scanners do.
    return await runJudgeJob({
      team,
      sessionId,
      judge: judge({ withTeam: createWithTeam(pool), settings: judging.settings, logger }),
      logger,
    });
  } catch (error) {
    logger.error("scan job failed", { team, sessionId, error });
    return 1;
  } finally {
    await pool.end();
  }
}

async function main(env: NodeJS.ProcessEnv, logger: Logger): Promise<number> {
  const scanId = named(env[SCAN_ID_VARIABLE]);
  const team = named(env[TEAM_VARIABLE]);
  // A session id isn't trimmed: one with a space fails the session pattern, as at the hook endpoint.
  const sessionId = env[SESSION_ID_VARIABLE];
  if (sessionId !== undefined && sessionId !== "") {
    return judgeMain(env, logger, sessionId, team);
  }
  if (scanId === undefined || team === undefined) {
    const missing = [scanId ? [] : [SCAN_ID_VARIABLE], team ? [] : [TEAM_VARIABLE]].flat();
    logger.error(`scan job failed before connecting: set ${missing.join(" and ")}`, {
      variables: missing,
    });
    return 1;
  }
  const reading = settingsOrExit(() => gitHubReaderSettings(env), logger);
  if (reading === undefined) return 1;
  const github = reading.settings;
  const pool = jobPool(logger);
  try {
    await pool.query("select 1");
    const withTeam = createWithTeam(pool);
    return await runScanJob({
      scanId,
      team,
      scans: createScans({ withTeam }),
      // ADR 0005: the modules come in here, as in index.ts. Without GitHub's settings there's no RepoReader, so a
      // Guard Scan fails.
      findings: createFindings({ withTeam, moveRules: MOVE_RULES }),
      scanners: scanners({
        withTeam,
        reader: github && gitHubRepoReader(github, logger),
        logger,
      }),
      logger,
    });
  } catch (error) {
    logger.error("scan job failed", { scanId, team, error });
    return 1;
  } finally {
    await pool.end();
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.env, createLogger());
}
