// Guard's scanner (Guard spec, stories 3, 4 and 15): reads each of a Scan's repos through the RepoReader and reports
// what the Default Pack's Rules find in its files. A repo it can't read fails the whole Scan, so nothing is reconciled:
// a partial Scan would mark the unread repo's Findings Fixed. A repo too large for its tarball (RepoTooLarge, #1268) is
// read again through its tree (#1273): the agent-settings files' text and every other file's path, which is all six
// of the Default Pack's Rules need; secret-in-repo and permission-skip read every file, so the Scan doesn't cover them
// there and their Findings stay as they are. What the tarball pass saw on it is dropped. A tree too large to read in
// part (truncated, or too many settings files), a Scan with none of those six Rules, or a reader with no tree read,
// skips the repo instead: its Findings all stay as they are and the other repos are reconciled; with every repo
// skipped, the Scan fails. A file whose path a Finding's Location can't hold (too long, a `\`, a drive letter) is
// skipped rather than failing the Scan. A file the reader couldn't read as text (too large, binary, not UTF-8) is
// reported unread, so its Findings stay as they are, though its path still counts for the other-AI-tool Rule, which
// reads paths only. The whole-repo Rules answer once a repo's files are all read; with a root settings file unread,
// their Findings stay as they are too. The log gets counts only, never a path, a file's text or a match.
import {
  assetKey,
  Location,
  type Asset,
  type DoneAssetOutcome,
  type Observation,
  type RuleId,
} from "@warden/contracts";
import type { ScanRecorder } from "../../findings/index.ts";
import type { Logger } from "../../log.ts";
import type { Scanner } from "../../scans.ts";
import { agentConfigCheck, WHOLE_REPO_PATH } from "./agent-config.ts";
import { aiToolCheck } from "./ai-tools.ts";
import { DEFAULT_PACK_RULE_IDS, PERMISSION_SKIP, SECRET_IN_REPO } from "./default-pack.ts";
import { mcpServerObservations } from "./mcp-servers.ts";
import type { RepoAssets } from "./repo-assets.ts";
import {
  TreeTooLarge,
  type ListedFile,
  type RepoFile,
  type RepoReader,
  type UnreadFile,
} from "./repo-reader.ts";
import { isAgentSettingsFile, secretObservations } from "./secrets.ts";
import { RepoTooLarge } from "./tarball.ts";

/** What a Guard Scan throws with no RepoReader: the Job hasn't been given GitHub's settings. */
export const NO_READER = "GitHub isn't set up for the Scan Job";

/** The Rules that read every file's text, so a repo read through its tree (#1273) isn't covered for them. */
const WHOLE_TEXT_RULES: ReadonlySet<RuleId> = new Set([SECRET_IN_REPO, PERMISSION_SKIP]);

/** What one read of a repo went through, for the log: counts only. */
type ReadCounts = { files: number; skipped: number; unread: number; observations: number };

const newCounts = (): ReadCounts => ({ files: 0, skipped: 0, unread: 0, observations: 0 });

/**
 * One read of one repo, for the Rules in `covered`: it hands the recorder what the Rules find in `files`, counting
 * into `counts` as it goes, so a read that throws still says how far it got. `begin` runs before the first file, or
 * at the end when there's none.
 */
async function readPass(
  asset: Asset,
  files: AsyncIterable<RepoFile | UnreadFile | ListedFile>,
  covered: ReadonlySet<RuleId>,
  recorder: ScanRecorder,
  counts: ReadCounts,
  begin: () => void = () => {},
): Promise<void> {
  const saw = (found: readonly Observation[]) => {
    for (const observation of found) {
      if (!covered.has(observation.rule_id)) continue;
      recorder.saw(observation);
      counts.observations += 1;
    }
  };
  const agentConfig = agentConfigCheck(asset);
  const aiTools = aiToolCheck(asset);
  let begun = false;
  const once = () => {
    if (begun) return;
    begun = true;
    begin();
  };
  for await (const file of files) {
    once();
    counts.files += 1;
    if (!Location.safeParse({ kind: "file", path: file.path }).success) {
      counts.skipped += 1;
      continue;
    }
    // Its path alone shows another AI tool, so a file read, unread or listed counts the same.
    aiTools.see(file.path);
    if ("listed" in file) {
      // Never an agent-settings file (those are fetched), so only its path counts, as a sign of Claude Code.
      agentConfig.unread(file.path);
      continue;
    }
    if (!("text" in file)) {
      // Its text is unknown, so the Findings in it stay as they are rather than being marked Fixed.
      recorder.unread(asset, file.path);
      agentConfig.unread(file.path);
      counts.unread += 1;
      continue;
    }
    saw([
      ...secretObservations(asset, file),
      ...agentConfig.see(file),
      ...mcpServerObservations(asset, file),
    ]);
  }
  once();
  const wholeRepo = agentConfig.end();
  // With a root settings file unread, the whole-repo Findings, all at the root settings file, stay as they are.
  if (wholeRepo === undefined) recorder.unread(asset, WHOLE_REPO_PATH);
  else saw(wholeRepo);
  saw(aiTools.end());
}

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

    async scan({ team, assets, rules, progress }, recorder) {
      if (reader === undefined) throw new Error(NO_READER);
      const held = new Map((await repoAssets.list(team)).map((repo) => [repo.ref, repo]));
      const covered = new Set<RuleId>(rules);
      const inPart = rules.filter((rule) => !WHOLE_TEXT_RULES.has(rule));
      const tooLarge: RepoTooLarge[] = [];
      for (const asset of assets) {
        const repo = asset.kind === "repo" ? held.get(asset.ref) : undefined;
        if (repo === undefined) throw new Error(`${asset.ref} isn't one of the Team's repos`);
        const github = { ref: repo.ref, githubId: repo.githubId };
        // Progress (#1275), awaited so it lands in order: the repo being read, then how it ended and what was seen on
        // it, counted by the pass that counts. A repo whose read throws fails the Scan, and isn't done.
        const progressRepo = { kind: "repo", ref: asset.ref } as const;
        const finish = (outcome: DoneAssetOutcome, found: number) =>
          progress?.done({ asset: progressRepo, outcome, found });
        await progress?.reading(progressRepo);
        const tarball = newCounts();
        let large: RepoTooLarge;
        try {
          await readPass(
            asset,
            reader.readRepo(repo.installationId, github),
            covered,
            recorder,
            tarball,
          );
          logger.info("guard scan: repo read", { team, repo: asset.ref, ...tarball });
          await finish("read", tarball.observations);
          continue;
        } catch (error) {
          if (!(error instanceof RepoTooLarge)) throw error;
          large = error;
        }
        const { files, skipped, unread } = tarball;
        const skip = (treeLimit?: TreeTooLarge["limit"]) => {
          // Read in part, it would mark Fixed what it never reached: the Scan drops what it saw there instead.
          recorder.skip(asset);
          tooLarge.push(large);
          logger.warn(
            "guard scan: repo skipped, too large to read; its Findings stay as they are",
            {
              team,
              repo: asset.ref,
              error: large.name,
              limit: large.limit,
              limitBytes: large.limitBytes,
              files,
              skipped,
              unread,
              ...(treeLimit === undefined ? {} : { treeLimit }),
            },
          );
        };
        // With no Rule a tree read covers, a read in part would cover nothing, so the repo is skipped.
        if (reader.readTree === undefined || inPart.length === 0) {
          skip();
          await finish("skipped", 0);
          continue;
        }
        const counts = newCounts();
        try {
          await readPass(
            asset,
            reader.readTree(repo.installationId, github, isAgentSettingsFile),
            new Set(inPart),
            recorder,
            counts,
            // The tree's first file starts the read in part: the Scan drops what the tarball pass saw on the repo.
            () => recorder.partial(asset, inPart),
          );
        } catch (error) {
          if (!(error instanceof TreeTooLarge)) throw error;
          skip(error.limit);
          await finish("skipped", 0);
          continue;
        }
        logger.warn("guard scan: repo read in part, too large for its tarball", {
          team,
          repo: asset.ref,
          partial: true,
          limit: large.limit,
          ...counts,
        });
        await finish("partial", counts.observations);
      }
      // With every repo skipped, nothing was read: the Scan fails rather than end done having scanned nothing.
      const [first] = tooLarge;
      if (first !== undefined && tooLarge.length === assets.length) throw first;
    },
  };
}
