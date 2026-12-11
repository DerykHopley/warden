// A Scan someone starts (ADR 0009), as the API takes and answers it: queued under the session's Team, then run by the
// Scan Job, which moves its state. The Team and who asked come from the session, never the body, and aren't answered.
import { z } from "zod";
import { storable } from "./decisions.ts";
import { Asset, assetKey, DateTime, Id, Module, RuleId } from "./finding.ts";

/** Where a queued Scan is: waiting for the Job, being run by it, or ended either way. */
export const ScanState = z.enum(["queued", "running", "done", "failed"]);
export type ScanState = z.infer<typeof ScanState>;

/** The most Assets one start may name. */
export const MAX_SCAN_ASSETS = 100;

/**
 * An Asset as a body names it: Postgres reads and stores its ref, so it holds no NUL either (#304). Finding v1's own
 * `Asset` is left as it is, so the published format doesn't change.
 */
const StorableAsset = Asset.unwrap()
  .extend({ ref: storable(Asset.unwrap().shape.ref) })
  .readonly();

/**
 * `POST /api/scans`: the module and the Assets to scan, 1 to 100, each listed once, never an Agent session (as `Scan`
 * refuses). The Rules are the module's scanner's, so the body doesn't name them.
 */
export const StartScanBody = z
  .strictObject({
    module: Module,
    assets: z.array(StorableAsset).min(1).max(MAX_SCAN_ASSETS),
  })
  .superRefine((body, ctx) => {
    const seen = new Map<string, number>();
    body.assets.forEach((asset, i) => {
      if (asset.kind === "agent_session") {
        ctx.addIssue({
          code: "custom",
          path: ["assets", i],
          message: "an Agent session is never rescanned: only a Spot run reports on one",
        });
      }
      const earlier = seen.get(assetKey(asset));
      if (earlier !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["assets", i],
          message: `the same Asset as assets[${earlier}]: each is listed once`,
        });
      } else {
        seen.set(assetKey(asset), i);
      }
    });
  });
export type StartScanBody = z.infer<typeof StartScanBody>;

/**
 * How the Scan Job left a Repo it was handed (#1275): `read` in full, `partial` (it stopped part way), `skipped` (never
 * read, so its 0 found isn't clean), or `dropped` (the Team no longer held it).
 */
export const DoneAssetOutcome = z.enum(["read", "partial", "skipped", "dropped"]);
export type DoneAssetOutcome = z.infer<typeof DoneAssetOutcome>;

/** A Repo Asset: the only kind a Scan's progress names, as the Scan Job reads Repos. */
export const ProgressRepo = Asset.unwrap()
  .extend({ kind: z.literal("repo") })
  .readonly();
export type ProgressRepo = z.infer<typeof ProgressRepo>;

/** One Repo the Scan Job is done with: its outcome, and how many problems the Scan saw on it as it read. */
export const DoneAsset = z.strictObject({
  asset: ProgressRepo,
  outcome: DoneAssetOutcome,
  found: z.number().int().nonnegative(),
});
export type DoneAsset = z.infer<typeof DoneAsset>;

/**
 * How far the Scan Job has got (#1275): the Repo it's reading now, or null, and each Repo it's done with, in the order
 * it finished them. Repo refs and counts only, never code or paths. A queued Scan has none.
 */
export const ScanProgress = z.strictObject({
  current: ProgressRepo.nullable(),
  done: z.array(DoneAsset),
});
export type ScanProgress = z.infer<typeof ScanProgress>;

/** `POST /api/scans` (202) and `GET /api/scans/:id`: one queued Scan and where it is. Each time is null until reached. */
export const ScanBody = z.strictObject({
  id: Id,
  module: Module,
  state: ScanState,
  assets: z.array(Asset),
  rules: z.array(RuleId),
  queued_at: DateTime,
  /**
   * When the Job's latest attempt moved it to running: a retry or a rerun sets it afresh, and the running limit counts
   * from it (#1307). The start its Findings were reconciled under isn't this: the server keeps that in its record of
   * applied runs (ADR 0009), so a retry still reconciles under it.
   */
  started_at: DateTime.nullable(),
  /** When it was last done or failed. */
  ended_at: DateTime.nullable(),
  /** How far its Job has got, Repo by Repo: reset when it starts running, its current Repo cleared when it ends. */
  progress: ScanProgress,
});
export type ScanBody = z.infer<typeof ScanBody>;
