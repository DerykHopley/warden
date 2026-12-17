// Starts Warden's server: configuration checked first, then the pool, the app and the listener on PORT.
import { existsSync } from "node:fs";
import { createClerkClient } from "@clerk/backend";
import { serve } from "@hono/node-server";
import { createApp, type AppDeps } from "./app.ts";
import { createClerkVerifier } from "./auth.ts";
import {
  clerkDeletion,
  clerkDiscordToken,
  clerkOrganizations,
  clerkSenderEmails,
  clerkTeamOrganizations,
} from "./clerk-organizations.ts";
import { clerkSessionTasks } from "./clerk-sessions.ts";
import { ConfigError, loadConfig, type Config } from "./config.ts";
import { dashboardDirFor } from "./dashboard-dir.ts";
import { connectionFailure, createHealthCheck, createPool, guardDatabaseRole } from "./database.ts";
import { createDeletion } from "./deletion.ts";
import { createDiscordCheck } from "./discord-check.ts";
import { createFeedback } from "./feedback.ts";
import { discordServers } from "./discord.ts";
import { createFindings } from "./findings/index.ts";
import { createFirstDayStart } from "./first-day-start.ts";
import { createTracer } from "./langfuse.ts";
import { createLogger } from "./log.ts";
import { createMembers, linkVerified } from "./members.ts";
import { chatStreamingModel } from "./modules/chat/answers.ts";
import { createChatConversations } from "./modules/chat/chat-conversations.ts";
import { chatRoutes } from "./modules/chat/chat-routes.ts";
import { createAgentSessions } from "./modules/guard/agent-sessions.ts";
import { fixPrRoutes } from "./modules/guard/fix-pr-routes.ts";
import { createFixPrs } from "./modules/guard/fix-prs.ts";
import { createGitHubWriter } from "./modules/guard/github-writer.ts";
import { createGitHub } from "./modules/guard/github.ts";
import {
  createGuardLocalDownloadLimit,
  guardLocalDownloadRoutes,
} from "./modules/guard/guard-local-download-routes.ts";
import {
  GUARD_LOCAL_INSTALL_TEMPLATE,
  guardLocalInstallRoutes,
} from "./modules/guard/guard-local-install-routes.ts";
import { guardLocalReleasesFor } from "./modules/guard/guard-local-releases.ts";
import { createRequireDevice, deviceRoutes } from "./modules/guard/device-routes.ts";
import { createDevices } from "./modules/guard/devices.ts";
import { hookEventRoutes } from "./modules/guard/hook-event-routes.ts";
import { hookRoutes } from "./modules/guard/hook-routes.ts";
import { createHookSettings } from "./modules/guard/hook-settings.ts";
import { judgeModelRoutes } from "./modules/guard/judge-model-routes.ts";
import { createJudgeModels } from "./modules/guard/judge-models.ts";
import { laptopProfileRoutes } from "./modules/guard/laptop-profile-routes.ts";
import { createLaptopProfiles } from "./modules/guard/laptop-profiles.ts";
import { createStandingAcceptances } from "./modules/guard/standing-acceptances.ts";
import { createPackageRegistry } from "./modules/guard/package-registry.ts";
import { pseudonymOfUserName } from "./modules/guard/pseudonym.ts";
import { createRepoAssets, guardAssetCheck } from "./modules/guard/repo-assets.ts";
import { guardRoutes } from "./modules/guard/routes.ts";
import { createSessionActivity } from "./modules/guard/session-activity.ts";
import { teamDeviceRoutes } from "./modules/guard/team-device-routes.ts";
import { agentSessionRoutes } from "./modules/guard/session-routes.ts";
import { writeGrantRoutes } from "./modules/guard/write-grant-routes.ts";
import { createWriteGrants } from "./modules/guard/write-grants.ts";
import { createPatchAssessment } from "./modules/patch/assessment.ts";
import { createProducts } from "./modules/patch/products.ts";
import { patchRoutes } from "./modules/patch/routes.ts";
import { createSaveLimit } from "./modules/patch/save-limit.ts";
import { createPatchScan } from "./modules/patch/scan.ts";
import { createAuditReads } from "./modules/vouch/audit.ts";
import { createVouchDeps } from "./modules/vouch/deps.ts";
import { vouchRoutes } from "./modules/vouch/routes.ts";
import { judgeJobStarterFor, scanJobStarterFor } from "./scan-job-starters.ts";
import { createScans } from "./scans.ts";
import { createShutdown } from "./shutdown.ts";
import { createSpending } from "./spending.ts";
import { createTeamCreation } from "./team-creation.ts";
import { MOVE_RULES, scanners } from "./wiring.ts";
import { createWithTeam } from "./with-team.ts";

const logger = createLogger();

let config: Config;
try {
  config = loadConfig(process.env);
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  logger.error(`Warden can't start. ${error.message}`, { variables: error.variables });
  process.exit(1);
}

const dashboardDir = dashboardDirFor(process.env);
// Every new connection checks the role first; one that can get around row-level security stops the server before
// anything is answered from it.
const pool = createPool(logger, {
  onConnect: guardDatabaseRole(({ role, reason }) => {
    logger.error(
      `Warden can't start: its database role can bypass row-level security. ${reason}.`,
      {
        role,
        reason,
      },
    );
    process.exit(1);
  }),
});
// Connect once now, so a wrong role stops the server at start. When the database can't be reached yet, the server
// stays up (the health check answers 503) and the first connection that succeeds runs the check. A login the
// database refuses won't put itself right, so it stops the server too.
pool.query("select 1").catch((error: unknown) => {
  switch (connectionFailure(error)) {
    case "unreachable":
      logger.warn("database unreachable at start; the role is checked on the first connection", {
        error,
      });
      return;
    case "login refused":
      logger.error("Warden can't start: the database refused the login", {
        user: process.env.PGUSER,
        error,
      });
      process.exit(1);
      return;
    case "role check failed":
      logger.error("database role check failed at start; it runs again on the next connection", {
        error,
      });
      return;
    case "other":
      logger.error("database connection failed at start", { error });
  }
});
// Clerk's Backend API, with the secret key: a Warden Admin is Clerk's org:admin too (ADR 0008).
const clerk = createClerkClient({ secretKey: config.clerk.secretKey });
const withTeam = createWithTeam(pool);
const repoAssets = createRepoAssets({ withTeam });
const hookSettings = createHookSettings({ withTeam });
const writeGrants = createWriteGrants({ withTeam });
const fixPrs = createFixPrs({ withTeam });
// The hook's stored sessions, which the hook endpoint writes and the session record's route reads.
const agentSessions = createAgentSessions({ withTeam });
const scans = createScans({ withTeam });
// The Cloud Run Job when WARDEN_SCAN_JOB names one; else a child process off Cloud Run, and none on it (503). A Lead's
// start and the first Scan after a link both start it.
const startScanJob = scanJobStarterFor(config, { logger });
// ADR 0005: the modules come in here, through the wiring the Scan Job and the demo seed share.
const findings = createFindings({ withTeam, moveRules: MOVE_RULES });
// Patch's Products, which Patch's routes change and Vouch's judge `patch/` Rules on.
const products = createProducts({ withTeam });
// Vouch's stores and Catalogues, which its routes and the app's Vouch reads (the Overview's answer, the Level) share.
// VDA ISA 2027.1 is read from its files (`loadCatalogue`) once, when this file imports it: a file that can't be read or
// fails its schema stops start-up with that error, before the server listens. A Control's Verdict reads the Team's
// Findings, and its Repo Assets and Products handed in here, as Vouch imports neither Guard nor Patch.
const vouch = createVouchDeps({ withTeam, findings, repoAssets, products });
// A Team's Laptop profiles and who has which, each Application key sealed with WARDEN_PROFILE_SECRETS_KEY: the Admin's
// routes, the app's reads, and an invitation's profile given at the first visit share it.
const laptopProfiles = createLaptopProfiles({
  withTeam,
  profileSecretsKey: config.profileSecretsKey,
});
// Guard's Devices: the Device API's and the Team's Devices on the dashboard API share one store. A replacing login
// closes the old Device's Findings through `findings`, and the leave step a leaver's.
const devices = createDevices({ withTeam, linkVerified, findings });
// Each person's Role and link, which the app's routes and Guard's own-sessions route read. The leave step closes a
// leaver's Device Findings through Guard's Devices store, in the leave step's transaction (#1063).
const members = createMembers({
  withTeam,
  clerkOrganizations: clerkOrganizations(clerk.organizations),
  logger,
  giveInvitedProfile: laptopProfiles.giveInvited,
  holdsLaptopProfile: laptopProfiles.holdsLaptopProfile,
  closeLeaversDevices: devices.closeLeaversDevices,
});
// Guard Local's releases, read through the read-only App on GUARD_LOCAL_RELEASE_REPO; without either, the download
// routes answer 503. The routes share one per-address limit, kept in this instance's memory.
const guardLocalReleases = guardLocalReleasesFor(config);
const guardLocalDownloadLimit = createGuardLocalDownloadLimit();
// A laptop user name's pseudonym, on the hook's key and read as the hook reads its header: for a typed link and for a
// login's link. Without WARDEN_PSEUDONYM_KEY there is none.
const pseudonymOf =
  config.pseudonymKey === undefined ? undefined : pseudonymOfUserName(config.pseudonymKey);
// The Device token check every route behind the token shares, so an address's refused tokens are counted once. It asks
// the members module whether the token's person is still in the Team (#1160), so a leaver's Device stops within a
// minute, and their next request runs the leave step.
const requireDevice = createRequireDevice({
  devices,
  members,
  behindCloudRun: config.behindCloudRun,
});
const appDeps: AppDeps = {
  logger,
  verifySessionToken: createClerkVerifier(config.clerk),
  members,
  // The Team creation limit: the Team creators list (#723) always passes, then `open` lets anyone signed in, and
  // `discord` the Discord server's members; with no server id, only the list passes. The Discord check reads the
  // person's Discord token from Clerk and asks Discord for their servers (#855).
  teamCreation: createTeamCreation({
    withTeam,
    logger,
    clerk: clerkTeamOrganizations(clerk.organizations),
    // A pending session's task, asked of Clerk before its Team is created (#939).
    sessionTasks: clerkSessionTasks({ secretKey: config.clerk.secretKey }),
    teamCreators: config.teamCreators,
    limit: config.teamCreationLimit,
    discordServerId: config.discordServerId,
    discordCheck: createDiscordCheck({
      discordToken: clerkDiscordToken(clerk.users),
      discordServers: discordServers(),
      logger,
    }),
  }),
  // Feedback (#1712): on the app's pool, outside row-level security, read and deleted only by the Operators; a ticked
  // piece's sender email is read from Clerk when an Operator lists it.
  feedback: createFeedback({
    pool,
    operators: config.operators,
    senderEmails: clerkSenderEmails(clerk.users),
    logger,
  }),
  // Deleting a Team (an Admin) and an account (anyone), #1725: Warden's rows through withTeam (a Team's through the
  // delete_team function), the person's Feedback and Total spending on the app's pool, and Clerk's Organization or user.
  deletion: createDeletion({
    withTeam,
    pool,
    members,
    clerk: clerkDeletion(clerk.organizations, clerk.users),
    logger,
  }),
  findings,
  scans,
  // The Job's own list, so a start names the Rules the Job will run; the server reads no repo, so no RepoReader.
  scanners: scanners({ withTeam, logger }),
  // A Guard Scan names only the Team's Repo Assets.
  assetChecks: { guard: guardAssetCheck(repoAssets) },
  // Each module's routes, behind the app's middleware (ADR 0005). Linking a GitHub installation needs the GitHub app's
  // settings; without them its route answers 503. A link starts the first Scan of its repos. Saving a Product runs its
  // Patch Scan into Findings, so each Team may save 30 times a minute (createSaveLimit's defaults), counted in this
  // instance's memory.
  moduleRoutes: [
    guardRoutes(
      config.github
        ? {
            repoAssets,
            scans,
            startScanJob,
            findings,
            github: createGitHub(config.github),
            logger,
          }
        : { repoAssets, scans, startScanJob, findings },
    ),
    // The write grant, through the write app's own client when its settings are set; without them, both Admin routes
    // (the write app's Connect step and linking) answer 503, and the grant is still read.
    writeGrantRoutes(
      config.githubWrite
        ? { writeGrants, github: createGitHub(config.githubWrite), logger }
        : { writeGrants },
    ),
    // Fix PRs, through the write app's client id and private key (never its client secret) and the package registries
    // its edits pin versions from; without the write app's settings, opening one answers 503 and a Finding's Fix PR is
    // still read.
    fixPrRoutes(
      config.githubWrite
        ? {
            findings,
            repoAssets,
            writeGrants,
            fixPrs,
            writer: createGitHubWriter({
              clientId: config.githubWrite.clientId,
              privateKey: config.githubWrite.privateKey,
            }),
            registry: createPackageRegistry(),
            logger,
          }
        : { findings, repoAssets, writeGrants, fixPrs },
    ),
    hookRoutes({ hookSettings }),
    // The Team's own Judge model; a URL on localhost is accepted only with WARDEN_JUDGE_LOCALHOST (local development).
    judgeModelRoutes({
      judgeModels: createJudgeModels({ withTeam }),
      allowLocalhost: config.judgeLocalhost,
    }),
    // Without WARDEN_PSEUDONYM_KEY, the hook endpoint answers 503 and stores nothing. A stored SessionEnd starts the
    // Judge run, chosen as the Scan Job's starter is; on Cloud Run without a Job, none starts. The same events on the
    // Device token (`POST /api/v1/device/events`, #913) are stored under the Device's person's link, through the same
    // store step and per-Team limit, and the HTTP route stands aside for that person.
    hookEventRoutes({
      hookSettings,
      agentSessions,
      pseudonymKey: config.pseudonymKey,
      behindCloudRun: config.behindCloudRun,
      startJudgeJob: judgeJobStarterFor(config, { logger }),
      logger,
      device: { requireDevice, devices, pseudonymLink: members.pseudonymLink },
    }),
    // Guard Local's release assets, public: no session and no token.
    guardLocalDownloadRoutes({
      releases: guardLocalReleases,
      limit: guardLocalDownloadLimit,
      behindCloudRun: config.behindCloudRun,
      logger,
    }),
    // Guard Local's install script, public too, sharing the asset route's reader and limit. Its template is read here,
    // once: a missing one stops start-up, naming its path.
    guardLocalInstallRoutes({
      releases: guardLocalReleases,
      limit: guardLocalDownloadLimit,
      behindCloudRun: config.behindCloudRun,
      logger,
      templatePath: GUARD_LOCAL_INSTALL_TEMPLATE,
    }),
    // Device-code login: the Device API's start and poll (no token) and GET /api/v1/device (the Device token), and a
    // signed-in person's approval of a code; and a Device's report (the Device token), reconciled as a Guard Scan of
    // it. Their limits count in this instance's memory. A login's laptop user is kept only as its pseudonym, which the
    // issue of its Device links to the approver (#804); without WARDEN_PSEUDONYM_KEY, logins make no link. A Company
    // device's profile answer carries its Langfuse target, opened with WARDEN_PROFILE_SECRETS_KEY; without it, none.
    deviceRoutes({
      devices,
      members,
      findings,
      behindCloudRun: config.behindCloudRun,
      pseudonymOf,
      requireDevice,
      profileSecretsKey: config.profileSecretsKey,
      logger,
    }),
    // The Team's Devices with their latest reports, for a Lead or an Admin still in Clerk's membership list (#1357), and
    // an Admin's change of a Device's kind.
    teamDeviceRoutes({ devices, members }),
    // An Admin's Laptop profiles, and who has which. Without WARDEN_PROFILE_SECRETS_KEY, creates and edits answer 503;
    // the list and giving a profile still answer. Setting a Standing acceptance accepts the Open Findings it covers.
    laptopProfileRoutes({
      laptopProfiles,
      standingAcceptances: createStandingAcceptances({ withTeam }),
      findings,
    }),
    // An Agent session Finding's session record: its pseudonym and times, for the detail card. A person's own
    // sessions, through the pseudonym they linked.
    agentSessionRoutes({ findings, agentSessions, members, devices }),
    patchRoutes({
      products,
      scan: createPatchScan({ findings, logger }),
      assessment: createPatchAssessment({ findings, withTeam }),
      logger,
      saveLimit: createSaveLimit(),
    }),
    // Vouch's Catalogues, Controls and reviews.
    vouchRoutes(vouch),
    // Ask Warden (spec #1072): a question about a Finding, answered over OpenRouter on its own spending path; without
    // OPENROUTER_API_KEY, it answers 503. With Langfuse's keys, each question past the reservation is traced (#1136).
    chatRoutes({
      findings,
      patchAssessments: createPatchAssessment({ findings, withTeam }),
      // The agent's tools read them (#1157); the route writes neither.
      fixPrs,
      writeGrants,
      spending: createSpending({ withTeam, totalLimitUsd: config.totalSpendingLimitUsd }),
      model:
        config.openRouterApiKey === undefined
          ? undefined
          : chatStreamingModel({ apiKey: config.openRouterApiKey }),
      logger,
      // Each person's conversation (#1185), kept through the Team's own connection.
      conversations: createChatConversations({ withTeam }),
      tracing: config.langfuse === undefined ? undefined : createTracer(config.langfuse),
    }),
  ],
  // Vouch's answer to "Are we ready for the audit?" and the Audit-ready fact, from the same stores as its routes.
  audit: createAuditReads(vouch),
  // Guard's counts of the hook's and the Judge's activity, which the Overview and the Level read.
  agentSessions: createSessionActivity({ withTeam }),
  startScanJob,
  behindCloudRun: config.behindCloudRun,
  checkHealth: createHealthCheck(pool, logger),
  frontendApiHost: config.clerk.frontendApiHost,
  authorizedParties: config.clerk.authorizedParties,
  dashboardDir: existsSync(`${dashboardDir}/index.html`) ? dashboardDir : undefined,
  // Linking a person to their pseudonym, on the hook's key and read as the hook reads its header; without
  // WARDEN_PSEUDONYM_KEY, a claim answers 503 as the hook endpoint does.
  pseudonymOf,
  // The Team's Privacy tier, from Guard's hook settings, for the Me page's first-day section.
  privacyTierOf: hookSettings.privacyTier,
  // Whether an invitation's Laptop profile is the Team's.
  laptopProfiles,
  // The header's two facts while an Admin's first day shows: a Product, and any Scan run.
  firstDayStartOf: createFirstDayStart({ withTeam }),
};
const app = createApp(appDeps);

const server = serve({ fetch: app.fetch, port: config.port }, ({ port }) => {
  logger.info("listening", { port });
});

const shutdown = createShutdown({
  close: (done) => server.close(() => done()),
  end: () => pool.end(),
  exit: (code) => process.exit(code),
  logger,
});
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
