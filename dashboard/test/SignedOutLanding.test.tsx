// The landing page (#1284): what a signed-out visitor sees at `/`, from the owner's approved prototype. The page is
// rendered alone; App.test.tsx covers where the app shows it, and e2e/landing.spec.ts what it does in a browser.
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { EMAIL_SIGN_IN } from "../src/SignedOutOverview.tsx";
import {
  LANDING_TOTALS,
  SIGN_IN_CHOICE,
  SignedOutLanding,
  showsSignedOutLanding,
} from "../src/SignedOutLanding.tsx";

describe("the landing page", () => {
  it("shows the headline, its second line apart, and the one-line summary", () => {
    render(<SignedOutLanding />);
    const headline = screen.getByRole("heading", { level: 1 });
    expect(headline).toHaveTextContent("Secure agents. Secure business.");
    expect(within(headline).getByText("Secure business.")).toHaveClass("landing-headline-second");
  });

  it("links Sign in to the sign-in choice, and Sign up and Scan your repos to Clerk's sign-in-or-up", () => {
    render(<SignedOutLanding />);
    expect(screen.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", SIGN_IN_CHOICE);
    expect(screen.getByRole("link", { name: "Sign up" })).toHaveAttribute("href", EMAIL_SIGN_IN);
    expect(screen.getByRole("link", { name: "Scan your repos" })).toHaveAttribute(
      "href",
      EMAIL_SIGN_IN,
    );
    expect(screen.getByRole("link", { name: "Scan your repos" })).toHaveClass("primary");
  });

  it("names the modules and Docs in its nav, each linking to the README on GitHub", () => {
    render(<SignedOutLanding />);
    const nav = within(screen.getByRole("navigation", { name: "Warden's modules" }));
    expect(nav.getAllByRole("link").map((link) => link.textContent)).toEqual([
      "Guard",
      "Patch",
      "Vouch",
      "Docs",
    ]);
    for (const link of nav.getAllByRole("link")) {
      expect(link.getAttribute("href")).toMatch(/^https:\/\/github\.com\/DerykHopley\/warden#/);
    }
  });

  it("shows three example Findings, one per severity, each with its word", () => {
    render(<SignedOutLanding />);
    const example = within(screen.getByRole("region", { name: "Findings" }));
    expect(example.getAllByRole("listitem")).toHaveLength(3);
    expect(example.getByText("Critical")).toHaveClass("sev-pill", "sev-critical");
    expect(example.getByText("High")).toHaveClass("sev-pill", "sev-high");
    expect(example.getByText("Medium")).toHaveClass("sev-pill", "sev-medium");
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
    expect(LANDING_TOTALS.line).toBe("Live totals, December 2026 · in beta");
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
