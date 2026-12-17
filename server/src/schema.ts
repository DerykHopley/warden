// The Kysely table types for what the migrations in server/migrations make. Every table here but the CVE snapshot's
// and Feedback's (last, and named in `NOT_TEAM_DATA`) is Team-owned and kept apart by row-level security (ADR 0006);
// `findUnprotectedTables` checks that on the real schema. The enum columns
// carry the contracts' types, which the migrations' check constraints match.
import type { ColumnType, Generated, JSONColumnType } from "kysely";
import type {
  Actor,
  Asset,
  AssetKind,
  CatalogueId,
  Control,
  DoneAsset,
  Evidence,
  HistoryCauseKind,
  Location,
  Module,
  ProposalDecision,
  ProposalState,
  ReviewedVerdict,
  ReviewOutcome,
  Role,
  ScanState,
  Severity,
  Status,
  Usage,
  Verdict,
} from "@warden/contracts";

/** A jsonb column written as a JSON string and read back parsed. */
type Json<T extends object> = JSONColumnType<T, string, string>;

/** What kind of run a Scan row records: a Scan or a Spot run. */
export type RunKind = Exclude<HistoryCauseKind, "person" | "job">;

/** Who caused a Finding's history row: the contracts' list, which 0006_proposals's check matches. */
export type HistoryActorKind = HistoryCauseKind;

/** What a write-grant row records: the write app granted on an installation, or the grant gone (slice 2 writes it). */
export type WriteGrantEvent = "granted" | "revoked";

/**
 * How a Role history row came about: the Team's first visit, an invited person's first visit, a Role change, or the
 * person leaving the Team's Clerk Organization (`role_after` null).
 */
export type RoleChange = "created_team" | "joined" | "changed" | "left";

/**
 * What made a paid model call, as 0028_spending_ledger_chat's check lists it: the Judge, and Ask Warden (spec #1072).
 */
export type SpendingPath = "judge" | "chat";

/**
 * Where a ledger row's cost came from: the provider's answer, the assumed cost of a call it didn't price, or (on a
 * correction only) nothing, as the provider refused the call unbilled.
 */
export type CostBasis = "stated" | "assumed" | "unbilled";

export interface Database {
  /** One row per Team, keyed by its Clerk Organization id; every later Team-owned table points at it. */
  teams: {
    id: string;
    created_at: Generated<Date>;
  };

  /** Each person's Role in the Team, by Clerk user id (0004_team_members). Written only by the members module. */
  team_members: {
    team_id: string;
    user_id: string;
    role: Role;
    joined_at: Generated<Date>;
  };

  /** Append-only: one row per Role change. A trigger refuses update, delete, truncate. */
  role_history: {
    team_id: string;
    id: Generated<string>;
    user_id: string;
    role_before: Role | null;
    /** Null exactly when `change` is `left`. */
    role_after: Role | null;
    change: RoleChange;
    actor_id: string;
    at: Generated<Date>;
  };

  /**
   * One person's link to their pseudonym in the Team (0024_pseudonym_links), never the user name it came from. Deleted
   * with their `team_members` row. Written only by the members module.
   */
  pseudonym_links: {
    team_id: string;
    user_id: string;
    /** 64 lower-case hex digits, as `agent_sessions.developer`. */
    pseudonym: string;
    linked_at: Generated<Date>;
    /** Who made the link: a Clerk user id, the person themselves for now. */
    linked_by: string;
    /** Made at `guard-local login` (0035_verified_links), not typed on Me. Links stored before 0035 read false. */
    verified: Generated<boolean>;
  };

  /**
   * A person's pending claim (0035_verified_links): their login claimed a pseudonym another person in the Team holds,
   * so it waits for an Admin's confirm. One per person, the newest replacing the older. Deleted with their
   * `team_members` row. Written only by the members module.
   */
  pseudonym_link_claims: {
    team_id: string;
    /** The claimant: a Clerk user id. */
    user_id: string;
    /** 64 lower-case hex digits, as `pseudonym_links.pseudonym`. */
    pseudonym: string;
    claimed_at: Generated<Date>;
  };

  /**
   * One row for each login's claim on a pseudonym, and each Admin's confirm (0035_verified_links). Append-only, and
   * never the pseudonym, for the clear log's reason. Written only by the members module.
   */
  pseudonym_link_log: {
    team_id: string;
    id: Generated<string>;
    /** The claimant: a Clerk user id. */
    user_id: string;
    kind: "login_linked" | "login_pending" | "confirmed";
    /** Who held the pseudonym when it was claimed, or null when nobody did. */
    held_by: string | null;
    /** The claimant for a login, the Admin for a confirm. */
    actor_id: string;
    logged_at: Generated<Date>;
  };

  /**
   * One row each time an Admin clears a person's link (0026_pseudonym_link_clears). Append-only, and never the
   * pseudonym: the clear deletes the link, and a pseudonym kept here would keep it. Written only by the members module.
   */
  pseudonym_link_clears: {
    team_id: string;
    id: Generated<string>;
    /** The person whose link was cleared: a Clerk user id. */
    user_id: string;
    /** The Admin who cleared it: a Clerk user id. */
    cleared_by: string;
    cleared_at: Generated<Date>;
  };

  /**
   * One person's first day in the Team (0025_first_days): whether they still land on Me, when they hid its first-day
   * section, and when they first saw the Findings and skipped inviting (0041). Deleted with their `team_members` row.
   * Written only by the members module.
   */
  first_days: {
    team_id: string;
    user_id: string;
    lands_on_me: boolean;
    dismissed_at: Date | null;
    /**
     * Where an Admin's first-day chat had got to (0027_first_day_place), or null with none. No longer read or written
     * since the chat went (spec #1275): kept, with what it holds, as removing it would need a migration.
     */
    place: ColumnType<unknown, string | null | undefined, string | null>;
    /** When they first opened the Findings page after the Team had a Scan (0041_first_day_per_person), or null. */
    findings_seen_at: Date | null;
    /** When this Admin chose "It's just me for now" on the invite step (0041_first_day_per_person), or null. */
    invite_skipped_at: Date | null;
  };

  /**
   * One row per Ask Warden conversation (0029_chat_conversations): whose it is, when it started (the person's latest
   * has the newest start), and when its newest turn was stored. Written only by the chat module's checkpointer and
   * daily step.
   */
  chat_conversations: {
    team_id: string;
    id: string;
    user_id: string;
    started_at: Generated<Date>;
    last_message_at: Generated<Date>;
  };

  /** A conversation's newest LangGraph checkpoint, serialised (0029_chat_conversations); deleted with it. */
  chat_checkpoints: {
    team_id: string;
    conversation_id: string;
    checkpoint_id: string;
    parent_checkpoint_id: string | null;
    type: string;
    checkpoint: Buffer;
    metadata: Buffer;
  };

  /** The pending writes of a conversation's newest checkpoint (0029_chat_conversations); deleted with it. */
  chat_checkpoint_writes: {
    team_id: string;
    conversation_id: string;
    checkpoint_id: string;
    task_id: string;
    idx: number;
    channel: string;
    type: string;
    value: Buffer;
    task_path: Generated<string>;
  };

  /** One row per Finding, every Finding v1 field (0003_findings). Written only by the Findings module. */
  findings: {
    team_id: string;
    id: string;
    asset_kind: AssetKind;
    asset_ref: string;
    module: Module;
    rule_id: string;
    fingerprint: string;
    location: Json<Location>;
    severity: Severity;
    title: string;
    evidence: Json<Evidence>;
    control: JSONColumnType<Control | null, string | null, string | null>;
    status: Status;
    unconfirmed_fix: JSONColumnType<{ candidates: string[] } | null, string | null, string | null>;
    accepted_reason: string | null;
    accepted_until: ColumnType<Date | null, string | null, string | null>;
    first_seen_scan: string;
    last_seen_scan: string;
    moved_to: string | null;
  };

  /** Every Scan and Spot run reconciled, by id, so a retried one changes nothing. */
  scans: {
    team_id: string;
    id: string;
    kind: RunKind;
    module: Module;
    started_at: ColumnType<Date, string, string>;
    applied_at: Generated<Date>;
  };

  /** The Asset and Rule pairs each Scan covered; a Spot run has none. */
  scan_coverage: {
    team_id: string;
    scan_id: string;
    asset_kind: AssetKind;
    asset_ref: string;
    rule_id: string;
  };

  /** Append-only: one row per opening, Status change or Severity change. A trigger refuses update, delete, truncate. */
  finding_history: {
    team_id: string;
    id: Generated<string>;
    finding_id: string;
    at: Generated<Date>;
    status_before: Status | null;
    status_after: Status;
    severity_before: Severity | null;
    severity_after: Severity;
    actor_kind: HistoryActorKind;
    actor_id: string;
    reason: string;
    /** The Proposal a person's decision approved; null on every other row (0006_proposals). */
    proposal_id: ColumnType<string | null, string | null | undefined, never>;
    /**
     * The Standing acceptance a person's row came from: the Admin who set it is the row's Actor. Null on every other
     * row (0034_standing_acceptances).
     */
    standing_acceptance_id: ColumnType<string | null, string | null | undefined, never>;
  };

  /**
   * A decision an agent or a Member suggests (0006_proposals). Decided once, by a Lead, then kept: a trigger refuses
   * any other update, and every delete and truncate.
   */
  proposals: {
    team_id: string;
    id: string;
    finding_id: string;
    decision: ProposalDecision;
    reason: string;
    /** Set exactly on an accept. */
    accepted_until: ColumnType<Date | null, string | null, never>;
    requested_by_kind: Actor["kind"];
    requested_by_id: string;
    requested_at: Generated<Date>;
    state: Generated<ProposalState>;
    decided_by: string | null;
    decided_at: ColumnType<Date | null, never, Date>;
    decided_reason: string | null;
    /**
     * The earliest pending Proposal on the same Finding, on a later one stored before a Finding took one pending
     * Proposal at a time (0007_one_pending_proposal). Only that migration sets it; never in an answer.
     */
    duplicate_of: ColumnType<string | null, never, never>;
  };

  /**
   * A queued Scan (0010_scan_requests): what a Lead asked to scan and where its Scan Job is. Written only by the Scans
   * module. Each time is set by the database; a failed Scan stores no message. Its progress (0040_scan_progress): each
   * Repo the Scan Job is done with, in order, and the Repo it's reading now.
   */
  scan_requests: {
    team_id: string;
    id: string;
    module: Module;
    assets: Json<Asset[]>;
    rules: string[];
    state: ColumnType<ScanState, ScanState | undefined, ScanState>;
    requested_by: string;
    queued_at: ColumnType<Date, Date | undefined, never>;
    started_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
    ended_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
    progress_done: JSONColumnType<DoneAsset[], string | undefined, string>;
    progress_current: JSONColumnType<Asset | null, string | null | undefined, string | null>;
  };

  /**
   * A GitHub installation a Team linked (0011_repo_assets): one Team per installation id. Written only by the Guard
   * module's Repo Assets store. Ids are bigint, which pg reads back as a string.
   */
  github_installations: {
    team_id: string;
    installation_id: ColumnType<string, number, never>;
    linked_by: string;
    linked_at: ColumnType<Date, Date | undefined, Date>;
  };

  /**
   * The Team that holds a write-app installation (0015_github_write_grants): one row per installation, written on its
   * first grant and never changed, so an installation's grants belong to one Team. Ids are bigint, read back as strings.
   */
  github_write_installations: {
    installation_id: ColumnType<string, number, never>;
    team_id: ColumnType<string, string, never>;
  };

  /**
   * A Team's write grant, one row per event (0015_github_write_grants): a `granted` or `revoked` of the write app on
   * an installation, who caused it (a Clerk user id) and when. Append-only: rows are only ever inserted. Written only by
   * the Guard module's write-grants store; the newest row per installation says whether the grant holds.
   */
  github_write_grants: {
    team_id: string;
    id: Generated<string>;
    installation_id: ColumnType<string, number, never>;
    event: WriteGrantEvent;
    caused_by: string;
    at: Generated<Date>;
  };

  /**
   * A Fix PR opened for a Finding (0016_fix_prs): its URL, number and branch, who opened it (a Clerk user id) and when.
   * Append-only: rows are only ever inserted, one per PR. Written only by the Guard module's Fix PRs store; the newest
   * row per Finding is the one the store answers.
   */
  fix_prs: {
    team_id: string;
    id: Generated<string>;
    finding_id: string;
    url: string;
    number: number;
    branch: string;
    opened_by: string;
    at: Generated<Date>;
  };

  /**
   * One paid model call made for the Team (0021_spending_ledger), or a correction to one (`corrects` set): its spending
   * path, model, tokens (null when the answer stated none) and cost in US dollars, stated by the provider or assumed,
   * a correction's being the difference from its reservation. Append-only. Written only by the shared spending store
   * (spending.ts). The cost is `numeric`, read back as a string, and so is the bigint `corrects`.
   */
  spending_ledger: {
    team_id: string;
    id: Generated<string>;
    at: Generated<Date>;
    path: SpendingPath;
    model: string;
    input_tokens: number | null;
    output_tokens: number | null;
    cost_usd: ColumnType<string, number, never>;
    cost_basis: CostBasis;
    corrects: ColumnType<string | null, string | null | undefined, never>;
    /**
     * The person the call is charged to (0043_total_spending_limit, #1710): a Clerk user id, or null for a row
     * charged to nobody (one the last release wrote, or a call no person could be found for).
     */
    person_id: ColumnType<string | null, string | null | undefined, never>;
  };

  /**
   * A person's Total spending (0043_total_spending_limit, #1710): the sum of every ledger row charged to them, across
   * every Team. Under no row-level security; read and written only by the shared spending store (spending.ts), in the
   * transaction that writes each row, and deleted when the person deletes their account (0045_delete_account, #1725).
   * The sum is `numeric`, read back as a string.
   */
  person_spending: {
    user_id: string;
    spent_usd: ColumnType<string, number | undefined, string>;
  };

  /**
   * A Catalogue a Team has set on or off (0017_team_catalogues), who set it (an Admin's Clerk user id) and when: one
   * row per Team and Catalogue, replaced on each change. No row: off. Written only by the Vouch module's Team
   * Catalogues store.
   */
  team_catalogues: {
    team_id: string;
    catalogue: CatalogueId;
    turned_on: boolean;
    set_by: string;
    set_at: Generated<Date>;
  };

  /**
   * A review of a judged Control's Verdict (0018_control_reviews): the Verdict the server worked out when it was
   * written, a confirm or an override, the reviewed Verdict, the reason (required on an override), who reviewed (a
   * Clerk user id) and when. Append-only: rows are only ever inserted. Written only by the Vouch module's Control
   * Reviews store; a Control's newest row is its review. Ids are bigint, read back as strings.
   */
  control_reviews: {
    team_id: string;
    id: Generated<string>;
    catalogue: CatalogueId;
    control_ref: string;
    worked_out_verdict: Verdict;
    outcome: ReviewOutcome;
    verdict: ReviewedVerdict;
    reason: string | null;
    reviewed_by: string;
    reviewed_at: Generated<Date>;
  };

  /**
   * A repo an installation lists, as one of the Team's Repo Assets (0011_repo_assets): one row per installation that
   * lists it, keyed by (team_id, installation_id, ref) since 0012_repo_assets_per_installation.
   */
  repo_assets: {
    team_id: string;
    ref: string;
    github_id: ColumnType<string, number, number>;
    installation_id: ColumnType<string, number, number>;
    listed_at: ColumnType<Date, Date | undefined, Date>;
  };

  /** What a Team ships (0008_products): written and read only by the Patch module. A name is unique in a Team, any case. */
  products: {
    team_id: string;
    id: string;
    name: string;
    repo_urls: string[];
    created_at: Generated<Date>;
  };

  /** One row per framework a Product uses (0008_products); deleting the Product deletes them. */
  product_dependencies: {
    team_id: string;
    product_id: string;
    framework: string;
    version: string | null;
    usage: Usage;
    internet_facing: boolean;
  };

  // Patch's CVE snapshot (0009_cve_reference): public reference data, the same for every Team, so not Team-owned and
  // under no row-level security. The app only reads them; the loader (cve-snapshot.ts) writes them as warden_migrate.

  /** The snapshot loaded now: one row. */
  cve_snapshot: {
    only_row: boolean;
    as_of: Date;
    digest: string;
    loaded_at: Date;
  };

  /** Each source's manifest entry: its licence and attribution. */
  cve_sources: {
    id: string;
    name: string;
    licence: string;
    attribution: string;
    notice: string | null;
    url: string;
    retrieved: Date;
    as_of: Date | null;
    count: number;
  };

  /** NVD's CVEs for Patch's frameworks; `product` is a framework id. NVD's severity as given, NONE and null included. */
  cves: {
    id: string;
    product: string;
    product_source: "text" | "cpe";
    published: Date;
    severity: string | null;
    cvss: number | null;
    cwes: string[];
    description: string;
    url: string;
  };

  /** CISA's Known Exploited Vulnerabilities entries for those CVEs. */
  cve_kev: {
    cve_id: string;
    name: string;
    date_added: Date;
    due_date: Date;
    ransomware_use: string;
    required_action: string;
  };

  /** FIRST's EPSS score and percentile for each CVE. */
  cve_epss: {
    cve_id: string;
    score: number;
    percentile: number;
    date: Date;
  };

  /** OSV's entries, one row each; `position` keeps OSV's order, and `ranges` is OSV's list as stored. */
  cve_osv: {
    position: number;
    cve_id: string;
    product: string;
    ecosystem: string;
    package: string;
    advisory: string;
    ranges: { introduced: string | null; fixed: string | null; last_affected: string | null }[];
    fixed: string[];
  };

  /**
   * A piece of Feedback (0042_feedback, #1712): its sender's, not a Team's, so under no row-level security. Read and
   * written only by server/src/feedback.ts: sent, listed and deleted, and unlinked from its sender when they delete
   * their account (0045_delete_account, #1725), its words kept.
   */
  feedback: {
    id: string;
    /** The sender's Clerk user id; null once they deleted their account. */
    user_id: ColumnType<string | null, string, null>;
    text: string;
    /** The dashboard path it was sent from. */
    page: string;
    /** "You can contact me about this": only then does an Operator see the sender's email. */
    contact_ok: boolean;
    sent_at: Generated<Date>;
  };
}
