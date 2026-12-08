// The Findings module (ADR 0005): the shared code every module reports to, and the only code that writes Findings,
// their Status and their history. Guard, Patch and Vouch import it; it never imports them: each module's move rule
// comes in through `createFindings`, wired by the start-up file.
import { randomUUID } from "node:crypto";
import {
  Actor,
  assetKey,
  Observation,
  problemKey,
  ProposeBody,
  ReasonBody,
  Scan,
  SpotRun,
  type Asset,
  type AssetKind,
  type Finding,
  type HistoryCauseKind,
  type Module,
  type PendingProposal,
  type Proposal,
  type RuleId,
  type Severity,
  type Status,
} from "@warden/contracts";
import type { ExpressionBuilder, Transaction } from "kysely";
import type { Database } from "../schema.ts";
import type { WithTeam } from "../with-team.ts";
import {
  applyDecision,
  DECISION_INPUT,
  FindingNotFound,
  personOf,
  type Decision,
  type DecisionCall,
  type DecisionInput,
} from "./decisions.ts";
import { applyExpiry, type ExpiryLimits } from "./expiry.ts";
import { readOverview, type FindingsOverview } from "./overview.ts";
import { applyApprove, applyPropose, applyReject, listPending } from "./proposals.ts";
import {
  applyRun,
  lockTeamFindings,
  setTransactionLimits,
  type MoveRule,
  type ReconcileOutcome,
  type StandingCover,
  type TransactionLimits,
  type UncoveredPair,
  type UnreadPath,
} from "./reconcile.ts";
import { fromRow, isoDateTime, loadFinding } from "./rows.ts";
import { applyStanding, type StandingSet } from "./standing.ts";
import { applyDeviceChange, type DeviceFindingsChange } from "./device-change.ts";

export {
  DecisionRefused,
  FindingNotFound,
  NotALead,
  type DecisionCall,
  type DecisionInput,
} from "./decisions.ts";
export { DAILY_EXPIRY, type ExpiryLimits } from "./expiry.ts";
export { OVERVIEW_PERIOD_DAYS, type FindingsOverview } from "./overview.ts";
export { ProposalDecided, ProposalNotFound, ProposalPending } from "./proposals.ts";
export {
  DAILY_JOB_LIMITS,
  runName,
  type MoveRule,
  type ReconcileOutcome,
  type StandingCover,
  type TransactionLimits,
} from "./reconcile.ts";
export { isoDateTime, sameAsset } from "./rows.ts";
export type { StandingSet } from "./standing.ts";
export type { DeviceClose, DeviceFindingsChange, DeviceReStand } from "./device-change.ts";

/** One change in a Finding's history, oldest first. Never edited. */
export interface HistoryEntry {
  at: string;
  /** Null when this entry opened the Finding. */
  status_before: Status | null;
  status_after: Status;
  severity_before: Severity | null;
  severity_after: Severity;
  /** What caused it: the Scan or Spot run, the person whose named decision it was, or the Job. Never an agent. */
  cause: { kind: HistoryCauseKind; id: string };
  reason: string;
  /** The Proposal the person's decision approved, and who asked for it; null for any other change. */
  proposal: { id: string; requested_by: Actor } | null;
}

/** One Rule and Asset pair a Scan covered, and when the newest such Scan started. */
export interface CoverageEntry {
  rule_id: RuleId;
  asset: Asset;
  last_covered_at: string;
}

/** One Rule and Asset pair. */
export interface RuleAssetPair {
  rule_id: RuleId;
  asset: Asset;
}

/** What a Team's newest applied Scan of one module covered and saw (spec #1275, story 10). */
export interface LastScanCoverage {
  id: string;
  started_at: string;
  /**
   * The Assets and Rules the queued Scan named (its `scan_requests` row of the same id), skipped ones too; null with no
   * row.
   */
  queued: { assets: Asset[]; rules: RuleId[] } | null;
  /** The pairs it covered: an Asset it skipped, or a Rule it couldn't check on an Asset read in part, has none. */
  covered: RuleAssetPair[];
  /**
   * The pairs it saw a Finding on (#1287), read from what is stored, as a later Spot run that sees a Finding again
   * overwrites its `last_seen_scan`: a Finding whose `last_seen_scan` or `first_seen_scan` is this Scan, whatever its
   * Status now; or one Open, Accepted or False positive now, on a pair this Scan covered, opened by a run that started
   * no later than this Scan, last seen by a Spot run of the same module that started after it, and not Fixed as this
   * Scan left it (Fixed by it, or by an earlier run with no change since). That last also takes in a Finding this Scan
   * left as it was in a file it couldn't read, and a False positive Finding it covered but didn't see (reconcile never
   * marks one Fixed, #1298), once a later Spot run sees it: the stored data can't tell either from one it saw. A newer
   * run did see the problem, so `found` is never untrue of the Asset.
   */
  found: RuleAssetPair[];
  /**
   * The pairs it covered yet left an Open or Accepted Finding on as it was, unseen and not marked Fixed (one in a file
   * it couldn't read): what the Scan saw there isn't known. A pair in `found` isn't listed here.
   */
  kept: RuleAssetPair[];
}

/** The tables a query reads from `findings as f`. */
type FindingsAsF = Database & { f: Database["findings"] };

/** What `propose` takes: who asks (a person or an agent), and the decision they suggest. */
export type ProposeInput = ProposeBody & { requester: Actor };

/**
 * One named decision: who decided (a person), and the call's input, checked against its contracts schema (a reason
 * of 1 to 2,000 characters, not only whitespace, and an `until` or a `candidate` where the call takes one).
 */
export type DecisionMethod<C extends DecisionCall> = (
  team: string,
  id: string,
  input: DecisionInput<C> & { actor: Actor },
) => Promise<Finding>;

/** What a module's scan callback gets: `saw` reports one Observation, `unread` one file it couldn't read. */
export interface ScanRecorder {
  /** Parses the Observation, and throws at once for one outside the Scan's Assets and Rules, or one seen twice. */
  saw(observation: Observation): void;
  /**
   * A file on `asset` whose text the module couldn't read (too large, binary, not UTF-8): the Scan neither sees nor
   * marks Fixed the Findings located in it. Throws at once for an Asset outside the Scan.
   */
  unread(asset: Asset, path: string): void;
  /**
   * A Standing acceptance's cover: each Finding under its Rule on one of its Assets that this Scan opens, or sees
   * again after it was Fixed, is Accepted, with the cover's Admin as its Actor, until its review date. An Open one stays
   * Open. Throws at once for an Asset or a Rule outside the Scan.
   */
  standing(cover: StandingCover): void;
  /**
   * An Asset the module couldn't read at all (a repo too large, #1268): the Scan no longer covers it, and drops what it
   * saw and couldn't read on it, so it neither sees, opens nor marks Fixed any Finding there. Throws at once for an
   * Asset outside the Scan; after it, the Asset is outside the Scan.
   */
  skip(asset: Asset): void;
  /**
   * An Asset the module could read only in part (a repo too large for its tarball, read through its tree, #1273): the
   * Scan covers it for `rules` alone, so the Findings of its other Rules there stay as they are, and drops what it saw
   * and couldn't read on it so far, so the read in part starts fresh. Throws at once for an Asset or a Rule outside the
   * Scan; after it, a `saw` of another Rule on the Asset throws.
   */
  partial(asset: Asset, rules: readonly RuleId[]): void;
}

/**
 * What `recordScan` collected besides the Observations, for reconcile alone: the files it couldn't read, the Standing
 * covers, and the pairs it didn't cover on an Asset read in part.
 */
interface ScanExtras {
  unread: readonly UnreadPath[];
  standing: readonly StandingCover[];
  uncovered: readonly UncoveredPair[];
}

const NO_EXTRAS: ScanExtras = { unread: [], standing: [], uncovered: [] };

export interface ScanCoverage {
  /**
   * The Scan's id and when it started: the queued Scan's, so a retried Scan Job execution reconciles under the same
   * pair and changes nothing (ADR 0009); reconcile refuses an id it already applied with another start. A fresh id
   * and the time `scan` is called when not given.
   */
  id?: string;
  started_at?: string;
  team: string;
  module: Module;
  /** The Assets the Scan covers. */
  assets: Asset[];
  /** The Rules the Scan covers. */
  rules: RuleId[];
}

export interface Findings {
  /** Applies one Scan. A Scan the contracts refuse throws before anything is written; a retried one changes nothing. */
  reconcile(scan: Scan): Promise<ReconcileOutcome>;
  /** Applies one Spot run: opens and updates Findings, reopens a Fixed one it sees, and never marks one Fixed. */
  report(spotRun: SpotRun): Promise<ReconcileOutcome>;
  /** The call a module writes: collects what the callback `saw`, then reconciles it as one new Scan. */
  scan(
    coverage: ScanCoverage,
    work: (scan: ScanRecorder) => Promise<void>,
  ): Promise<ReconcileOutcome>;
  /**
   * `scan`, for work that reads what it scans from the database: the callback runs in the Team's transaction that
   * reconciles, once it holds the Team's Findings lock, and is handed that transaction. So two Scans of the same Assets
   * reconcile in the order they read, and the later one never undoes a change the earlier one saw. The lock is held
   * while the callback runs: keep it to database reads, never a network call. With `limits` (the daily Job's), the
   * transaction fails, writing nothing, after waiting that long for the lock or on one statement; without, it waits.
   */
  scanLocked(
    coverage: ScanCoverage,
    work: (scan: ScanRecorder, tx: Transaction<Database>) => Promise<void>,
    limits?: TransactionLimits,
  ): Promise<ReconcileOutcome>;
  /** The Team's Findings, each parsed with Finding v1, so they come back read-only. */
  list(team: string): Promise<Finding[]>;
  /**
   * The Team's Findings among `ids`, each parsed with Finding v1, ordered by id: an id the Team doesn't have isn't
   * listed. Empty `ids` answers none, without a query.
   */
  byIds(team: string, ids: readonly string[]): Promise<Finding[]>;
  /**
   * The refs of the Assets of kind `kind` that the Team's Findings from `module` in any of `statuses` are on, each
   * once, in order: read without loading the Findings.
   */
  assetRefs(
    team: string,
    filter: { module: Module; kind: AssetKind; statuses: Status[] },
  ): Promise<string[]>;
  /**
   * The Team's Findings under any of `rules` in any of `statuses`, each parsed with Finding v1, ordered by id. Empty
   * `rules` or `statuses` answers none, without a query.
   */
  listByRules(team: string, filter: { rules: RuleId[]; statuses: Status[] }): Promise<Finding[]>;
  /**
   * For each of `rules` and each Asset, when the newest Scan (never a Spot run) that covered the pair started, when
   * that is at or after `since`; a pair with none isn't listed. Ordered by Rule, then Asset. Empty `rules` answers
   * none, without a query.
   */
  coverageSince(team: string, filter: { rules: RuleId[]; since: Date }): Promise<CoverageEntry[]>;
  /** When the Team's newest Spot run of `module` started, when that is at or after `since`; otherwise null. */
  lastSpotRunAt(team: string, filter: { module: Module; since: Date }): Promise<string | null>;
  /**
   * What the Team's newest applied Scan of `module` (by `started_at`; never a Spot run, nor a Scan only queued, running
   * or failed, nor a Device report's Scan: one with no `scan_requests` row that covered Device Assets only) covered,
   * saw and left as it was, each list of pairs ordered by Rule, then Asset; null before its first. One transaction.
   */
  lastScanCoverage(team: string, module: Module): Promise<LastScanCoverage | null>;
  /** One Finding's history, oldest first. Throws FindingNotFound for an id the Team doesn't have. */
  history(team: string, findingId: string): Promise<HistoryEntry[]>;
  /**
   * The Overview's numbers (story 10): the Team's latest Scan, whether it has any Finding, its Open Findings at the
   * start of the last `days` days and now, and the Fix rate over them, read from the Findings and their history.
   */
  overview(team: string, days: number): Promise<FindingsOverview>;

  // A person's named decisions. Each throws for an agent Actor before anything is read, a zod error for bad input,
  // NotALead when, under the Team's lock, the person isn't a Lead (any more), FindingNotFound for an id the Team
  // doesn't have, and DecisionRefused for a Status the call doesn't take; after any of them nothing is written. Each
  // returns the Finding as changed, parsed with Finding v1.

  /** Open or Accepted (renewing) to Accepted, until `until`, a time later than now. */
  accept: DecisionMethod<"accept">;
  /** Open or Accepted to False positive. */
  markFalsePositive: DecisionMethod<"markFalsePositive">;
  /** Clears a Fixed Finding's Unconfirmed fix; it stays Fixed and its candidates stay as they are. */
  confirmFix: DecisionMethod<"confirmFix">;
  /**
   * Merges `candidate`, an Open Finding its Unconfirmed fix lists, with the same module, Rule and Asset, into this
   * Fixed one: the candidate is Fixed with `moved_to` this id, and this one reopens with its id and first Scan, at the
   * candidate's location. Any other Unconfirmed fix stops listing the candidate. Returns this one.
   */
  markMoved: DecisionMethod<"markMoved">;
  /** False positive or Accepted to Open. */
  reopen: DecisionMethod<"reopen">;

  // Proposals (ADR 0005, ADR 0008): an agent or a person suggests accept or mark_false_positive; a Lead decides.

  /**
   * Stores a pending Proposal and changes no Finding. Throws a zod error for bad input (an `until` exactly on an
   * accept, later than now), FindingNotFound or DecisionRefused when the decision would be refused on the Finding
   * now, and ProposalPending when a Proposal on the Finding is still pending (one at a time); nothing is written then.
   * No Lead check: anyone in the Team, or an agent, may propose.
   */
  propose(team: string, findingId: string, input: ProposeInput): Promise<Proposal>;
  /**
   * Makes the Proposal's decision as `actor`, a person, through the named call's own checks (the Lead recheck, the
   * Status rules, an accept's until still later than now), and marks it approved, in one transaction. Throws for an
   * agent before anything is read; ProposalNotFound, ProposalDecided, NotALead, DecisionRefused; nothing is written
   * after any of them.
   */
  approveProposal(team: string, proposalId: string, input: { actor: Actor }): Promise<Proposal>;
  /** Marks the Proposal rejected by `actor`, a Lead, with their reason. The Finding doesn't change; no history row. */
  rejectProposal(
    team: string,
    proposalId: string,
    input: ReasonBody & { actor: Actor },
  ): Promise<Proposal>;
  /**
   * The Team's pending Proposals, oldest first, each `stale` when its Finding has changed since it was asked: the
   * same test approveProposal refuses one with. Approved and rejected ones aren't listed.
   */
  pendingProposals(team: string): Promise<PendingProposal[]>;

  /**
   * The daily Job's work for one Team: every Accepted Finding whose until is at or before `now` reopens, with a `job`
   * history row. Returns the reopened ids; run again with the same `now`, it changes nothing. It fails, writing
   * nothing, after waiting 30 s for the Team's lock or 60 s on one statement (`limits` changes either, for tests).
   */
  expireAcceptances(team: string, now: Date, limits?: ExpiryLimits): Promise<string[]>;

  /**
   * A Standing acceptance set (Guard Local spec #562): `work` runs in the Team's transaction once it holds the Team's
   * Findings lock, and answers its own result. When that result carries a `standing`, the acceptance it wrote, each
   * Open Finding under the cover's Rule on one of its Assets, and each one an earlier acceptance it `renews` accepted,
   * is then Accepted until the cover's date, with a history row naming the cover's Admin and the acceptance. A
   * Finding a person reopened stays Open. Returns `work`'s result. Throw from `work` and nothing is written.
   */
  acceptStanding<T extends { kind: string; standing?: StandingSet }>(
    team: string,
    work: (tx: Transaction<Database>) => Promise<T>,
  ): Promise<T>;

  /**
   * A change to the Team's Devices that no later report can undo (Guard Local spec #562, story 8; #886, #887): `work`
   * runs in the Team's transaction once it holds the Team's Findings lock, and answers its own result. When that result
   * carries a `change`, it is then applied in the same transaction:
   * - a `close` makes each Open or Accepted Finding on its Devices (not merged into another) Fixed, its acceptance and
   *   Unconfirmed fix cleared, with a history row naming the close's person and a reason naming the Device and why no
   *   later report can fix it;
   * - each `restand` stands its Device's Findings again under the covers given: one a Standing acceptance accepted moves
   *   to the cover for its Rule (a history row naming the cover, as a renewal's does), or with none reopens, with a
   *   history row naming the re-stand's person and the acceptance it came out of; an Open one is accepted under the
   *   cover for its Rule, unless a person reopened it. A Lead's acceptance, a False positive and a Fixed one stay.
   *
   * Returns `work`'s result. Throw from `work` and nothing is written.
   */
  deviceChange<T extends { change?: DeviceFindingsChange }>(
    team: string,
    work: (tx: Transaction<Database>) => Promise<T>,
  ): Promise<T>;

  /**
   * `deviceChange` inside the caller's own transaction `tx` (a `withTeam` one in `team`), not one of its own: for a
   * change another module's transaction makes, such as the leave step's (#1063). It takes the Team's Findings lock in
   * `tx` (held until `tx` ends; taking it again in the same transaction doesn't wait), then runs `work` and applies its
   * `change` as `deviceChange` does. Returns `work`'s result; it all commits or rolls back with `tx`.
   */
  deviceChangeIn<T extends { change?: DeviceFindingsChange }>(
    tx: Transaction<Database>,
    team: string,
    work: (tx: Transaction<Database>) => Promise<T>,
  ): Promise<T>;
}

/**
 * The Scan `work` describes, under the coverage's id and start (a new id, started now, when not given), holding each
 * Observation the callback `saw`, and the files it couldn't read. Not parsed yet: the caller parses it before it
 * writes.
 */
async function recordScan(
  {
    id = randomUUID(),
    started_at = new Date().toISOString(),
    team,
    module,
    assets,
    rules,
  }: ScanCoverage,
  work: (scan: ScanRecorder) => Promise<void>,
): Promise<{ scan: Scan } & ScanExtras> {
  const covered = new Set(assets.map(assetKey));
  const coveredRules = new Set<string>(rules);
  const observations: (Observation | undefined)[] = [];
  const reported = new Map<string, number>();
  let unread: UnreadPath[] = [];
  const standing: StandingCover[] = [];
  const skippedAssets = new Set<string>();
  /** Each Asset read in part, by its key, with the Rules the Scan covers it for. */
  const partRules = new Map<string, ReadonlySet<string>>();
  let open = true;

  /** Drops what the Scan saw and couldn't read on the Asset so far. */
  const dropAll = (key: string) => {
    for (const [problem, index] of reported) {
      if (assetKey(observations[index]!.asset) !== key) continue;
      observations[index] = undefined;
      reported.delete(problem);
    }
    unread = unread.filter((path) => assetKey(path.asset) !== key);
  };

  const recorder: ScanRecorder = {
    standing(cover) {
      if (!open) throw new Error("standing: this Scan has ended");
      const outside = cover.assets.find((asset) => !covered.has(assetKey(asset)));
      if (outside !== undefined) {
        throw new Error(`standing: the Asset ${assetKey(outside)} isn't one this Scan covers`);
      }
      if (!coveredRules.has(cover.ruleId)) {
        throw new Error(`standing: the Rule ${cover.ruleId} isn't one this Scan covers`);
      }
      standing.push(cover);
    },
    skip(asset) {
      if (!open) throw new Error("skip: this Scan has ended");
      const key = assetKey(asset);
      if (!covered.has(key)) {
        throw new Error(`skip: the Asset ${key} isn't one this Scan covers`);
      }
      covered.delete(key);
      partRules.delete(key);
      skippedAssets.add(key);
    },
    partial(asset, inPart) {
      if (!open) throw new Error("partial: this Scan has ended");
      const key = assetKey(asset);
      if (!covered.has(key)) {
        throw new Error(`partial: the Asset ${key} isn't one this Scan covers`);
      }
      const outside = inPart.find((rule) => !coveredRules.has(rule));
      if (outside !== undefined) {
        throw new Error(`partial: the Rule ${outside} isn't one this Scan covers`);
      }
      dropAll(key);
      partRules.set(key, new Set(inPart));
    },
    unread(asset, path) {
      if (!open) throw new Error("unread: this Scan has ended");
      if (!covered.has(assetKey(asset))) {
        throw new Error(`unread: the Asset ${assetKey(asset)} isn't one this Scan covers`);
      }
      unread.push({ asset, path });
    },
    saw(value) {
      if (!open) throw new Error("saw: this Scan has ended");
      const observation = Observation.parse(value);
      const { asset, rule_id } = observation;
      if (!covered.has(assetKey(asset))) {
        throw new Error(`saw: the Asset ${assetKey(asset)} isn't one this Scan covers`);
      }
      if (!(partRules.get(assetKey(asset)) ?? coveredRules).has(rule_id)) {
        throw new Error(`saw: the Rule ${rule_id} isn't one this Scan covers`);
      }
      const key = problemKey(observation);
      const earlier = reported.get(key);
      if (earlier !== undefined) {
        throw new Error(
          `saw: the same problem (Asset and Fingerprint) as Observation ${earlier}: report each problem once`,
        );
      }
      reported.set(key, observations.length);
      observations.push(observation);
    },
  };
  try {
    await work(recorder);
  } finally {
    // Returned or thrown, the Scan has ended: a recorder kept past it refuses what it's handed.
    open = false;
  }
  const kept = (asset: Asset) => !skippedAssets.has(assetKey(asset));
  const keptAssets = assets.filter(kept);
  return {
    scan: {
      id,
      team,
      module,
      started_at,
      assets: keptAssets,
      rules,
      observations: observations.filter(
        (observation): observation is Observation =>
          observation !== undefined && kept(observation.asset),
      ),
    },
    unread: unread.filter((path) => kept(path.asset)),
    standing,
    uncovered: keptAssets.flatMap((asset) => {
      const inPart = partRules.get(assetKey(asset));
      return inPart === undefined
        ? []
        : rules.filter((rule) => !inPart.has(rule)).map((rule) => ({ asset, rule }));
    }),
  };
}

/**
 * The Team's Finding with id `id`, or `NotFound` thrown when the Team has none: the caller's own error, as `idParam`
 * takes, so its refusal answers the same 404. The store has no one-Finding read, so this lists the Team's.
 */
export async function findingOf(
  findings: Pick<Findings, "list">,
  team: string,
  id: string,
  NotFound: new (id: string) => Error = FindingNotFound,
): Promise<Finding> {
  const finding = (await findings.list(team)).find((f) => f.id === id);
  if (finding === undefined) throw new NotFound(id);
  return finding;
}

/** `Findings.deviceChangeIn`: needs no store of its own, as it runs in the caller's transaction. */
async function deviceChangeIn<T extends { change?: DeviceFindingsChange }>(
  tx: Transaction<Database>,
  team: string,
  work: (tx: Transaction<Database>) => Promise<T>,
): Promise<T> {
  await lockTeamFindings(tx, team);
  const result = await work(tx);
  if (result.change !== undefined) await applyDeviceChange(tx, team, result.change);
  return result;
}

export function createFindings({
  withTeam,
  moveRules,
}: {
  withTeam: WithTeam;
  /** Each module's "may have moved" rule. A module without one never gets an Unconfirmed fix. */
  moveRules: Partial<Record<Module, MoveRule>>;
}): Findings {
  /**
   * One parsed Scan, in the caller's Team transaction, with the files it couldn't read, its Standing covers, and the
   * pairs it didn't cover on an Asset read in part.
   */
  const applyScan = (
    tx: Transaction<Database>,
    scan: Scan,
    { unread, standing, uncovered }: ScanExtras = NO_EXTRAS,
  ) =>
    applyRun(
      tx,
      {
        ...scan,
        kind: "scan",
        covered: { assets: scan.assets, rules: scan.rules },
        unread,
        standing,
        uncovered,
      },
      moveRules[scan.module],
    );

  const reconcile = async (value: Scan, extras: ScanExtras = NO_EXTRAS) => {
    const scan = Scan.parse(value);
    return withTeam(scan.team, (tx) => applyScan(tx, scan, extras));
  };

  /**
   * The named call `call`: the person first (an agent throws before anything is read), then the input against the
   * call's schema in DECISION_INPUT, then the decision itself.
   */
  const decision =
    <C extends DecisionCall>(call: C): DecisionMethod<C> =>
    async (team, id, { actor, ...input }) => {
      const person = personOf(actor);
      const checked = { call, ...DECISION_INPUT[call].parse(input) } as Decision;
      return withTeam(team, (tx) => applyDecision(tx, team, id, person, checked));
    };

  return {
    reconcile: (scan) => reconcile(scan),

    accept: decision("accept"),
    markFalsePositive: decision("markFalsePositive"),
    confirmFix: decision("confirmFix"),
    markMoved: decision("markMoved"),
    reopen: decision("reopen"),

    async propose(team, findingId, { requester, ...body }) {
      const who = Actor.parse(requester);
      const checked = ProposeBody.parse(body);
      return withTeam(team, (tx) => applyPropose(tx, team, findingId, who, checked));
    },

    async approveProposal(team, proposalId, { actor }) {
      const person = personOf(actor);
      return withTeam(team, (tx) => applyApprove(tx, team, proposalId, person));
    },

    async rejectProposal(team, proposalId, { actor, ...input }) {
      const person = personOf(actor);
      const checked = ReasonBody.parse(input);
      return withTeam(team, (tx) => applyReject(tx, team, proposalId, person, checked.reason));
    },

    pendingProposals(team) {
      return withTeam(team, (tx) => listPending(tx, team));
    },

    expireAcceptances(team, now, limits) {
      return withTeam(team, (tx) => applyExpiry(tx, team, now, limits));
    },

    async report(value) {
      const run = SpotRun.parse(value);
      return withTeam(run.team, (tx) =>
        applyRun(tx, { ...run, kind: "spot_run" }, moveRules[run.module]),
      );
    },

    async scan(coverage, work) {
      const { scan, ...extras } = await recordScan(coverage, work);
      return reconcile(scan, extras);
    },

    async scanLocked(coverage, work, limits) {
      return withTeam(coverage.team, async (tx) => {
        if (limits !== undefined) await setTransactionLimits(tx, limits);
        await lockTeamFindings(tx, coverage.team);
        const { scan, ...extras } = await recordScan(coverage, (recorder) => work(recorder, tx));
        return applyScan(tx, Scan.parse(scan), extras);
      });
    },

    acceptStanding(team, work) {
      return withTeam(team, async (tx) => {
        await lockTeamFindings(tx, team);
        const result = await work(tx);
        if (result.standing !== undefined) await applyStanding(tx, team, result.standing);
        return result;
      });
    },

    deviceChange(team, work) {
      return withTeam(team, (tx) => deviceChangeIn(tx, team, work));
    },

    deviceChangeIn,

    list(team) {
      return withTeam(team, async (tx) =>
        (await tx.selectFrom("findings").selectAll().orderBy("id").execute()).map(fromRow),
      );
    },

    byIds(team, ids) {
      if (ids.length === 0) return Promise.resolve([]);
      return withTeam(team, async (tx) =>
        (
          await tx
            .selectFrom("findings")
            .selectAll()
            .where("id", "in", [...ids])
            .orderBy("id")
            .execute()
        ).map(fromRow),
      );
    },

    assetRefs(team, { module, kind, statuses }) {
      if (statuses.length === 0) return Promise.resolve([]);
      return withTeam(team, async (tx) =>
        (
          await tx
            .selectFrom("findings")
            .select("asset_ref")
            .distinct()
            .where("module", "=", module)
            .where("asset_kind", "=", kind)
            .where("status", "in", statuses)
            .orderBy("asset_ref")
            .execute()
        ).map((row) => row.asset_ref),
      );
    },

    listByRules(team, { rules, statuses }) {
      if (rules.length === 0 || statuses.length === 0) return Promise.resolve([]);
      return withTeam(team, async (tx) =>
        (
          await tx
            .selectFrom("findings")
            .selectAll()
            .where("rule_id", "in", rules)
            .where("status", "in", statuses)
            .orderBy("id")
            .execute()
        ).map(fromRow),
      );
    },

    coverageSince(team, { rules, since }) {
      if (rules.length === 0) return Promise.resolve([]);
      return withTeam(team, async (tx) => {
        const rows = await tx
          .selectFrom("scan_coverage as c")
          .innerJoin("scans as s", (join) =>
            join.onRef("s.team_id", "=", "c.team_id").onRef("s.id", "=", "c.scan_id"),
          )
          .select(["c.rule_id", "c.asset_kind", "c.asset_ref"])
          .select((eb) => eb.fn.max("s.started_at").as("last_covered_at"))
          .where("s.kind", "=", "scan")
          .where("s.started_at", ">=", since)
          .where("c.rule_id", "in", rules)
          .groupBy(["c.rule_id", "c.asset_kind", "c.asset_ref"])
          .orderBy("c.rule_id")
          .orderBy("c.asset_kind")
          .orderBy("c.asset_ref")
          .execute();
        return rows.map((row) => ({
          rule_id: row.rule_id,
          asset: { kind: row.asset_kind, ref: row.asset_ref },
          last_covered_at: isoDateTime(row.last_covered_at),
        }));
      });
    },

    lastSpotRunAt(team, { module, since }) {
      return withTeam(team, async (tx) => {
        const row = await tx
          .selectFrom("scans")
          .select((eb) => eb.fn.max("started_at").as("last"))
          .where("kind", "=", "spot_run")
          .where("module", "=", module)
          .where("started_at", ">=", since)
          .executeTakeFirstOrThrow();
        return row.last === null ? null : isoDateTime(row.last);
      });
    },

    lastScanCoverage(team, module) {
      return withTeam(team, async (tx) => {
        const scan = await tx
          .selectFrom("scans")
          .select(["id", "started_at"])
          .where("kind", "=", "scan")
          .where("module", "=", module)
          // Never a Device report's Scan, however recent (#1316): one with no queued row that covered Devices only. A
          // queued Scan, or one that covered a Repo too (the demo seed's), is kept.
          .where(({ and, exists, not, selectFrom }) => {
            const coverage = () =>
              selectFrom("scan_coverage as c")
                .select("c.scan_id")
                .whereRef("c.team_id", "=", "scans.team_id")
                .whereRef("c.scan_id", "=", "scans.id");
            return not(
              and([
                not(
                  exists(
                    selectFrom("scan_requests as r")
                      .select("r.id")
                      .whereRef("r.team_id", "=", "scans.team_id")
                      .whereRef("r.id", "=", "scans.id"),
                  ),
                ),
                exists(coverage().where("c.asset_kind", "=", "device")),
                not(exists(coverage().where("c.asset_kind", "<>", "device"))),
              ]),
            );
          })
          .orderBy("started_at", "desc")
          .orderBy("applied_at", "desc")
          .orderBy("id", "desc")
          .limit(1)
          .executeTakeFirst();
        if (scan === undefined) return null;
        const request = await tx
          .selectFrom("scan_requests")
          .select(["assets", "rules"])
          .where("id", "=", scan.id)
          .where("module", "=", module)
          .executeTakeFirst();
        const covered = await tx
          .selectFrom("scan_coverage")
          .select(["rule_id", "asset_kind", "asset_ref"])
          .where("scan_id", "=", scan.id)
          .orderBy("rule_id")
          .orderBy("asset_kind")
          .orderBy("asset_ref")
          .execute();
        // Whether the Scan covered the Finding's Rule and Asset pair.
        const pairCovered = (eb: ExpressionBuilder<FindingsAsF, "f">) =>
          eb.exists(
            eb
              .selectFrom("scan_coverage as c")
              .select("c.scan_id")
              .whereRef("c.team_id", "=", "f.team_id")
              .where("c.scan_id", "=", scan.id)
              .whereRef("c.asset_kind", "=", "f.asset_kind")
              .whereRef("c.asset_ref", "=", "f.asset_ref")
              .whereRef("c.rule_id", "=", "f.rule_id"),
          );
        // A later Spot run that sees a Finding again overwrites `last_seen_scan`, so the Scan's sighting is read from
        // what else is stored (#1287): see `LastScanCoverage.found`.
        const found = await tx
          .selectFrom("findings as f")
          .select(["f.rule_id", "f.asset_kind", "f.asset_ref"])
          .distinct()
          .where("f.module", "=", module)
          .where((eb) =>
            eb.or([
              eb("f.last_seen_scan", "=", scan.id),
              eb("f.first_seen_scan", "=", scan.id),
              eb.and([
                // False positive too (#1298): marking one doesn't undo what the Scan saw.
                eb("f.status", "in", ["open", "accepted", "false_positive"]),
                pairCovered(eb),
                // A `first_seen_scan` with no `scans` row is treated as started no later than the Scan, as reconcile's
                // `runsStartedAfter` treats it.
                eb.not(
                  eb.exists(
                    eb
                      .selectFrom("scans as opener")
                      .select("opener.id")
                      .whereRef("opener.team_id", "=", "f.team_id")
                      .whereRef("opener.id", "=", "f.first_seen_scan")
                      .where("opener.started_at", ">", scan.started_at),
                  ),
                ),
                eb.exists(
                  eb
                    .selectFrom("scans as later")
                    .select("later.id")
                    .whereRef("later.team_id", "=", "f.team_id")
                    .whereRef("later.id", "=", "f.last_seen_scan")
                    .where("later.kind", "=", "spot_run")
                    .where("later.module", "=", module)
                    .where("later.started_at", ">", scan.started_at),
                ),
                // It wasn't Fixed as the Scan left it: its newest history row written before the Scan was applied,
                // or by the Scan itself, isn't `fixed`. A Finding Fixed earlier, which the Scan didn't see, and a
                // later Spot run reopened isn't the Scan's sighting. A run the Scan's transaction waited on for the
                // Team's lock writes after `applied_at` (when that transaction began), so its rows read as later.
                eb(
                  eb
                    .selectFrom("finding_history as h")
                    .select("h.status_after")
                    .whereRef("h.team_id", "=", "f.team_id")
                    .whereRef("h.finding_id", "=", "f.id")
                    .where((h) =>
                      h.or([
                        // Read in SQL, not from `scan.applied_at`: a JS Date drops its microseconds.
                        h(
                          "h.at",
                          "<=",
                          h
                            .selectFrom("scans as s")
                            .select("s.applied_at")
                            .whereRef("s.team_id", "=", "f.team_id")
                            .where("s.id", "=", scan.id),
                        ),
                        h.and([h("h.actor_kind", "=", "scan"), h("h.actor_id", "=", scan.id)]),
                      ]),
                    )
                    .orderBy("h.id", "desc")
                    .limit(1),
                  "is distinct from",
                  "fixed",
                ),
              ]),
            ]),
          )
          .orderBy("f.rule_id")
          .orderBy("f.asset_kind")
          .orderBy("f.asset_ref")
          .execute();
        // A covered pair's Open or Accepted Finding the Scan didn't see would be Fixed now, unless the Scan left it.
        const kept = await tx
          .selectFrom("findings as f")
          .select(["f.rule_id", "f.asset_kind", "f.asset_ref"])
          .distinct()
          .where("f.module", "=", module)
          .where("f.status", "in", ["open", "accepted"])
          .where("f.last_seen_scan", "<>", scan.id)
          .where(pairCovered)
          .orderBy("f.rule_id")
          .orderBy("f.asset_kind")
          .orderBy("f.asset_ref")
          .execute();
        const pairKey = (row: { rule_id: string; asset_kind: AssetKind; asset_ref: string }) =>
          `${row.rule_id} ${row.asset_kind} ${row.asset_ref}`;
        const foundKeys = new Set(found.map(pairKey));
        const pair = (row: { rule_id: string; asset_kind: AssetKind; asset_ref: string }) => ({
          rule_id: row.rule_id,
          asset: { kind: row.asset_kind, ref: row.asset_ref },
        });
        return {
          id: scan.id,
          started_at: isoDateTime(scan.started_at),
          queued: request === undefined ? null : { assets: request.assets, rules: request.rules },
          covered: covered.map(pair),
          found: found.map(pair),
          kept: kept.filter((row) => !foundKeys.has(pairKey(row))).map(pair),
        };
      });
    },

    overview(team, days) {
      return withTeam(team, (tx) => readOverview(tx, team, days));
    },

    history(team, findingId) {
      return withTeam(team, async (tx) => {
        if (!(await loadFinding(tx, team, findingId))) throw new FindingNotFound(findingId);
        const rows = await tx
          .selectFrom("finding_history as h")
          .leftJoin("proposals as p", (join) =>
            join.onRef("p.team_id", "=", "h.team_id").onRef("p.id", "=", "h.proposal_id"),
          )
          .selectAll("h")
          .select(["p.requested_by_kind", "p.requested_by_id"])
          .where("h.finding_id", "=", findingId)
          .orderBy("h.id")
          .execute();
        return rows.map((row) => ({
          at: isoDateTime(row.at),
          status_before: row.status_before,
          status_after: row.status_after,
          severity_before: row.severity_before,
          severity_after: row.severity_after,
          cause: { kind: row.actor_kind, id: row.actor_id },
          reason: row.reason,
          proposal:
            row.proposal_id === null
              ? null
              : {
                  id: row.proposal_id,
                  requested_by: { kind: row.requested_by_kind!, id: row.requested_by_id! },
                },
        }));
      });
    },
  };
}
