// The demo seed: the demo Findings (`@warden/contracts/demo`) in one Team, so local development and an owner preview
// show a filled Findings page. It writes only through the Findings module, as a module and a Lead would: Scans through
// `reconcile`, a Spot run through `report`, and two named decisions made as the Team's oldest Admin or Lead. Then it
// creates the demo Product (`DEMO_PRODUCT`) through the Products store and runs its Patch Scan, as a save does, so the
// Product's CVE Findings come from the loaded CVE snapshot. With the Product, it then gives the Team VDA ISA 2027.1 as
// an Admin and a Lead would: the demo Repo linked as a Repo Asset under a made-up installation (Guard's Repo Assets
// store), ISA2027 turned on (Vouch's Catalogue store) and 1.3.4, 4.1.3 and 5.2.4 confirmed (Vouch's review store),
// leaving 1.3.3 for a Lead to review in the demo. The browser tests seed their Teams with it too, without the Product
// (`--no-product`), so the Findings their tests count stay the demo ones and their Teams have no Catalogue or Repo
// Asset. With the Product, and WARDEN_PROFILE_SECRETS_KEY and the two WARDEN_SEED_LANGFUSE_* keys set, it also makes
// the demo Laptop profile through Guard's store and gives it to the Team's oldest Admin (`seedDemoProfile`); without
// them, it says the profile was skipped and still succeeds.
//
// As its own process: `WARDEN_SEED_DEMO=1 pnpm --filter @warden/server seed <team-id> [--admin <Clerk user id>]
// [--no-product]`, the Team being its Clerk Organization id (`org_…`). A Team Warden doesn't have yet needs `--admin`:
// the seed writes it as Warden writes a Team (`writeCreatedTeam`), with that person as its Admin; for a Team Warden
// has, `--admin` is ignored. The id must look like a Clerk user id (`user_…`), but isn't checked with Clerk: name
// the Organization's `org:admin`. See `seedRefusal` for when it refuses to start. It connects as the PG* variables
// say (`pnpm seed` sets warden_app), with the server's role check on connect: a role that can get around row-level
// security exits 1. Exit 0 when seeded or already seeded; 1 otherwise, naming why.
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  fingerprint,
  LaptopProfileCreateBody,
  problemKeyOf,
  type Asset,
  type Finding,
  type LaptopProfile,
  type Location,
  type Observation,
  type Product,
} from "@warden/contracts";
import {
  DEMO_ACCEPTED_DAYS,
  DEMO_OBSERVATIONS,
  DEMO_OUTCOME,
  DEMO_PRODUCT,
  DEMO_RUN_IDS,
  demoRuns,
  type DemoKey,
} from "@warden/contracts/demo";
import { sql } from "kysely";
import type pg from "pg";
import { ConfigError, profileSecretsKeyOf } from "./config.ts";
import { createPool, guardDatabaseRole } from "./database.ts";
import { createFindings, type HistoryEntry } from "./findings/index.ts";
import { DEFAULT_LANGFUSE_BASE_URL } from "./langfuse.ts";
import { createLogger, type Logger } from "./log.ts";
import { writeCreatedTeam } from "./members.ts";
import { createLaptopProfiles } from "./modules/guard/laptop-profiles.ts";
import { createRepoAssets } from "./modules/guard/repo-assets.ts";
import { createProducts } from "./modules/patch/products.ts";
import { createPatchScan, PATCH_RULE } from "./modules/patch/scan.ts";
import { VDA_ISA_2027_1 } from "./modules/vouch/catalogue.ts";
import { judgeCatalogue } from "./modules/vouch/controls.ts";
import { createVouchDeps } from "./modules/vouch/deps.ts";
import { MOVE_RULES } from "./wiring.ts";
import { createWithTeam } from "./with-team.ts";

export type SeedResult =
  /** `findings` counts every Finding of the Team: the demo ones and the demo Product's CVE Findings. */
  | { kind: "seeded"; findings: number }
  /**
   * Every demo run and the seed's decisions were already applied, and (with the Product) the demo Product is as the
   * seed leaves it and the Vouch state is in place: nothing was written. The demo Findings count as they are, whatever
   * has been decided on them since.
   */
  | { kind: "already_seeded"; findings: number }
  /** Warden has no such Team, and no `admin` was named to write it with. */
  | { kind: "no_team" }
  /** The Team has no Admin or Lead to make the demo decisions. */
  | { kind: "no_lead" }
  /** Not yet seeded, the Team has Findings of its own: nothing was written. (Once seeded, they are a mismatch.) */
  | { kind: "other_findings"; findings: number }
  /** The CVE snapshot isn't loaded, so the demo Product's Scan can't run: nothing was written. */
  | { kind: "no_cve_snapshot" }
  /** Not yet seeded, the Team has Products of its own: nothing was written, and none of them changed. */
  | { kind: "other_products"; products: number }
  /**
   * The seed didn't finish, or the Team holds more than it wrote: demo runs not all applied, the seed's decisions
   * missing, a Finding the seed didn't write, or a demo Product not as `DEMO_PRODUCT`. Nothing was written.
   */
  | { kind: "mismatch"; problems: string[] };

/** The demo Repo: the Repo Asset the demo's Guard Findings are on, which the seed links for Vouch to judge. */
export const DEMO_REPO = DEMO_OBSERVATIONS.secret.asset.ref;

/**
 * The made-up GitHub installation the seed links the demo Repo under in `team`: worked out from the Team id, so two
 * Teams seeded on one database never share one (an installation belongs to one Team, threat G6) and a rerun relinks
 * the same one. 2^48 plus 48 bits of the id's SHA-256: above any id GitHub gives today, and a safe integer.
 */
export function demoInstallationId(team: string): number {
  return 2 ** 48 + createHash("sha256").update(team).digest().readUIntBE(0, 6);
}

/** The demo Repo's made-up GitHub repo id: positive, as the column wants. Only its installation must differ by Team. */
const DEMO_REPO_GITHUB_ID = 1;

/** The Catalogue the seed turns on, and the judged Controls it confirms: every one but 1.3.3, left for a Lead. */
const DEMO_CATALOGUE = VDA_ISA_2027_1;
const DEMO_CONFIRMED: readonly string[] = ["1.3.4", "4.1.3", "5.2.4"];

/** The hosts that are this machine: the compose database, or a local socket when PGHOST is unset. */
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

/** The live database's name on Cloud SQL (README, Setting up Google Cloud). */
const LIVE_DATABASE = "warden";

/**
 * Whether a file is at `path`: false only when nothing is there. Any other error (permission denied) throws, so the
 * caller can fail closed.
 */
function fileExistsOnDisk(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false }) !== undefined;
}

/** How a refusal shows a variable's value: its value, or "unset" or "empty" rather than "undefined" or a blank (#480). */
function shown(value: string | undefined): string {
  if (value === undefined) return "unset";
  return value === "" ? "empty" : value;
}

/**
 * What makes the database the PG* variables name count as hosted, one phrase per signal; empty when it's local. The
 * Cloud SQL Auth Proxy listens on 127.0.0.1, so a password from anywhere pg looks counts too: PGPASSWORD, PGPASSFILE's
 * file, PGSERVICE's entry, or a .pgpass where pg reads it: in HOME, or with HOME unset or empty in the working folder
 * (pgpass 1.0.5 reads `path.join(env.HOME || './', '.pgpass')`, #476). When `fileExists` can't tell whether that
 * .pgpass is there, it counts.
 */
function hostedSignals(
  env: Record<string, string | undefined>,
  fileExists: (path: string) => boolean,
): string[] {
  const signals: string[] = [];
  if (env.PGHOST !== undefined && !LOCAL_HOSTS.has(env.PGHOST)) {
    signals.push(`PGHOST is ${shown(env.PGHOST)}`);
  }
  if (env.PGPASSWORD) signals.push("PGPASSWORD is set");
  if (env.PGPASSFILE) signals.push("PGPASSFILE is set");
  if (env.PGSERVICE) signals.push("PGSERVICE is set");
  const [pgpass, shownAs] = env.HOME
    ? [join(env.HOME, ".pgpass"), "~/.pgpass"]
    : [".pgpass", "./.pgpass"];
  try {
    if (fileExists(pgpass)) signals.push(`${shownAs} exists`);
  } catch {
    signals.push(`${shownAs} couldn't be checked`);
  }
  return signals;
}

/**
 * Why the seed won't run against the database the PG* variables name, or undefined when it may. WARDEN_SEED_DEMO must
 * be set. A hosted database (see `hostedSignals`) needs WARDEN_SEED_DEMO to name it, and is never the live database;
 * the refusal says what made it hosted. `fileExists` is for the .pgpass check, the real file system unless given.
 */
export function seedRefusal(
  env: Record<string, string | undefined>,
  fileExists: (path: string) => boolean = fileExistsOnDisk,
): string | undefined {
  const asked = env.WARDEN_SEED_DEMO;
  if (!asked) {
    return "Set WARDEN_SEED_DEMO to seed demo Findings (any value locally; the database's name on a hosted one)";
  }
  const signals = hostedSignals(env, fileExists);
  if (signals.length === 0) return undefined;
  const why = `(it counts as hosted: ${signals.join(", ")})`;
  if (env.PGDATABASE === LIVE_DATABASE) {
    return `The demo seed never writes to the live database, ${LIVE_DATABASE} ${why}`;
  }
  if (!env.PGDATABASE) {
    return `On a hosted database, WARDEN_SEED_DEMO must name the database, and PGDATABASE is ${shown(env.PGDATABASE)}: set it to the database WARDEN_SEED_DEMO names ${why}`;
  }
  if (asked !== env.PGDATABASE) {
    return `On a hosted database, WARDEN_SEED_DEMO must name the database, ${env.PGDATABASE} ${why}`;
  }
  return undefined;
}

const keyOf = (observation: Observation) =>
  problemKeyOf(
    observation.asset,
    fingerprint(observation.rule_id, observation.location as Location),
  );

/** Each demo Finding in `list`, by its demo name, found by today's demo data. */
export function demoFindingsIn(list: readonly Finding[]): Partial<Record<DemoKey, Finding>> {
  const byProblem = new Map(list.map((f) => [problemKeyOf(f.asset, f.fingerprint), f]));
  return Object.fromEntries(
    (Object.entries(DEMO_OBSERVATIONS) as [DemoKey, Observation][]).flatMap(([name, o]) => {
      const finding = byProblem.get(keyOf(o));
      return finding ? [[name, finding]] : [];
    }),
  );
}

/**
 * Whether `finding` is one of the demo Findings: a demo run first saw it. Not found by today's demo data, so one stored
 * under an older demo Rule id (and its fingerprint) is still the seed's own.
 */
const isDemoFinding = (finding: Finding) =>
  (DEMO_RUN_IDS as readonly string[]).includes(finding.first_seen_scan);

/**
 * Where a problem sits, its Rule id left out: its Asset and its Fingerprint's place. A demo Finding stored under an
 * older demo Rule id is still at its demo Observation's place.
 */
const placeOf = (asset: Asset, location: Location) =>
  problemKeyOf(asset, fingerprint("", location));

/**
 * The seed's named decisions (each with a `Demo seed:` reason): one line for each that no demo Finding at its demo
 * Observation's place holds in its history. Found by place, not by today's fingerprint, so a decision still counts
 * after its Finding's demo Rule id is renamed.
 */
function missingDecisions(
  demo: readonly { finding: Finding; history: readonly HistoryEntry[] }[],
): string[] {
  return (Object.entries(DEMO_OUTCOME) as [DemoKey, (typeof DEMO_OUTCOME)[DemoKey]][]).flatMap(
    ([name, want]) => {
      if (want.decidedReason === undefined) return [];
      const o = DEMO_OBSERVATIONS[name];
      const place = placeOf(o.asset, o.location as Location);
      const made = demo.some(
        ({ finding, history }) =>
          placeOf(finding.asset, finding.location) === place &&
          history.some(
            (entry) =>
              entry.cause.kind === "person" &&
              entry.status_after === want.status &&
              entry.reason === want.decidedReason,
          ),
      );
      return made ? [] : [`${name}: the seed's decision (${want.status}) is missing`];
    },
  );
}

/** The Team's demo Product, by its name: a first seed with the Product refuses a Team that already has one, so it's
 * the seed's own unless a Lead named one so after a seed without it (then it must match `DEMO_PRODUCT`). Names
 * compare as the name index (`lower(btrim(name))`) does: whatever their case and the spaces around them. */
const demoProductIn = (products: readonly Product[]) => {
  const key = (name: string) => name.replace(/^ +| +$/g, "").toLowerCase();
  return products.find((product) => key(product.name) === key(DEMO_PRODUCT.name));
};

/** Whether `finding` is on Product `id`'s Asset. On the demo Product's, it is one of the seed's own. */
export const onProduct = (finding: Finding, id: string | undefined) =>
  id !== undefined && finding.asset.kind === "product" && finding.asset.ref === id;

/**
 * How the demo Product differs from what the seed leaves, one line each, naming "demo Product"; empty when it is as
 * `DEMO_PRODUCT` with at least one CVE Finding on it, in any Status (a Lead may have decided each one since). The
 * number of CVE Findings isn't fixed: a newer snapshot changes it.
 */
function productProblems(product: Product, list: readonly Finding[]): string[] {
  const problems: string[] = [];
  const { id, ...stored } = product;
  if (!isDeepStrictEqual(stored, DEMO_PRODUCT)) {
    problems.push(`demo Product: ${JSON.stringify(stored)} (want ${JSON.stringify(DEMO_PRODUCT)})`);
  }
  if (!list.some((f) => onProduct(f, id) && f.rule_id === PATCH_RULE)) {
    problems.push("demo Product: no CVE Finding");
  }
  return problems;
}

/**
 * Seeds `team` with the demo Findings, then (`withProduct`, the default) the demo Product and its Patch Scan, then the
 * Vouch state (`writeVouch`), as of `now`, through connections from `pool` (warden_app). One seed runs per Team at a
 * time: a second waits for the first, then finds the Team seeded. A Team is seeded when every demo run id is applied,
 * the seed's two decisions are in the history of the demo Findings they name, every other Finding is on the demo
 * Product's Asset, and (`withProduct`) its demo Product is as `DEMO_PRODUCT` with a CVE Finding and the Vouch state is
 * in place: the demo Repo one of its Repo Assets, a choice for ISA2027 (on or off), and a review of each of 1.3.4,
 * 4.1.3 and 5.2.4. The demo Findings (the ones a demo run first saw) are taken as they are: their Statuses, decisions
 * and Rule ids since the seed aren't compared with today's demo data, and a rerun never changes them; nor does it
 * change a Catalogue choice or add a review to a Control that has one. A Team seeded without the demo Product
 * (`withProduct` false, or a Product step cut short) or without the Vouch state (seeded before the seed wrote it, or a
 * Vouch step cut short) gets what's missing on a rerun with it. One with Findings of its own, or (`withProduct`, not
 * yet seeded) Products of its own, is left as it is; so is every Team when the CVE snapshot the Product's Scan needs
 * isn't loaded. Each refusal comes before any Vouch write. `logger` takes the Scan's log lines.
 */
export async function seedDemo({
  pool,
  team,
  admin,
  now = new Date(),
  withProduct = true,
  logger = createLogger(),
}: {
  pool: pg.Pool;
  team: string;
  /**
   * For a Team Warden doesn't have: once no refusal stops the seed, it writes the Team first, with this person as its
   * Admin. Ignored otherwise.
   */
  admin?: string;
  now?: Date;
  withProduct?: boolean;
  logger?: Logger;
}): Promise<SeedResult> {
  const withTeam = createWithTeam(pool);
  // Every module's move rule, as the server wires them: the demo's Unconfirmed fix comes from Guard's.
  const findings = createFindings({ withTeam, moveRules: MOVE_RULES });
  const products = createProducts({ withTeam });
  const repoAssets = createRepoAssets({ withTeam });
  // As the start-up file wires Vouch: its Findings reads, and Guard's and Patch's stores handed in.
  const vouch = createVouchDeps({ withTeam, findings, repoAssets, products });

  /**
   * What the Vouch step still has to write: the demo Repo not one of the Team's Repo Assets, no choice for ISA2027 (on
   * or off: an Admin may have turned it off since), and the Controls the seed confirms that have no review yet.
   */
  async function vouchToDo() {
    const link = !(await repoAssets.list(team)).some(({ ref }) => ref === DEMO_REPO);
    const choose = !(await vouch.teamCatalogues.list(team)).some(
      ({ catalogue }) => catalogue === DEMO_CATALOGUE.id,
    );
    const reviewed = new Set(
      (await vouch.controlReviews.newest(team, DEMO_CATALOGUE.id)).map(
        ({ controlRef }) => controlRef,
      ),
    );
    const confirm = DEMO_CONFIRMED.filter((ref) => !reviewed.has(ref));
    return { link, choose, confirm, done: !link && !choose && confirm.length === 0 };
  }

  /**
   * The Vouch step, as an Admin and a Lead would, made as Admin or Lead `lead`, writing only what `vouchToDo` finds
   * missing: the demo Repo linked under the Team's made-up installation, ISA2027 turned on, then each of the Controls
   * the seed confirms with no review yet confirmed on its Verdict as of `now`. A link of an installation another Team
   * holds throws InstallationLinkedElsewhere before anything else of the step is written.
   */
  async function writeVouch(lead: string) {
    const todo = await vouchToDo();
    if (todo.link) {
      await repoAssets.link(team, {
        installationId: demoInstallationId(team),
        linkedBy: lead,
        repos: [{ ref: DEMO_REPO, githubId: DEMO_REPO_GITHUB_ID }],
      });
    }
    if (todo.choose) {
      await vouch.teamCatalogues.set(team, { catalogue: DEMO_CATALOGUE.id, on: true, setBy: lead });
    }
    if (todo.confirm.length === 0) return;
    // Judged once the demo Repo is held, so its Guard Rules and the Open Findings on it count.
    const judged = await judgeCatalogue(vouch, team, DEMO_CATALOGUE, now);
    for (const ref of todo.confirm) {
      const control = judged.find((candidate) => candidate.ref === ref);
      if (control === undefined) throw new Error(`the demo seed's Catalogue doesn't judge ${ref}`);
      await vouch.controlReviews.add(team, {
        catalogue: DEMO_CATALOGUE.id,
        controlRef: ref,
        workedOutVerdict: control.verdict,
        outcome: "confirmed",
        verdict: control.verdict,
        reason: "Demo seed: the Verdict as Vouch worked it out",
        reviewedBy: lead,
      });
    }
  }

  /**
   * The Team's Findings, its demo Product if it has one, and how the Team differs from what the seed leaves, given
   * `runsApplied` of the demo runs applied. The demo Findings are taken as they are now: a Lead's decisions, the daily
   * Job's and a rename of a demo Rule id since the seed are no problem. The problems: demo runs not all applied; with
   * them all, the seed's two decisions missing from the history of the demo Findings they name (a seed cut short
   * before them); any Finding neither a demo one nor on the demo Product's Asset; and (`withProduct`) a demo Product
   * not as the seed leaves it. A missing demo Product isn't one: the caller decides whether the seed still has to
   * create it.
   */
  async function check(runsApplied: number) {
    const list = await findings.list(team);
    const demo = demoProductIn(await products.list(team));
    const problems: string[] = [];
    if (runsApplied < DEMO_RUN_IDS.length) {
      problems.push(`only ${runsApplied} of the ${DEMO_RUN_IDS.length} demo runs applied`);
    } else {
      const demoFindings: { finding: Finding; history: HistoryEntry[] }[] = [];
      for (const finding of list.filter(isDemoFinding)) {
        demoFindings.push({ finding, history: await findings.history(team, finding.id) });
      }
      problems.push(...missingDecisions(demoFindings));
    }
    const extra = list.filter((f) => !isDemoFinding(f) && !onProduct(f, demo?.id)).length;
    if (extra > 0) problems.push(`${extra} Finding(s) the seed didn't write`);
    if (withProduct && demo !== undefined) problems.push(...productProblems(demo, list));
    return { list, demo, problems };
  }

  /** The demo runs, then the two named decisions, made as Admin or Lead `lead`. */
  async function writeDemoFindings(lead: string) {
    const { scans, spotRun } = demoRuns(team, now);
    for (const scan of scans) await findings.reconcile(scan);
    await findings.report(spotRun);

    const actor = { kind: "person", id: lead } as const;
    const seeded = demoFindingsIn(await findings.list(team));
    const idOf = (name: DemoKey) => {
      const id = seeded[name]?.id;
      if (id === undefined) throw new Error(`the demo seed lost its ${name} Finding`);
      return id;
    };
    await findings.accept(team, idOf("axios"), {
      actor,
      reason: DEMO_OUTCOME.axios.decidedReason!,
      until: new Date(now.getTime() + DEMO_ACCEPTED_DAYS * 24 * 3600_000).toISOString(),
    });
    await findings.markFalsePositive(team, idOf("push"), {
      actor,
      reason: DEMO_OUTCOME.push.decidedReason!,
    });
  }

  const lock = await pool.connect();
  const key = `demo_seed:${team}`;
  await lock.query("select pg_advisory_lock(hashtextextended($1, 0))", [key]);
  try {
    const found = await withTeam(team, async (tx) => ({
      team: await tx.selectFrom("teams").select("id").executeTakeFirst(),
      lead: await tx
        .selectFrom("team_members")
        .select("user_id")
        .where("role", "in", ["lead", "admin"])
        .orderBy("joined_at")
        .orderBy("user_id")
        .executeTakeFirst(),
      runs: await tx
        .selectFrom("scans")
        .select("id")
        .where("id", "in", [...DEMO_RUN_IDS])
        .execute(),
      // Only counted before a seed: once a demo run is applied, check() names every Finding the seed didn't write:
      // neither first seen by a demo run nor on the demo Product's Asset (its Scan's ids are random).
      others: await tx
        .selectFrom("findings")
        .select(sql<string>`count(*)`.as("count"))
        .where("first_seen_scan", "not in", [...DEMO_RUN_IDS])
        .executeTakeFirstOrThrow(),
      products: await tx
        .selectFrom("products")
        .select(sql<string>`count(*)`.as("count"))
        .executeTakeFirstOrThrow(),
      snapshot: await tx.selectFrom("cve_snapshot").select("as_of").executeTakeFirst(),
    }));
    // A Team Warden doesn't have yet is written with `admin` as its Admin, but only once every refusal below has
    // passed: a refused run writes nothing, so a rerun with a corrected `admin` writes the Team with it. For a Team
    // Warden has, `admin` is ignored.
    const toCreate = found.team === undefined ? admin : undefined;
    if (found.team === undefined && toCreate === undefined) return { kind: "no_team" };
    const lead = toCreate ?? found.lead?.user_id;
    if (lead === undefined) return { kind: "no_lead" };

    // Whether the Team has its demo Product already: a rerun then has only the Vouch step left, if that.
    let hasProduct = false;
    let findingsToWrite = false;
    if (found.runs.length > 0) {
      const { list, demo, problems } = await check(found.runs.length);
      if (problems.length > 0) return { kind: "mismatch", problems };
      if (!withProduct) return { kind: "already_seeded", findings: list.length };
      hasProduct = demo !== undefined;
      if (hasProduct && (await vouchToDo()).done) {
        return { kind: "already_seeded", findings: list.length };
      }
      // Seeded without the demo Product (with --no-product, before the seed made one, or a Product step cut short
      // after the Findings), or without the Vouch state (before the seed wrote it, or a Vouch step cut short): the
      // rest of this run finishes it.
      if (!hasProduct && found.snapshot === undefined) return { kind: "no_cve_snapshot" };
    } else {
      const others = Number(found.others.count);
      if (others > 0) return { kind: "other_findings", findings: others };
      if (withProduct && found.snapshot === undefined) return { kind: "no_cve_snapshot" };
      const ownProducts = Number(found.products.count);
      if (withProduct && ownProducts > 0) {
        return { kind: "other_products", products: ownProducts };
      }
      findingsToWrite = true;
    }

    // The first write. A Team written since the read above (not by a seed: they hold the lock) throws
    // TeamAlreadyCreated, and the run fails, having written nothing.
    if (toCreate !== undefined) await writeCreatedTeam(withTeam, { team, userId: toCreate });
    if (findingsToWrite) await writeDemoFindings(lead);

    if (withProduct) {
      if (!hasProduct) {
        // As a save does: the Product, then its Scan against the loaded snapshot.
        const { id } = await products.create(team, DEMO_PRODUCT);
        await createPatchScan({ findings, logger }).scanProduct(team, { id });
      }
      // After the Product's Scan, so 1.3.4's Verdict counts its CVE Findings.
      await writeVouch(lead);
    }

    // Every demo run is applied by now: this run applied them, or found them all applied.
    const { list, demo, problems } = await check(DEMO_RUN_IDS.length);
    if (withProduct && demo === undefined) {
      problems.push(`demo Product: missing (no Product named ${DEMO_PRODUCT.name})`);
    }
    return problems.length === 0
      ? { kind: "seeded", findings: list.length }
      : { kind: "mismatch", problems };
  } finally {
    await lock.query("select pg_advisory_unlock(hashtextextended($1, 0))", [key]).catch(() => {});
    lock.release();
  }
}

/** The demo Laptop profile's name. A rerun finds it by name, whatever its case, as the Team's name index compares. */
export const DEMO_LAPTOP_PROFILE = "Demo laptops";

/** The demo Laptop profile's allowed org: a placeholder, which an Admin edits to their Anthropic org's UUID. */
const DEMO_ALLOWED_ORG = "00000000-0000-4000-8000-000000000000";

/** The variable each half of the demo Application key is read from, by its field in `ApplicationKey`. */
const APPLICATION_KEY_VARIABLES = {
  publicKey: "WARDEN_SEED_LANGFUSE_PUBLIC_KEY",
  secretKey: "WARDEN_SEED_LANGFUSE_SECRET_KEY",
} as const;

export type DemoProfileSource =
  /** The profile secrets key and the demo profile, parsed by `LaptopProfileCreateBody` as the API parses a create. */
  | { kind: "ready"; profileSecretsKey: Buffer; input: LaptopProfileCreateBody }
  /** Why there's no demo profile: the variable unset or refused, by name, never its value. */
  | { kind: "skipped"; reason: string };

/** The variable a refused field of the demo profile came from. */
function variableOf(path: readonly PropertyKey[]): string {
  if (path[0] === "langfuseHost") return "LANGFUSE_BASE_URL";
  if (path[0] === "applicationKey" && (path[1] === "publicKey" || path[1] === "secretKey")) {
    return APPLICATION_KEY_VARIABLES[path[1]];
  }
  return `the demo profile's ${String(path[0])}`;
}

/**
 * The demo Laptop profile from `env` (#809): "Demo laptops", flagging for Claude Code, on the placeholder org, tracing
 * to LANGFUSE_BASE_URL or Langfuse's EU region as config does, with the Application key from
 * WARDEN_SEED_LANGFUSE_PUBLIC_KEY and WARDEN_SEED_LANGFUSE_SECRET_KEY, sealed with WARDEN_PROFILE_SECRETS_KEY read as
 * `loadConfig` reads it. Skipped, naming the variable, when one of the three is unset or empty, or a value is refused.
 */
export function demoProfileSource(env: Record<string, string | undefined>): DemoProfileSource {
  let profileSecretsKey: Buffer | undefined;
  try {
    profileSecretsKey = profileSecretsKeyOf(env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return { kind: "skipped", reason: "WARDEN_PROFILE_SECRETS_KEY isn't 64 hex digits" };
  }
  if (profileSecretsKey === undefined) {
    return { kind: "skipped", reason: "WARDEN_PROFILE_SECRETS_KEY is unset" };
  }
  for (const variable of Object.values(APPLICATION_KEY_VARIABLES)) {
    if (!env[variable]) return { kind: "skipped", reason: `${variable} is unset` };
  }
  const parsed = LaptopProfileCreateBody.safeParse({
    name: DEMO_LAPTOP_PROFILE,
    agents: ["claude-code"],
    mode: "flag",
    allowedOrgs: [DEMO_ALLOWED_ORG],
    langfuseHost: env.LANGFUSE_BASE_URL || DEFAULT_LANGFUSE_BASE_URL,
    applicationKey: {
      publicKey: env[APPLICATION_KEY_VARIABLES.publicKey],
      secretKey: env[APPLICATION_KEY_VARIABLES.secretKey],
    },
  });
  if (!parsed.success) {
    const refused = [...new Set(parsed.error.issues.map((issue) => variableOf(issue.path)))];
    return {
      kind: "skipped",
      reason: `a Laptop profile refuses ${refused.join(" and ")}`,
    };
  }
  return { kind: "ready", profileSecretsKey, input: parsed.data };
}

export type DemoProfileResult =
  | { kind: "skipped"; reason: string }
  /** `made`: whether this run made the profile; `given`: the Admin this run gave it to, or null. */
  | { kind: "seeded"; made: boolean; given: string | null };

const demoProfileIn = (profiles: readonly LaptopProfile[]) =>
  profiles.find((p) => p.name.toLowerCase() === DEMO_LAPTOP_PROFILE.toLowerCase());

/**
 * Gives `team` the demo Laptop profile from `source` through the Guard store, as an Admin would: made as the Team's
 * oldest Admin unless a profile of its name is there (an Admin may have edited it since), then given to that Admin
 * when they have no profile. A rerun writes nothing new. Skipped, writing nothing, when `source` is, or the Team has no
 * Admin or no room for another profile.
 */
export async function seedDemoProfile({
  pool,
  team,
  source,
}: {
  pool: pg.Pool;
  team: string;
  source: DemoProfileSource;
}): Promise<DemoProfileResult> {
  if (source.kind === "skipped") return source;
  const withTeam = createWithTeam(pool);
  const store = createLaptopProfiles({ withTeam, profileSecretsKey: source.profileSecretsKey });
  const admin = await withTeam(team, (tx) =>
    tx
      .selectFrom("team_members")
      .select("user_id")
      .where("role", "=", "admin")
      .orderBy("joined_at")
      .orderBy("user_id")
      .executeTakeFirst(),
  );
  if (admin === undefined) return { kind: "skipped", reason: "the Team has no Admin" };
  const by = admin.user_id;

  let made = false;
  let demo = demoProfileIn(await store.list(team));
  if (demo === undefined) {
    const created = await store.create(team, source.input, by);
    if (created.kind === "too_many_profiles") {
      return { kind: "skipped", reason: "the Team already holds its most Laptop profiles" };
    }
    if (created.kind === "created") {
      demo = created.profile;
      made = true;
    } else {
      // A second seed at once made it first.
      demo = demoProfileIn(await store.list(team));
    }
    if (demo === undefined) throw new Error(`the demo seed couldn't make ${DEMO_LAPTOP_PROFILE}`);
  }
  if (await store.has(team, by)) return { kind: "seeded", made, given: null };
  const given = await store.give(team, by, demo.id, by);
  if (given !== "given")
    throw new Error(`the demo seed couldn't give ${DEMO_LAPTOP_PROFILE}: ${given}`);
  return { kind: "seeded", made, given: by };
}

/**
 * The demo Laptop profile step of a seed with the Product: one line saying what it did, or why it skipped. A skip
 * doesn't fail the seed, so it has no exit code of its own.
 */
async function seedProfileStep(
  pool: pg.Pool,
  team: string,
  env: Record<string, string | undefined>,
  logger: Logger,
): Promise<void> {
  const result = await seedDemoProfile({ pool, team, source: demoProfileSource(env) });
  if (result.kind === "skipped") {
    logger.warn(`demo Laptop profile skipped: ${result.reason}`, { team });
  } else if (result.made && result.given !== null) {
    logger.info("demo Laptop profile made and given", { team, given: result.given });
  } else if (result.made) {
    logger.info("demo Laptop profile made; the oldest Admin keeps the profile they have", { team });
  } else if (result.given !== null) {
    logger.info("demo Laptop profile given", { team, given: result.given });
  } else {
    logger.info("the demo Laptop profile is in place; nothing changed", { team });
  }
}

const USAGE =
  "pnpm --filter @warden/server seed <team-id> [--admin <Clerk user id>] [--no-product]";

async function main(
  argv: string[],
  env: Record<string, string | undefined>,
  logger: Logger,
): Promise<number> {
  const refusal = seedRefusal(env);
  if (refusal !== undefined) {
    logger.error(`demo seed refused: ${refusal}`);
    return 1;
  }
  const [first, ...rest] = argv;
  const team = first?.trim();
  if (!team) {
    logger.error(`Name the Team to seed: ${USAGE} (its Clerk Organization id, org_…)`);
    return 1;
  }
  if (team.startsWith("--")) {
    logger.error(`Name the Team to seed first, then ${team}: ${USAGE}`);
    return 1;
  }
  // --admin takes the next argument as its Clerk user id; one that's missing, or is another flag, isn't one.
  const at = rest.indexOf("--admin");
  const admin = at === -1 ? undefined : rest[at + 1]?.trim();
  if (at !== -1 && (!admin || admin.startsWith("--"))) {
    logger.error(`Name the Admin's Clerk user id after --admin: ${USAGE}`);
    return 1;
  }
  // Only its shape is checked, not with Clerk: an Organization id (org_…) or a typo stops here.
  if (admin !== undefined && !admin.startsWith("user_")) {
    logger.error(`--admin takes a Clerk user id (user_…), not ${admin}: ${USAGE}`);
    return 1;
  }
  const unknown = rest.filter(
    (arg, i) => arg !== "--no-product" && !(at !== -1 && (i === at || i === at + 1)),
  );
  if (unknown.length > 0) {
    logger.error(
      "demo seed: unknown argument(s) after the Team id; only --admin <Clerk user id> and --no-product are known",
      { arguments: unknown },
    );
    return 1;
  }
  const withProduct = !rest.includes("--no-product");
  const pool = createPool(logger, {
    max: 3,
    onConnect: guardDatabaseRole(({ role, reason }) => {
      logger.error(`demo seed: its database role can bypass row-level security. ${reason}.`, {
        role,
        reason,
      });
    }),
  });
  try {
    const result = await seedDemo({ pool, team, admin, withProduct, logger });
    switch (result.kind) {
      case "seeded":
        logger.info(
          withProduct ? "demo Findings, demo Product and ISA2027 seeded" : "demo Findings seeded",
          {
            team,
            findings: result.findings,
          },
        );
        if (withProduct) await seedProfileStep(pool, team, env, logger);
        return 0;
      case "already_seeded":
        logger.info("the Team is already seeded; nothing changed", {
          team,
          findings: result.findings,
        });
        if (withProduct) await seedProfileStep(pool, team, env, logger);
        return 0;
      case "no_team":
        logger.error(
          "Warden has no such Team: name its Admin with --admin <Clerk user id> to write it, then seed it",
          { team },
        );
        return 1;
      case "no_lead":
        logger.error("The Team has no Admin or Lead to make the demo decisions", { team });
        return 1;
      case "other_findings":
        logger.error("The Team has Findings of its own; nothing seeded", {
          team,
          findings: result.findings,
        });
        return 1;
      case "no_cve_snapshot":
        logger.error(
          "The CVE snapshot isn't loaded, so the demo Product can't be scanned; nothing seeded. Run " +
            "PGUSER=warden_migrate pnpm --filter @warden/server load-cves first, or seed with --no-product",
          { team },
        );
        return 1;
      case "other_products":
        logger.error("The Team has Products of its own; nothing seeded", {
          team,
          products: result.products,
        });
        return 1;
      case "mismatch":
        logger.error("The Team's demo Findings or demo Product aren't as the seed leaves them", {
          team,
          problems: result.problems,
        });
        return 1;
    }
  } catch (error) {
    logger.error("demo seed failed", { error });
    return 1;
  } finally {
    await pool.end();
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2), process.env, createLogger());
}
