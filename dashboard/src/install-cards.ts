// What each of Warden's installs sees, changes and sends where, for the signed-out overview (spec #845, story 1). Each
// line says what docs/data.md says, in plain words, and no more: a docs test keeps `leavesFor` and the Leaves for
// lines in step with its "What leaves the machine" section.

export type InstallCard = {
  name: string;
  /** What the install can read. */
  sees: string;
  /** What it can change, or "Nothing". */
  changes: string;
  /**
   * Who it sends anything to, and what: one line, or one line a destination where one line would run long (the Agent
   * hook's, #1536), which the overview shows as a list.
   */
  leavesLines: readonly string[];
  /** The "What leaves the machine" bullets this card stands for, by their bold titles in docs/data.md. */
  leavesFor: readonly string[];
};

/** docs/data.md on GitHub, from its top: what Warden stores, how long, and what leaves the machine. */
export const DATA_DOC_PAGE_URL = "https://github.com/DerykHopley/warden/blob/main/docs/data.md";

/** docs/data.md's "What leaves the machine", on GitHub: the repo is public, and the link works without script. */
export const DATA_DOC_URL = `${DATA_DOC_PAGE_URL}#what-leaves-the-machine`;

/**
 * README.md's "What Warden reads and keeps", on GitHub, which the line under the first-day path's steps links (spec
 * #1275, story 13): a docs test keeps its fragment one of the README's headings.
 */
export const README_KEEPS_URL =
  "https://github.com/DerykHopley/warden/blob/main/README.md#what-warden-reads-and-keeps";

// The landing page's footer links (#1522), with DATA_DOC_PAGE_URL and README_KEEPS_URL: the repo is public, so each
// works without signing in.

/** README.md's "Docs" section on GitHub: a docs test keeps its fragment one of the README's headings. */
export const README_DOCS_URL = "https://github.com/DerykHopley/warden/blob/main/README.md#docs";

/** Warden's repository on GitHub. */
export const REPO_URL = "https://github.com/DerykHopley/warden";

/** A new issue in Warden's repository, to report a problem. */
export const NEW_ISSUE_URL = "https://github.com/DerykHopley/warden/issues/new";

/** The signed-out overview's cards, in its order. Guard Local's is a follow-up once spec #562 lands (decision 7). */
export const INSTALL_CARDS: readonly InstallCard[] = [
  {
    name: "Read-only GitHub App",
    sees: "The repos the Admin who links it can read, and their default branch's code, streamed in memory during a Scan.",
    changes: "Nothing.",
    leavesLines: [
      "GitHub only: Warden asks it for a token per repo, to read that repo's contents. The code isn't sent on.",
    ],
    leavesFor: ["GitHub"],
  },
  {
    name: "Write GitHub App",
    sees: "When an Admin links it, which of their repos they administer and how many repos it reaches, none of them stored. For a Fix PR, the Finding's one file and the head of the default branch, to branch from.",
    changes:
      "Only when someone opens a Fix PR: one branch, warden/fix-<Finding id>, one commit and one PR. Never the default branch.",
    leavesLines: [
      "GitHub, and for an unpinned MCP server's fix, a package's name only, to npm or PyPI.",
    ],
    leavesFor: ["GitHub", "npm and PyPI"],
  },
  {
    name: "Agent hook",
    sees: "Claude Code's events on the laptop, at the Team's Privacy tier.",
    changes: "Nothing on the laptop beyond its managed hook settings.",
    leavesLines: [
      "Warden: redacted on arrival, kept until judged: at most 7 days in the live database, and at most 15 days in any form, backups included.",
      "OpenRouter: the redacted events, for the Judge, routed to Anthropic only, under the operator's Anthropic account terms, never to a provider that collects data for training.",
      "Langfuse: metadata only, never content, for a Judge run on OpenRouter.",
      "A Team that sets its own Judge model sends the events to that model's URL instead, and nothing to OpenRouter or Langfuse.",
    ],
    leavesFor: ["OpenRouter", "Langfuse"],
  },
  {
    name: "Sign-in through Clerk and Discord",
    sees: "Clerk holds each person's name, email and sessions, and the Team's Organization. When someone creates a Team under the Team creation limit, Warden asks Discord once for their list of servers, and keeps none of it.",
    changes: "Nothing in Discord.",
    leavesLines: ["Clerk (in the United States) and Discord."],
    leavesFor: ["Clerk", "Discord"],
  },
];
