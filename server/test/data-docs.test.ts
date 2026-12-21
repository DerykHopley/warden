// Story 10: docs/data.md's inventory names the CVE reference data, table by table, and Products, and its "What leaves
// the machine" section says Warden makes no outside call for CVE data. Vouch's story 12 (spec #341), in part: the
// Team's Catalogues and the Catalogue's text are in the inventory, and Vouch makes no model call.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CVE_TABLES } from "../src/modules/patch/cve-snapshot.ts";

const data = readFileSync(fileURLToPath(new URL("../../docs/data.md", import.meta.url)), "utf8");

/** The inventory row whose Store cell is `store`, or "" when there's none. */
const row = (store: string) =>
  data.split("\n").find((line) => line.startsWith(`| ${store} |`)) ?? "";

/** The "What leaves the machine" section, up to the next heading of its level. */
const leaves = /^## What leaves the machine\n([\s\S]*?)(?=^## )/m.exec(data)?.[1] ?? "";

describe("docs/data.md", () => {
  it.each(CVE_TABLES)("names %s in the CVE reference data row", (table) => {
    expect(row("Cloud SQL: CVE reference data")).toContain(`\`${table}\``);
  });

  it("has a Products row naming what a Product holds", () => {
    const products = row("Cloud SQL: Products");
    for (const held of ["name", "Repo URLs", "dependencies"]) expect(products).toContain(held);
  });

  it("has a write-grants row naming its tables, and the keyring row names the write app's services", () => {
    const grants = row("Cloud SQL: GitHub write grants");
    expect(grants).toContain("`github_write_grants`");
    expect(grants).toContain("`github_write_installations`");
    const keyring = row("The local keyring (development only)");
    for (const service of ["client-id", "client-secret", "private-key"]) {
      expect(keyring).toContain(`\`warden-github-write-app-${service}\``);
    }
  });

  it("has a first days row: its table, kept until the person leaves, deleted by the leave step's cascade (#615)", () => {
    const firstDays = row("Cloud SQL: first days");
    for (const said of ["`first_days`", "leaves the Team", "on delete cascade"]) {
      expect(firstDays).toContain(said);
    }
  });

  it("has a Devices row, retention by the leave step's cascade, and the Device token sent once (#790)", () => {
    const devices = row("Cloud SQL: Devices");
    for (const said of [
      "`devices`",
      "`device_code_requests`",
      "hashes",
      "never a code or a token",
      "until the person leaves the Team",
      "10 minutes",
    ]) {
      expect(devices).toContain(said);
    }
    const retention = /^## Retention and deletion\n([\s\S]*?)(?=^## )/m.exec(data)?.[1] ?? "";
    const leaving = /^- \*\*A person leaving:\*\*[\s\S]*?(?=^- )/m.exec(retention)?.[0] ?? "";
    expect(leaving).toMatch(/Devices[^.]*on delete cascade/);
    const guardLocal = /^- \*\*Guard Local:\*\*[\s\S]*?(?=^- )/m.exec(leaves)?.[0] ?? "";
    expect(guardLocal).toMatch(/Device token[^.]*once[^.]*laptop that polled/);
  });

  it("has a Roles row naming the Device request's leave step, and the kept Admin's Devices deleted (#1160, #1165)", () => {
    const roles = row("Cloud SQL: Roles and Role history");
    expect(roles).toMatch(/Removing a Role row[^|]*Device request \(#1160\)/);
    expect(roles).toMatch(/kept Admin's Devices are deleted[^|]*Fixed[^|]*#1165/);
    expect(row("Cloud SQL: Devices")).toContain("#1165");
  });

  it("has a Laptop profiles row, its Application key sealed and sent only to Company devices, deleted with the Team (#807, #1093)", () => {
    const profiles = row("Cloud SQL: Laptop profiles");
    for (const said of [
      "`laptop_profiles`",
      "Application key",
      "`WARDEN_PROFILE_SECRETS_KEY`",
      "AES-256-GCM",
      "only to the Company devices",
      "never to a Personal device",
      "never shown in the dashboard",
      "Deleting the Team removes them",
    ]) {
      expect(profiles).toContain(said);
    }
    expect(row("Secret Manager")).toContain("`warden-profile-secrets-key`");
    expect(row("Secret Manager")).toContain("`warden-preview-profile-secrets-key`");
    expect(row("The local keyring (development only)")).toContain("`warden-profile-secrets-key`");
  });

  it("names who has which Laptop profile in its row, gone with the person's Role row, and the seed's keyring keys (#809)", () => {
    const profiles = row("Cloud SQL: Laptop profiles");
    for (const said of [
      "`laptop_profile_assignments`",
      "until the person leaves the Team",
      "on delete cascade",
      "can't be deleted while someone has it",
    ]) {
      expect(profiles).toContain(said);
    }
    const retention = /^## Retention and deletion\n([\s\S]*?)(?=^## )/m.exec(data)?.[1] ?? "";
    const leaving = /^- \*\*A person leaving:\*\*[\s\S]*?(?=^- )/m.exec(retention)?.[0] ?? "";
    expect(leaving).toMatch(/Laptop profile[^.]*on delete cascade/);
    const keyring = row("The local keyring (development only)");
    for (const service of ["langfuse-cloud-app-public-key", "langfuse-cloud-app-secret-key"]) {
      expect(keyring).toContain(`\`${service}\``);
    }
  });

  it("has Guard Local's device.json and its keyring entry in the laptop row, both deleted by uninstall (#796)", () => {
    const laptop = row("The developer's laptop: Guard Local's config and state");
    for (const said of [
      "`device.json`",
      "Device id",
      "kind",
      "Team id",
      "never the Device token",
      "OS keyring",
      "service `guard-local`",
    ]) {
      expect(laptop).toContain(said);
    }
    expect(laptop).toMatch(/`guard-local service uninstall`[^|]*keyring entry/);
    expect(laptop).toMatch(/Built: [^|]*#796/);
    const retention = /^## Retention and deletion\n([\s\S]*?)(?=^## )/m.exec(data)?.[1] ?? "";
    const guardLocal =
      /^- \*\*Guard Local on a developer's laptop\*\*[\s\S]*?(?=^- )/m.exec(retention)?.[0] ?? "";
    expect(guardLocal).toMatch(/Device token[^.]*keyring[^.]*uninstall/);
  });

  it("names the Organization Team creation asks Clerk to create, and the name it sends, in the Clerk row and bullet (#861)", () => {
    const clerkLeaves = /^- \*\*Clerk:\*\*[\s\S]*?(?=^- \*\*)/m.exec(leaves)?.[0] ?? "";
    for (const said of [
      "`POST /api/teams`",
      "creates a Clerk Organization",
      "the name the person gives",
      "#861",
    ]) {
      expect(row("Clerk")).toContain(said);
      expect(clerkLeaves).toContain(said);
    }
  });

  it("has a Discord bullet in What leaves the machine: discord.com, the guilds scope, and none of the answer kept (#855)", () => {
    const discordLeaves = /^- \*\*Discord:\*\*[\s\S]*?(?=^- \*\*)/m.exec(leaves)?.[0] ?? "";
    for (const said of [
      "`discord.com`",
      "`GET /users/@me/guilds`",
      "`guilds`",
      "once per Create",
      "keeps none of the answer",
      "#855",
    ]) {
      expect(discordLeaves).toContain(said);
    }
  });

  it("names each Discord check error line, and that none can hold the token (#855 review)", () => {
    const discordLeaves = /^- \*\*Discord:\*\*[\s\S]*?(?=^- \*\*)/m.exec(leaves)?.[0] ?? "";
    for (const said of [
      "a failed call's step, status and code",
      "an unexpected answer's kind",
      "for a throw the check passes on or its timeout",
      "None of them can hold the token",
    ]) {
      expect(discordLeaves.replace(/\s+/g, " ")).toContain(said);
    }
  });

  it("names the Discord token Clerk keeps and Warden reads, in the Clerk row and bullet (#855)", () => {
    const clerkLeaves = /^- \*\*Clerk:\*\*[\s\S]*?(?=^- \*\*)/m.exec(leaves)?.[0] ?? "";
    for (const said of ["Discord sign-in's token", "Warden reads it", "#855"]) {
      expect(row("Clerk")).toContain(said);
      expect(clerkLeaves).toContain(said);
    }
  });

  it("names the agent hook's local pseudonym key in the keyring row (#185)", () => {
    expect(row("The local keyring (development only)")).toContain("`warden-pseudonym-key`");
  });

  it("has a Fix PRs row naming its table and what a Fix PR holds", () => {
    const fixPrs = row("Cloud SQL: Fix PRs");
    expect(fixPrs).toContain("`fix_prs`");
    for (const held of ["URL", "number", "branch", "Clerk user id"]) expect(fixPrs).toContain(held);
  });

  it("names the npm and PyPI registries, and that only a package's name is sent", () => {
    const registries = /^- \*\*npm and PyPI:\*\*[\s\S]*?(?=^- )/m.exec(leaves)?.[0] ?? "";
    for (const said of [
      "registry.npmjs.org",
      "pypi.org",
      "package's name",
      "guard/mcp-server-unpinned",
    ]) {
      expect(registries).toContain(said);
    }
    expect(registries).toMatch(/no key, no repo name and no Team/);
  });

  it("marks the write app's branches, commits and Fix PRs, and the Fix PRs row's writing, as built (#313)", () => {
    const gitHub = row("GitHub, through the GitHub app");
    const built = /Built: ([\s\S]*?)(?:Designed:|\|\s*$)/.exec(gitHub)?.[1] ?? "";
    for (const said of ["branch", "commit", "Fix PR", "#313"]) expect(built).toContain(said);
    expect(gitHub).not.toMatch(/Designed: the branches and Fix PRs/);

    const fixPrs = row("Cloud SQL: Fix PRs");
    expect(fixPrs).toMatch(/Built: [^|]*Fix PR route[^|]*#313/);
    expect(fixPrs).not.toMatch(/Designed: writing them/);

    const gitHubLeaves = /^- \*\*GitHub:\*\*[\s\S]*?(?=^- )/m.exec(leaves)?.[0] ?? "";
    for (const said of ["repo-scoped", "default branch", "branch", "commit", "#313"]) {
      expect(gitHubLeaves).toContain(said);
    }
    expect(gitHubLeaves).not.toMatch(/Designed \(#224\)/);
    const registries = /^- \*\*npm and PyPI:\*\*[\s\S]*?(?=^- )/m.exec(leaves)?.[0] ?? "";
    expect(registries).toMatch(/called by the Fix PR route \(built, #313\)/);
  });

  it("has a Vouch Catalogues row naming its table, on or off, and the Admin's Clerk user id (#345)", () => {
    const catalogues = row("Cloud SQL: Vouch Catalogues");
    for (const said of ["`team_catalogues`", "on or off", "Clerk user id", "#345"]) {
      expect(catalogues).toContain(said);
    }
  });

  it("marks the Agent events and Agent session records rows built (#183), the events redacted at their tier (#184)", () => {
    const events = row("Cloud SQL: Agent events");
    const sessions = row("Cloud SQL: Agent session records");
    expect(events).toMatch(
      /Built: [^|]*`agent_events`[^|]*#183[^|]*Privacy tier[^|]*redacted[^|]*#184/,
    );
    expect(sessions).toMatch(/Built: [^|]*`agent_sessions`[^|]*refused[^|]*#183/);
    expect(events).not.toMatch(/\| Designed: Guard spec \|$/);
    expect(sessions).not.toMatch(/\| Designed: Guard spec \|$/);
  });

  it("marks the daily delete and sweep of Agent events built (#499), with no designed wording left for them", () => {
    const events = row("Cloud SQL: Agent events");
    expect(events).toMatch(/daily delete and the daily sweep \(#499\)[^|]*7 days[^|]*50/);
    expect(events).not.toMatch(/not built yet/);
    expect(data).toMatch(/never kept past 7 days \(built, #499/);
    expect(data).not.toMatch(/designed, Guard spec slice 8/);
    expect(data).toMatch(/The daily Job deletes the rest \(built, #499\)/);
  });

  it("marks the OpenRouter row built: the Judge's call (#443), started on each SessionEnd (#444)", () => {
    const openRouter = row("OpenRouter and the model providers behind it");
    expect(openRouter).toMatch(
      /Built: [^|]*`only: \["anthropic"\]`[^|]*`data_collection: "deny"`[^|]*#443/,
    );
    expect(openRouter).toMatch(/Built: [^|]*`SessionEnd`[^|]*#444/);
    expect(openRouter).not.toMatch(/\| Designed: Guard spec \|$/);
  });

  it("has a spending ledger row, built (#481), holding no content and naming no person, and says what the limits are", () => {
    const ledger = row("Cloud SQL: spending ledger");
    expect(ledger).toMatch(/Built: [^|]*`spending_ledger`[^|]*#481/);
    for (const field of ["path", "model", "tokens", "cost"]) expect(ledger).toContain(field);
    expect(ledger).toMatch(/no content/);
    expect(leaves).toMatch(/\$1 a day[^\n]*per Team/);
    expect(leaves).toMatch(/2 calls/);
  });

  it("names Ask Warden's call in the OpenRouter row: the question and the focused Finding's masked record, on the same routing fields (#1117)", () => {
    const openRouter = row("OpenRouter and the model providers behind it");
    expect(openRouter).toMatch(/Ask Warden[^|]*question[^|]*focused Finding's[^|]*masked record/);
    expect(openRouter).toMatch(
      /Built: [^|]*Ask Warden's call[^|]*`only: \["anthropic"\]`[^|]*#1117/,
    );
  });

  it("says live calls go to Anthropic only, under the operator's Anthropic terms, never to a provider that collects data for training, and promises no zero data retention (#1731)", () => {
    const openRouter = row("OpenRouter and the model providers behind it");
    const openRouterLeaves = /^- \*\*OpenRouter:\*\*[\s\S]*?(?=^- )/m.exec(leaves)?.[0] ?? "";
    for (const said of [openRouter, openRouterLeaves.replace(/\s+/g, " ")]) {
      expect(said).toMatch(/Anthropic only/);
      expect(said).toMatch(/operator's Anthropic account terms/);
      expect(said).toMatch(/never to a provider that collects data for training/);
      expect(said).not.toMatch(/zdr|zero data retention|keep no data|keeps no data/i);
      expect(said).toContain("#1731");
    }
  });

  it("says a BYOK call costs $0 at OpenRouter, so the ledger and its limits see $0 and the operator's Anthropic spending limit is the cap (#1731)", () => {
    const limit = /^ {2}- \*\*The spending limit\*\*[\s\S]*?(?=^ {2}- )/m.exec(leaves)?.[0] ?? "";
    const said = limit.replace(/\s+/g, " ");
    expect(said).toMatch(/Anthropic key attached in OpenRouter \(BYOK\)/);
    expect(said).toMatch(/OpenRouter reports a \$0 cost/);
    expect(said).toMatch(/spending ledger[^.]*per-person[^.]*total limits see \$0/);
    expect(said).toMatch(/operator's Anthropic spending limit is the cap/);
    expect(said).toContain("#1731");
  });

  it("says a Judge model Anthropic doesn't serve gets no endpoint, a failed model call (#1731)", () => {
    const openRouterLeaves = /^- \*\*OpenRouter:\*\*[\s\S]*?(?=^- )/m.exec(leaves)?.[0] ?? "";
    expect(openRouterLeaves.replace(/\s+/g, " ")).toMatch(
      /`WARDEN_JUDGE_MODEL` that isn't Anthropic's gets no endpoint[^.]*failed model call/,
    );
  });

  it("names what Ask Warden's two read tools send OpenRouter, and that Langfuse gets only their names (#1157)", () => {
    const openRouter = row("OpenRouter and the model providers behind it");
    expect(openRouter).toMatch(
      /`status_history`[^|]*Status history[^|]*reasons[^|]*`fix_pr`[^|]*Fix PR's link[^|]*#1157/,
    );
    expect(openRouter).toMatch(/up to 4 calls/);
    expect(openRouter).toMatch(/never a person/);
    const langfuse = row("Langfuse Cloud");
    const langfuseLeaves = /^- \*\*Langfuse:\*\*[\s\S]*?(?=^- )/m.exec(leaves)?.[0] ?? "";
    for (const said of [langfuse, langfuseLeaves.replace(/\s+/g, " ")]) {
      expect(said).toMatch(
        /names of the tools it asked for[^|]*never a tool's arguments or results/,
      );
      expect(said).toContain("#1157");
    }
  });

  it("says status_history sends Warden's own reasons too, each Scan or Spot run named by kind, never by id (#1163)", () => {
    const openRouter = row("OpenRouter and the model providers behind it");
    const askWarden = /^ {2}- \*\*Ask Warden\*\*[\s\S]*?(?=^ {2}- )/m.exec(leaves)?.[0] ?? "";
    for (const said of [openRouter, askWarden.replace(/\s+/g, " ")]) {
      expect(said).toMatch(
        /reasons people and Warden itself gave, each Scan or Spot run named by kind, never by id \(#1163\)/,
      );
    }
  });

  it("names what pack_rules and scan_coverage send OpenRouter, and what scan_coverage never sends (#1169)", () => {
    const openRouter = row("OpenRouter and the model providers behind it");
    const askWarden = /^ {2}- \*\*Ask Warden\*\*[\s\S]*?(?=^ {2}- )/m.exec(leaves)?.[0] ?? "";
    for (const said of [openRouter, askWarden.replace(/\s+/g, " ")]) {
      expect(said).toMatch(/`pack_rules`[^|]*Default Pack[^|]*no Team data/);
      // The Judge's Rules too (#1191): each one's id, Severity, title and what it looks for, still no Team data.
      expect(said).toMatch(
        /`pack_rules`[^|]*the Judge's Rules \(each Rule's id, Severity, title and what it looks for\)[^|]*no Team data/,
      );
      expect(said).toMatch(
        /`scan_coverage`[^|]*focused Finding's Asset[^|]*Rule id[^|]*newest[^|]*Scan's start time[^|]*Open Findings/,
      );
      expect(said).toMatch(/never a Scan's id[^|]*never another Asset/);
      expect(said).toContain("#1169");
    }
  });

  it("says in the own-model row that Ask Warden never uses a Team's own model (spec #1072 Q16, #1130)", () => {
    expect(row("A Team's own model server")).toMatch(/Ask Warden never uses/);
  });

  it("names the spending ledger's chat path and each path's own limit (#1117)", () => {
    const ledger = row("Cloud SQL: spending ledger");
    expect(ledger).toMatch(/its path \(`judge` or `chat`\)/);
    expect(ledger).toMatch(/Built: [^|]*Ask Warden's[^|]*`chat` path[^|]*#1117/);
    expect(leaves).toMatch(/\$0\.50 a day[^\n]*per Team[^\n]*Ask Warden/);
    expect(leaves).toMatch(/20 questions an hour/);
  });

  it("names the Judge's three secrets, read by the Scan Jobs' and the services' accounts (#1135), and marks Langfuse built (#482)", () => {
    const secretManager = row("Secret Manager");
    for (const secret of [
      "warden-openrouter-api-key",
      "warden-langfuse-public-key",
      "warden-langfuse-secret-key",
    ]) {
      expect(secretManager).toContain(`\`${secret}\``);
    }
    expect(secretManager).toMatch(
      /Judge's three[^|]*read only by `warden-scan`, `warden-preview-scan`, `warden-run` and `warden-preview-run`[^|]*Ask Warden[^|]*#1135/,
    );
    expect(secretManager).not.toMatch(/Judge's three[^|]*never a service's account/);
    expect(secretManager).not.toMatch(/Designed: Guard spec \(OpenRouter and Langfuse keys\)/);

    const langfuse = row("Langfuse Cloud");
    expect(langfuse).toMatch(/\| Built: [^|]*#482[^|]*\|$/);
    const langfuseLeaves = /^- \*\*Langfuse:\*\*[\s\S]*?(?=^- )/m.exec(leaves)?.[0] ?? "";
    expect(langfuseLeaves).toMatch(/built, #482/);
    expect(langfuseLeaves).not.toMatch(/designed, Guard spec/);
  });

  it("names Ask Warden's metadata-only trace, what it never holds and #1136, in the Langfuse Cloud row and bullet", () => {
    const langfuse = row("Langfuse Cloud");
    const langfuseLeaves = /^- \*\*Langfuse:\*\*[\s\S]*?(?=^- )/m.exec(leaves)?.[0] ?? "";
    for (const said of [langfuse, langfuseLeaves]) {
      expect(said).toMatch(/Ask Warden question/);
      expect(said).toMatch(
        /never the question, the answer, the prompt, the Finding's record, evidence or id, or the person/i,
      );
      expect(said).toContain("#1136");
    }
    expect(langfuse).toMatch(/\| Built: [^|]*#1136[^|]*\|$/);
  });

  it("names Ask Warden's trace as metadata only in the threat model's J7, TB8 and checklist, and docs/agent-hook.md's chat trace not sent", () => {
    const threatModel = readFileSync(
      fileURLToPath(new URL("../../docs/threat-model.md", import.meta.url)),
      "utf8",
    );
    const agentHook = readFileSync(
      fileURLToPath(new URL("../../docs/agent-hook.md", import.meta.url)),
      "utf8",
    );
    const j7 = threatModel.split("\n").find((line) => line.startsWith("| J7 |")) ?? "";
    expect(j7).toMatch(/Ask Warden question's trace holds metadata only/);
    expect(j7).toContain("langfuse.test.ts");
    expect(j7).toContain("#1136");
    const tb8 = threatModel.split("\n").find((line) => line.startsWith("| TB8 Langfuse |")) ?? "";
    expect(tb8).toMatch(/Ask Warden[^|]*#1136/);
    // A checklist item, its wrapped lines joined.
    const checked = (threatModel.match(/^- \[x\] [^\n]*(?:\n {6}[^\n]*)*/gm) ?? []).map((item) =>
      item.replace(/\s+/g, " "),
    );
    expect(checked).toContainEqual(
      expect.stringMatching(/Ask Warden's question traces hold metadata only[^.]*#1136/),
    );
    // The paragraph is the file's last, so it ends at a blank line or the end of the file.
    const traces = agentHook.split("\n\n").find((part) => part.startsWith("**Traces.**")) ?? "";
    expect(traces).toMatch(/Ask Warden/);
    expect(traces).toContain("`chat trace not sent`");
  });

  it("names one Warden pseudonym key, each Team's key derived from it, in The pseudonym", () => {
    const section = /^## The pseudonym\n([\s\S]*?)(?=^## )/m.exec(data)?.[1] ?? "";
    expect(section).toContain("`WARDEN_PSEUDONYM_KEY`");
    expect(section).toMatch(/each Team's key is derived from it/);
    expect(section).not.toMatch(/a key per Team kept in Secret Manager/);
  });

  it("has a server image row naming the VDA ISA 2027.1 text and its licence", () => {
    const isa = row("Warden's server image: the VDA ISA Catalogue");
    for (const said of ["VDA ISA 2027.1", "CC BY-ND 4.0", "NOTICE.md"]) expect(isa).toContain(said);
  });

  it("says Vouch makes no model call and no outside call", () => {
    expect(leaves).toMatch(
      /^- \*\*Vouch:\*\* none\. Vouch makes no model call and no outside call/m,
    );
  });

  it("says Warden makes no outside call for CVE data", () => {
    expect(leaves).toMatch(/no outside call for CVE data/);
    for (const source of ["NVD", "CISA KEV", "EPSS", "OSV"]) expect(leaves).toContain(source);
  });

  it("has an Anthropic API row: the chat eval's runs only, on seeded data, with no per-request ZDR field (#1082)", () => {
    const anthropic = row("Anthropic's API");
    for (const said of ["eval runs only", "seeded", "no per-request ZDR field", "30 days", "#1082"])
      expect(anthropic).toContain(said);
    const keyring = row("The local keyring (development only)");
    expect(keyring).toContain("`anthropic`");
    // The eval's own name, so the key reaches no other tool in the checkout (#1082's review).
    for (const said of [anthropic, keyring, leaves]) {
      expect(said).toContain("`WARDEN_EVAL_ANTHROPIC_API_KEY`");
      expect(said).not.toContain("`ANTHROPIC_API_KEY`");
    }
  });

  it("names the chat eval's backup Anthropic key and its keyring service (#1137)", () => {
    const anthropic = row("Anthropic's API");
    const keyring = row("The local keyring (development only)");
    for (const said of [anthropic, keyring, leaves])
      expect(said).toContain("`WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY`");
    expect(keyring).toContain("`anthropic-personal`");
  });

  it("says an agent-mode chat eval run sends Anthropic the tool list and each tool's result, from seeded data only (#1170)", () => {
    const anthropic = row("Anthropic's API");
    const flat = leaves.replace(/\s+/g, " ");
    for (const said of [anthropic, flat]) {
      expect(said).toContain("`WARDEN_EVAL_CHAT_MODE=agent`");
      expect(said).toMatch(/tool list and each tool's result/);
      expect(said).toContain("#1170");
    }
    expect(anthropic).toMatch(/agent[^|]*seeded/);
  });

  it("names the keyring services the committed .envrc reads for OpenRouter and Langfuse, shared across projects (#1082)", () => {
    const keyring = row("The local keyring (development only)");
    for (const service of ["openrouter", "langfuse-cloud-public-key", "langfuse-cloud-secret-key"])
      expect(keyring).toContain(`\`${service}\``);
    for (const stale of [
      "warden-openrouter-api-key",
      "warden-langfuse-public-key",
      "warden-langfuse-secret-key",
    ])
      expect(keyring).not.toContain(stale);
    expect(keyring).toMatch(/`openrouter`[^)]*shared across the owner's projects/);
  });

  it("says the chat eval reads OpenRouter's models list with no data sent (#1082)", () => {
    expect(leaves.replace(/\s+/g, " ")).toMatch(/OpenRouter's models list[^.]*no data sent/);
  });
});
