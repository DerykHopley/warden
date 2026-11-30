// A Team's Repo Assets (Guard spec, stories 1 and 15): the GitHub installations an Admin linked and the repos each
// lists, named by GitHub's `html_url`. A Guard Scan names only these. Every call runs inside `withTeam`, so row-level
// security keeps each Team to its own rows (ADR 0006); only an installation's id is unique across Teams (threat G6).
import { sql, type Selectable } from "kysely";
import { assetKey, type Asset } from "@warden/contracts";
import { isPgError } from "../../database.ts";
import type { AssetCheck } from "../../scans.ts";
import type { Database } from "../../schema.ts";
import type { WithTeam } from "../../with-team.ts";

/** The constraint 0011_repo_assets puts on an installation's id across every Team. */
const ONE_TEAM = "github_installations_one_team";

/** A link of an installation another Team already linked: nothing was written, and that Team's rows are unchanged. */
export class InstallationLinkedElsewhere extends Error {
  override name = "InstallationLinkedElsewhere";
  constructor(installationId: number) {
    super(`GitHub installation ${installationId} is linked to another Team`);
  }
}

/** One of a Team's Repo Assets: its ref (GitHub's URL for it), GitHub's repo id, its installation and when listed. */
export type RepoAsset = { ref: string; githubId: number; installationId: number; listedAt: Date };

/** One of a Team's linked installations: its id, and when an Admin last linked it (#413). */
export type LinkedInstallation = { installationId: number; linkedAt: Date };

export interface RepoAssets {
  /**
   * Records the installation under the Team (a relink by the same Team updates who and when) and replaces that
   * installation's Repo Assets with `repos`, in one transaction, and answers the installation's Repo Assets as written.
   * Throws InstallationLinkedElsewhere, writing nothing, for an installation another Team linked.
   */
  link(
    team: string,
    input: { installationId: number; linkedBy: string; repos: { ref: string; githubId: number }[] },
  ): Promise<RepoAsset[]>;
  /**
   * The Team's Repo Assets, by ref: a repo several installations list once, under the one that listed it latest (ties:
   * the larger installation id).
   */
  list(team: string): Promise<RepoAsset[]>;
  /** The Team's linked installations, by id, each with when it was last linked. */
  installations(team: string): Promise<LinkedInstallation[]>;
  /**
   * The Assets in `assets` that aren't the Team's Repo Assets, in the order given: matched on `ref` exactly, and any
   * Asset not of kind `repo` counts as outside.
   */
  outside(team: string, assets: readonly Asset[]): Promise<Asset[]>;
}

/** A `repo_assets` row as the store answers it; pg reads its bigint ids back as strings. */
const repoAsset = (row: Selectable<Database["repo_assets"]>): RepoAsset => ({
  ref: row.ref,
  githubId: Number(row.github_id),
  installationId: Number(row.installation_id),
  listedAt: row.listed_at,
});

export function createRepoAssets({ withTeam }: { withTeam: WithTeam }): RepoAssets {
  return {
    link(team, { installationId, linkedBy, repos }) {
      return withTeam(team, async (tx) => {
        try {
          await tx
            .insertInto("github_installations")
            .values({ team_id: team, installation_id: installationId, linked_by: linkedBy })
            .onConflict((conflict) =>
              conflict
                .columns(["team_id", "installation_id"])
                .doUpdateSet({ linked_by: linkedBy, linked_at: sql<Date>`now()` }),
            )
            .execute();
        } catch (error) {
          // Another Team's row, which row-level security hides, holds the id: the transaction rolls back.
          if (isPgError(error, "23505") && error.constraint === ONE_TEAM) {
            throw new InstallationLinkedElsewhere(installationId);
          }
          throw error;
        }
        await tx
          .deleteFrom("repo_assets")
          .where("installation_id", "=", String(installationId))
          .execute();
        if (repos.length === 0) return [];
        // GitHub's paged list can name a repo twice, and the key holds one row per installation and ref.
        const unique = new Map(repos.map((repo) => [repo.ref, repo])).values();
        // Another of the Team's installations listing the same repo keeps its own row (0012).
        const rows = await tx
          .insertInto("repo_assets")
          .values(
            Array.from(unique, ({ ref, githubId }) => ({
              team_id: team,
              ref,
              github_id: githubId,
              installation_id: installationId,
            })),
          )
          .returningAll()
          .execute();
        return rows.map(repoAsset);
      });
    },

    list(team) {
      return withTeam(team, async (tx) => {
        // One row per installation listing a repo (0012): each ref once, under the installation that listed it latest.
        const byRef = sql`ref collate "C"`;
        const rows = await tx
          .selectFrom("repo_assets")
          .selectAll()
          .distinctOn(byRef)
          .orderBy(byRef)
          .orderBy("listed_at", "desc")
          .orderBy("installation_id", "desc")
          .execute();
        return rows.map(repoAsset);
      });
    },

    installations(team) {
      return withTeam(team, async (tx) => {
        const rows = await tx
          .selectFrom("github_installations")
          .select(["installation_id", "linked_at"])
          .orderBy("installation_id")
          .execute();
        return rows.map((row) => ({
          installationId: Number(row.installation_id),
          linkedAt: row.linked_at,
        }));
      });
    },

    async outside(team, assets) {
      const refs = assets.filter((asset) => asset.kind === "repo").map((asset) => asset.ref);
      if (refs.length === 0) return [...assets];
      const held = await withTeam(team, (tx) =>
        tx.selectFrom("repo_assets").select("ref").where("ref", "in", refs).execute(),
      );
      const heldRefs = new Set(held.map((row) => row.ref));
      return assets.filter((asset) => asset.kind !== "repo" || !heldRefs.has(asset.ref));
    },
  };
}

/**
 * Guard's AssetCheck: a Guard Scan names only the Team's Repo Assets. Its refusal names the first Asset outside by its
 * place, and a repo by its ref, but any other kind by its kind alone, since its ref may well be a Repo Asset's.
 */
export function guardAssetCheck({ outside }: Pick<RepoAssets, "outside">): AssetCheck {
  return async (team, assets) => {
    const [first] = await outside(team, assets);
    if (first === undefined) return undefined;
    const i = assets.findIndex((asset) => assetKey(asset) === assetKey(first));
    return first.kind === "repo"
      ? `assets[${i}]: ${first.ref} isn't one of your Team's repos`
      : `a Guard Scan names only Repo Assets: assets[${i}] is a ${first.kind}`;
  };
}
