// Guard's scanner (Guard spec, stories 3, 4 and 15): reads each of a Scan's repos through the RepoReader and reports
// what the Default Pack's Rules find in its files. A repo it can't read fails the whole Scan, so nothing is reconciled:
// a partial Scan would mark the unread repo's Findings Fixed. A repo too large to read (RepoTooLarge, #1268) is the
// exception: the Scan skips it, dropping what it saw there, so its Findings stay as they are and the other repos are
// reconciled; with every repo too large, the Scan fails. A file whose path a Finding's Location can't hold (too
// long, a `\`, a drive letter) is skipped rather than failing the Scan. A file the reader couldn't read as text (too
// large, binary, not UTF-8) is reported unread, so its Findings stay as they are, though its path still counts for the
// other-AI-tool Rule, which reads paths only. The whole-repo Rules answer once a
// repo's files are all read; with a root settings file unread, their Findings stay as they are too. The log gets counts
// only, never a path, a file's text or a match.
import { assetKey, Location, type Observation } from "@warden/contracts";
import type { Logger } from "../../log.ts";
import type { Scanner } from "../../scans.ts";
import { agentConfigCheck, WHOLE_REPO_PATH } from "./agent-config.ts";
import { aiToolCheck } from "./ai-tools.ts";
import { DEFAULT_PACK_RULE_IDS } from "./default-pack.ts";
import { mcpServerObservations } from "./mcp-servers.ts";
import type { RepoAssets } from "./repo-assets.ts";
import type { RepoReader } from "./repo-reader.ts";
import { secretObservations } from "./secrets.ts";
import { RepoTooLarge } from "./tarball.ts";

/** What a Guard Scan throws with no RepoReader: the Job hasn't been given GitHub's settings. */
export const NO_READER = "GitHub isn't set up for the Scan Job";

export function guardScanner({
  repoAssets,
  reader,
  logger,
}: {
  repoAssets: Pick<RepoAssets, "list" | "outside">;
  /** None where nothing is scanned (the server reads only the Rules), or where GitHub isn't set up: a Scan fails. */
  reader?: RepoReader;
  logger: Logger;
}): Scanner {
  return {
    rules: DEFAULT_PACK_RULE_IDS,

    async held(team, assets) {
      const outside = new Set((await repoAssets.outside(team, assets)).map(assetKey));
      return assets.filter((asset) => !outside.has(assetKey(asset)));
    },

    async scan({ team, assets, rules }, recorder) {
      if (reader === undefined) throw new Error(NO_READER);
      const held = new Map((await repoAssets.list(team)).map((repo) => [repo.ref, repo]));
      const covered = new Set<string>(rules);
      let tooLarge: RepoTooLarge | undefined;
      let skippedRepos = 0;
      for (const asset of assets) {
        const repo = asset.kind === "repo" ? held.get(asset.ref) : undefined;
        if (repo === undefined) throw new Error(`${asset.ref} isn't one of the Team's repos`);
        let files = 0;
        let skipped = 0;
        let unread = 0;
        let observations = 0;
        const saw = (found: readonly Observation[]) => {
          for (const observation of found) {
            if (!covered.has(observation.rule_id)) continue;
            recorder.saw(observation);
            observations += 1;
          }
        };
        const agentConfig = agentConfigCheck(asset);
        const aiTools = aiToolCheck(asset);
        try {
          for await (const file of reader.readRepo(repo.installationId, {
            ref: repo.ref,
            githubId: repo.githubId,
          })) {
            files += 1;
            if (!Location.safeParse({ kind: "file", path: file.path }).success) {
              skipped += 1;
              continue;
            }
            // Its path alone shows another AI tool, so a file read or unread counts the same.
            aiTools.see(file.path);
            if (!("text" in file)) {
              // Its text is unknown, so the Findings in it stay as they are rather than being marked Fixed.
              recorder.unread(asset, file.path);
              agentConfig.unread(file.path);
              unread += 1;
              continue;
            }
            saw([
              ...secretObservations(asset, file),
              ...agentConfig.see(file),
              ...mcpServerObservations(asset, file),
            ]);
          }
        } catch (error) {
          if (!(error instanceof RepoTooLarge)) throw error;
          // Read in part, it would mark Fixed what it never reached: the Scan drops what it saw there instead.
          recorder.skip(asset);
          tooLarge = error;
          skippedRepos += 1;
          logger.warn(
            "guard scan: repo skipped, too large to read; its Findings stay as they are",
            {
              team,
              repo: asset.ref,
              error: error.name,
              limit: error.limit,
              limitBytes: error.limitBytes,
              files,
              skipped,
              unread,
            },
          );
          continue;
        }
        const wholeRepo = agentConfig.end();
        // With a root settings file unread, the whole-repo Findings, all at the root settings file, stay as they are.
        if (wholeRepo === undefined) recorder.unread(asset, WHOLE_REPO_PATH);
        else saw(wholeRepo);
        saw(aiTools.end());
        logger.info("guard scan: repo read", {
          team,
          repo: asset.ref,
          files,
          skipped,
          unread,
          observations,
        });
      }
      // With every repo too large, nothing was read: the Scan fails rather than end done having scanned nothing.
      if (tooLarge !== undefined && skippedRepos === assets.length) throw tooLarge;
    },
  };
}
