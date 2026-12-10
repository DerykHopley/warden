// The landing page (#1284): what a signed-out visitor sees at `/`, from the owner's approved prototype. The page is
// rendered alone; App.test.tsx covers where the app shows it, and e2e/landing.spec.ts what it does in a browser.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  DATA_DOC_PAGE_URL,
  NEW_ISSUE_URL,
  README_DOCS_URL,
  README_KEEPS_URL,
  REPO_URL,
} from "../src/install-cards.ts";
import { EMAIL_SIGN_IN } from "../src/SignedOutOverview.tsx";
import {
  LANDING_TOTALS,
  LANDING_VIDEO,
  SIGN_IN_CHOICE,
  SignedOutLanding,
  showsLandingBeforeClerk,
  showsSignedOutLanding,
} from "../src/SignedOutLanding.tsx";

describe("the landing page", () => {
  it("shows the headline, its second line apart, and the one-line summary", () => {
    render(<SignedOutLanding />);
    const headline = screen.getByRole("heading", { level: 1 });
    expect(headline).toHaveTextContent("Secure agents. Secure business.");
    expect(within(headline).getByText("Secure business.")).toHaveClass("landing-headline-second");
    // The glossary's terms, written as terms: Repos, Agent sessions, Dependencies.
    expect(
      screen.getByText(
        "Warden scans your Repos and Agent sessions for risky configuration, leaked secrets and vulnerable " +
          "Dependencies, then turns Findings into audit-ready evidence.",
      ),
    ).toHaveClass("landing-lede");
  });

  it("says the lede word for word in index.html's description and og:description, which a shared link shows (#1566)", () => {
    render(<SignedOutLanding />);
    const lede = document.querySelector(".landing-lede")?.textContent?.replace(/\s+/g, " ").trim();
    const head = new DOMParser().parseFromString(
      readFileSync(join(import.meta.dirname, "../index.html"), "utf8"),
      "text/html",
    ).head;
    const content = (selector: string) => head.querySelector(selector)?.getAttribute("content");
    expect(lede).toBeTruthy();
    expect(content('meta[name="description"]')).toBe(lede);
    expect(content('meta[property="og:description"]')).toBe(lede);
  });

  // Patch opens no Fix PR: a Patch Finding names the fixing version when the CVE data lists one (#1628).
  it("says in its New pill only what has shipped: Patch names the version that fixes each CVE (#1628)", () => {
    const { container } = render(<SignedOutLanding />);
    expect(screen.getByText("New").closest("p")).toHaveTextContent(
      "New Patch now names the version that fixes each CVE",
    );
    expect(container.textContent).not.toMatch(/opens Fix PRs|Opens a Fix PR/);
  });

  // Every copy of Sign in and Sign up: the bar's two (AccountLinks, #1291) and the closing band's Sign in (#1522);
  // e2e/landing.spec.ts checks which of the bar's shows.
  it("links Sign in to the sign-in choice, and Sign up and Scan your repos to Clerk's sign-in-or-up", () => {
    render(<SignedOutLanding />);
    for (const [name, href] of [
      ["Sign in", SIGN_IN_CHOICE],
      ["Sign up", EMAIL_SIGN_IN],
    ]) {
      const copies = screen.getAllByRole("link", { name });
      for (const link of copies) expect(link).toHaveAttribute("href", href);
    }
    // The hero's and the closing band's (#1522); the hero's is the screen's --accent action.
    const scans = screen.getAllByRole("link", { name: "Scan your repos" });
    expect(scans).toHaveLength(2);
    for (const link of scans) expect(link).toHaveAttribute("href", EMAIL_SIGN_IN);
    expect(scans[0]).toHaveClass("primary");
  });

  it("has one --accent action, Scan your repos: Sign in and Sign up are chip buttons", () => {
    const { container } = render(<SignedOutLanding />);
    expect(
      [...container.querySelectorAll(".landing-button.primary")].map((link) => link.textContent),
    ).toEqual(["Scan your repos"]);
    for (const name of ["Sign in", "Sign up"]) {
      for (const link of screen.getAllByRole("link", { name })) {
        expect(link).toHaveClass("landing-button");
        expect(link).not.toHaveClass("primary");
      }
    }
  });

  it("names the three modules in its nav, each an in-page link to its own section, with no Docs link (#1304)", () => {
    const { container } = render(<SignedOutLanding />);
    const nav = within(screen.getByRole("navigation", { name: "Warden" }));
    expect(
      nav.getAllByRole("link").map((link) => [link.textContent, link.getAttribute("href")]),
    ).toEqual([
      ["Guard", "#guard"],
      ["Patch", "#patch"],
      ["Vouch", "#vouch"],
    ]);
    // The bar's nav names the modules alone; Docs is the footer's (#1522).
    expect(nav.queryByRole("link", { name: "Docs" })).toBeNull();
    // Each link's section is named by the module and its tag (#1527): the bar has no room for the tag.
    for (const link of nav.getAllByRole("link")) {
      const section = container.querySelector(link.getAttribute("href")!);
      expect(section?.tagName).toBe("SECTION");
      expect(section).toHaveAccessibleName(new RegExp(`^${link.textContent} · `));
    }
  });

  // #1304 kept the nav and See how it works on the page, which goes to the video band since #1568; #1521's access line
  // adds the one link in the page's main part that leaves it for github.com, to the README's What Warden reads and
  // keeps, as the first-day path's keeps line does. The footer's links (#1522) are the others.
  it("points See how it works at the video band, and only What Warden reads and keeps and the footer's links at github.com (#1304, #1521, #1522, #1568)", () => {
    const { container } = render(<SignedOutLanding />);
    expect(screen.getByRole("link", { name: "See how it works" })).toHaveAttribute(
      "href",
      `#${LANDING_VIDEO.id}`,
    );
    expect(container.querySelector(`#${LANDING_VIDEO.id}`)).toHaveAccessibleName(
      LANDING_VIDEO.heading,
    );
    const links = [...container.querySelectorAll("a")];
    expect(links.length).toBeGreaterThan(1);
    expect(
      links
        .filter((link) => /github\.com/.test(link.getAttribute("href") ?? ""))
        .map((link) => [link.textContent, link.getAttribute("href")]),
    ).toEqual([
      ["What Warden reads and keeps", README_KEEPS_URL],
      ["What Warden reads and keeps", README_KEEPS_URL],
      ["What Warden stores", DATA_DOC_PAGE_URL],
      ["Docs", README_DOCS_URL],
      ["Source on GitHub", REPO_URL],
      ["Report a problem", NEW_ISSUE_URL],
    ]);
    expect(
      within(screen.getByRole("main"))
        .getAllByRole("link")
        .filter((link) => /github\.com/.test(link.getAttribute("href") ?? ""))
        .map((link) => link.textContent),
    ).toEqual(["What Warden reads and keeps"]);
  });

  it.each([
    [
      "guard",
      "Guard · AI agent and repo checks",
      "Guard watches the AI coding agents your team works with.",
      [
        "Scans each Repo for risky agent configuration, such as permission skips and secrets in agent settings.",
        "Records Claude Code sessions through an agent hook, with developers pseudonymised.",
        "Spot-checks sessions with the Judge and raises what it finds as Findings.",
      ],
    ],
    [
      "patch",
      "Patch · vulnerable Dependencies (CVEs)",
      "Patch matches your Products' Dependencies against known vulnerabilities.",
      [
        "Uses public CVE data (NVD, CISA KEV, EPSS, OSV), with no outside call while it runs.",
        "Ranks each Finding by severity, and flags vulnerabilities known to be exploited.",
        "Names the version that fixes it, when the CVE data lists one.",
      ],
    ],
    [
      "vouch",
      "Vouch · audit readiness",
      "Vouch turns Findings into evidence, Control by Control.",
      [
        "Checks VDA ISA (TISAX) Controls against your Scan coverage and open Findings.",
        "Gives each Control a Verdict with its reason, for a Lead to confirm or override.",
        "Answers one question on the Overview: are we ready for the audit?",
      ],
    ],
  ])(
    "explains %s in its own section: the heading, one-line summary and three bullets (#1304)",
    (id, heading, summary, bullets) => {
      render(<SignedOutLanding />);
      const section = screen.getByRole("region", { name: heading });
      expect(section).toHaveAttribute("id", id);
      const inside = within(section);
      expect(inside.getByRole("heading", { level: 2, name: heading })).toBeInTheDocument();
      expect(inside.getByText(summary, { selector: "p" })).toBeInTheDocument();
      expect(inside.getAllByRole("listitem").map((item) => item.textContent)).toEqual(bullets);
    },
  );

  it("puts What Warden catches after the totals strip, then the three module sections in nav order, then the closing band (#1304, #1522, #1528)", () => {
    const { container } = render(<SignedOutLanding />);
    const order = [...container.querySelectorAll("main > section")].map(
      (section) => section.id || section.getAttribute("aria-label") || section.className,
    );
    expect(order.slice(-6)).toEqual([
      "Warden so far",
      "landing-catches",
      "guard",
      "patch",
      "vouch",
      "landing-band",
    ]);
  });

  // #1566: the hero's card is an example Agent session the Judge catches; e2e/landing.spec.ts reads its words and its
  // moment in a browser.
  it("shows the example Agent session's two Findings in the Start here cards' severity pills, each with its Rule id", () => {
    render(<SignedOutLanding />);
    const example = within(screen.getByRole("region", { name: "Example Agent session" }));
    expect(example.getByRole("heading", { level: 2, name: "Agent session" })).toBeInTheDocument();
    expect(example.getByText("High")).toHaveClass("sev-pill", "sev-high");
    expect(example.getByText("Medium")).toHaveClass("sev-pill", "sev-medium");
    expect(example.getAllByRole("code").map((code) => code.textContent)).toEqual([
      "guard/agent-sends-secrets",
      "guard/agent-reads-secrets",
    ]);
    expect(screen.getByRole("button", { name: "Play again" })).toBeInTheDocument();
  });

  it("shows the four totals from LANDING_TOTALS, in order, under their line", () => {
    render(<SignedOutLanding />);
    const totals = within(screen.getByRole("region", { name: "Warden so far" }));
    expect(totals.getAllByRole("term").map((term) => term.textContent)).toEqual([
      "Teams",
      "Repos scanned",
      "Scans run",
      "Findings raised",
    ]);
    expect(totals.getAllByRole("definition").map((value) => value.textContent)).toEqual([
      "8",
      "48",
      "26",
      "74",
    ]);
    expect(totals.getByText(LANDING_TOTALS.line)).toBeInTheDocument();
    expect(LANDING_TOTALS.line).toBe("Totals as of December 2026 · in beta");
  });
});

describe("showsSignedOutLanding", () => {
  it.each([
    ["/", "", true],
    ["/", "?utm_source=discord", true],
    ["/", "?sign-in=choose", false],
    ["/", "?sign-in=email", false],
    ["/", "?__clerk_status=sign_up", false],
    ["/", "?__clerk_ticket=t", false],
    ["/", "?__clerk_db_jwt=x", false],
    ["/me", "", false],
    ["/findings", "", false],
    ["/device", "?code=ABCD", false],
    ["/sso-callback", "", false],
  ])("at %s%s: %s", (pathname, search, shows) => {
    expect(showsSignedOutLanding(pathname, search)).toBe(shows);
  });
});

// #1520: before Clerk loads, the landing shows at once at a landing address when Clerk's client cookie (`__client_uat`)
// holds no sign of a session: absent, or `0` as Clerk writes it once signed out. A timestamp means a session may be
// signed in, so the page waits for Clerk, as it did before. Clerk also writes the cookie under a suffixed name
// (`__client_uat_<suffix>`), and its backend counts a suffixed timestamp beside an unsuffixed `0` as a session it
// handles: a timestamp under either name waits for Clerk.
describe("showsLandingBeforeClerk", () => {
  const ADDRESSES = [
    ["/", "", true],
    ["/", "?utm_source=discord", true],
    ["/", "?sign-in=choose", false],
    ["/", "?__clerk_status=sign_up", false],
    ["/findings", "", false],
    ["/sso-callback", "", false],
  ] as const;
  const COOKIES = [
    ["no cookies", "", true],
    ["other cookies only", "theme=dark; x__client_uat=1765360000", true],
    ["__client_uat=0", "theme=dark; __client_uat=0", true],
    ["__client_uat=0 alone", "__client_uat=0", true],
    ["__client_uat set to a timestamp", "theme=dark; __client_uat=1765360000", false],
    ["__client_uat set to a timestamp, first", "__client_uat=1765360000; theme=dark", false],
    ["a suffixed timestamp alone", "theme=dark; __client_uat_AbCd1234=1765360000", false],
    [
      "__client_uat=0 and a suffixed timestamp",
      "__client_uat=0; __client_uat_AbCd1234=1765360000",
      false,
    ],
    ["a timestamp and a suffixed 0", "__client_uat=1765360000; __client_uat_AbCd1234=0", false],
    ["a suffixed 0 alone", "theme=dark; __client_uat_AbCd1234=0", true],
    ["__client_uat=0 and a suffixed 0", "__client_uat=0; __client_uat_AbCd1234=0", true],
  ] as const;
  const rows = ADDRESSES.flatMap(([pathname, search, atLanding]) =>
    COOKIES.map(([what, cookies, noSession]) => ({
      pathname,
      search,
      what,
      cookies,
      shows: atLanding && noSession,
    })),
  );
  it.each(rows)(
    "at $pathname$search with $what: $shows",
    ({ pathname, search, cookies, shows }) => {
      expect(showsLandingBeforeClerk(pathname, search, cookies)).toBe(shows);
    },
  );
});
