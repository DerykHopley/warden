// The path's card holding a step (#1390): an Admin's step 3 keeps the card while Me says it holds (a Scan under way,
// or its result), even once the start moves on, and only while it holds; and the line under the steps (#1401).
// Me.test.tsx shows the path on the page; these pin the hold and the line themselves.
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { FirstDayStartBody, Role } from "@warden/contracts";
import { createRef } from "react";
import { describe, expect, it } from "vitest";
import { firstDayPath } from "../src/first-day-path.ts";
import { FirstDayPath, type StepParts } from "../src/FirstDayPath.tsx";
import { README_KEEPS_URL } from "../src/install-cards.ts";

const AT_STEP_3: FirstDayStartBody = {
  productAdded: true,
  hasFinding: false,
  githubConnected: true,
  reposChosen: true,
  scanRun: false,
  invited: false,
  findingsSeen: false,
  inviteSkipped: false,
};
const SCANNED: FirstDayStartBody = { ...AT_STEP_3, scanRun: true };

function renderPath() {
  const headingRef = createRef<HTMLHeadingElement>();
  const path = (start: FirstDayStartBody, holds: boolean) => (
    <FirstDayPath
      role="admin"
      path={firstDayPath("admin", start)}
      reposChosen={start.reposChosen}
      headingRef={headingRef}
      busy={false}
      line={null}
      onHide={() => {}}
      parts={{ "first-scan": { holds } satisfies StepParts }}
    />
  );
  const view = render(path(AT_STEP_3, true));
  return {
    rerender: (start: FirstDayStartBody, holds: boolean) => view.rerender(path(start, holds)),
  };
}

const cardTitle = () => screen.getByRole("heading", { level: 3 }).textContent;

describe("a step that holds the card (#1390)", () => {
  it("keeps the card on step 3 while it holds, once the start moves on", () => {
    const { rerender } = renderPath();
    rerender(SCANNED, true);
    expect(cardTitle()).toBe("See your Findings");
  });

  it("lets the card go to where the path opens once the hold ends", () => {
    const { rerender } = renderPath();
    rerender(SCANNED, true);
    rerender(SCANNED, false);
    expect(cardTitle()).toBe("Invite your Team");
  });

  it("keeps a step the person picked after the hold ends", async () => {
    const { rerender } = renderPath();
    rerender(SCANNED, true);
    await userEvent.click(screen.getByRole("button", { name: /^See your Findings/ }));
    rerender(SCANNED, false);
    expect(cardTitle()).toBe("See your Findings");
  });
});

// The line under the steps (story 13, #1401): what Warden reads and keeps, linked to the README's section, for every
// Role, on every step and under a done path. It isn't a step, so the "Your steps" list keeps only the steps.
describe("the line under the steps (story 13, #1401)", () => {
  const NOTHING: FirstDayStartBody = {
    productAdded: false,
    hasFinding: false,
    githubConnected: false,
    reposChosen: false,
    scanRun: false,
    invited: false,
    findingsSeen: false,
    inviteSkipped: false,
  };
  const ALL_DONE: FirstDayStartBody = {
    ...NOTHING,
    githubConnected: true,
    reposChosen: true,
    scanRun: true,
    invited: true,
  };
  const KEEPS = "Read-only · keeps no copy of your code · uninstall any time.";

  function renderFor(role: Role, start: FirstDayStartBody) {
    render(
      <FirstDayPath
        role={role}
        path={firstDayPath(role, start)}
        reposChosen={start.reposChosen}
        headingRef={createRef<HTMLHeadingElement>()}
        busy={false}
        line={null}
        onHide={() => {}}
      />,
    );
  }

  const steps = () => screen.getByRole("list", { name: "Your steps" });
  /** The line's link's href, and whether the line sits outside the steps list; finding its words is the check. */
  const line = () => {
    const words = screen.getByText(KEEPS);
    const link = screen.getByRole("link", { name: "What Warden reads and keeps" });
    return {
      href: link.getAttribute("href"),
      outsideSteps: !steps().contains(words) && !steps().contains(link),
    };
  };
  const SHOWN = { href: README_KEEPS_URL, outsideSteps: true };

  it("shows an Admin the line and its link under the column on step 1 and on step 4, the list keeping four steps", async () => {
    renderFor("admin", NOTHING);
    expect(line()).toEqual(SHOWN);
    expect(within(steps()).getAllByRole("listitem")).toHaveLength(4);

    await userEvent.click(screen.getByRole("button", { name: /^Invite your Team/ }));
    expect(screen.getByRole("heading", { level: 3 }).textContent).toBe("Invite your Team");
    expect(line()).toEqual(SHOWN);
    expect(within(steps()).getAllByRole("listitem")).toHaveLength(4);
  });

  it.each(["member", "lead"] as const)(
    "shows a %s the same line, the list keeping two steps",
    (role) => {
      renderFor(role, NOTHING);
      expect(line()).toEqual(SHOWN);
      expect(within(steps()).getAllByRole("listitem")).toHaveLength(2);
    },
  );

  it("still shows the line once every required step is done, with You're set up", () => {
    renderFor("admin", ALL_DONE);
    expect(screen.getByRole("heading", { level: 3, name: "You're set up" })).toBeInTheDocument();
    expect(line()).toEqual(SHOWN);
    expect(within(steps()).getAllByRole("listitem")).toHaveLength(4);
  });
});

// #1533: a Member's and a Lead's step 1 waits on the Team's first Scan; an Admin's step 4 can be skipped.
describe("a waiting step and a skipped one (#1533)", () => {
  const START: FirstDayStartBody = { ...AT_STEP_3, productAdded: false, reposChosen: false };

  function renderFor(role: Role, start: FirstDayStartBody, parts: Record<string, StepParts> = {}) {
    render(
      <FirstDayPath
        role={role}
        path={firstDayPath(role, start)}
        reposChosen={start.reposChosen}
        headingRef={createRef<HTMLHeadingElement>()}
        busy={false}
        line={null}
        onHide={() => {}}
        parts={parts}
      />,
    );
  }
  const card = () => screen.getByRole("heading", { level: 3 }).closest("section")!;

  it("opens a Member's path at step 2 before a Scan; step 1 says it waits, with a secondary button and no Back", async () => {
    renderFor("member", START);
    expect(cardTitle()).toBe("Link your laptop");
    expect(screen.queryByRole("button", { name: /^Back to step/ })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: /^See your Team's Findings/ }));

    expect(within(card()).getByText("Step 1 of 2 · waiting")).toBeInTheDocument();
    expect(within(card()).getByText("Waiting on your Admin's first Scan.")).toBeInTheDocument();
    const button = within(card()).getByRole("link", { name: "See your Team's Findings" });
    expect(button).toHaveClass("secondary");
    expect(button).not.toHaveClass("primary");
    // Back goes where the path opens, step 2, never to the waiting step.
    await userEvent.click(within(card()).getByRole("button", { name: "Back to step 2" }));
    expect(cardTitle()).toBe("Link your laptop");
    expect(screen.queryByRole("heading", { name: "You're set up" })).not.toBeInTheDocument();
  });

  it("opens at step 1 once a Scan ran, with its primary button and no waiting line, until Findings are opened", () => {
    renderFor("lead", { ...START, scanRun: true });
    expect(cardTitle()).toBe("See your Team's Findings");
    expect(within(card()).getByText("Step 1 of 2")).toBeInTheDocument();
    expect(within(card()).queryByText(/Waiting on|Nothing to see yet/)).not.toBeInTheDocument();
    expect(within(card()).getByRole("link", { name: "See your Team's Findings" })).toHaveClass(
      "primary",
    );
    expect(screen.queryByRole("heading", { name: "You're set up" })).not.toBeInTheDocument();
  });

  it("offers an Admin It's just me for now beside Invite on People, which presses the step's skip", async () => {
    const pressed: string[] = [];
    renderFor(
      "admin",
      { ...START, githubConnected: true, reposChosen: true, scanRun: true },
      { invite: { skip: { label: "It's just me for now", onPress: () => pressed.push("skip") } } },
    );
    expect(cardTitle()).toBe("Invite your Team");
    const actions = within(card()).getByRole("link", { name: "Invite on People" }).parentElement!;

    const skip = within(actions).getByRole("button", { name: "It's just me for now" });
    expect(skip).toHaveClass("secondary");
    await userEvent.click(skip);

    expect(pressed).toEqual(["skip"]);
  });

  it("marks a skipped step 4 done with · skipped in the column, and shows You're set up", () => {
    renderFor("admin", {
      ...START,
      githubConnected: true,
      reposChosen: true,
      scanRun: true,
      inviteSkipped: true,
    });
    const step4 = screen.getByRole("button", { name: /^Invite your Team/ });
    expect(step4).toHaveTextContent(/^Invite your Team · skipped \(done\)$/);
    expect(screen.getByRole("heading", { level: 3, name: "You're set up" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "It's just me for now" })).not.toBeInTheDocument();
  });

  it("shows no · skipped once someone joined", () => {
    renderFor("admin", { ...SCANNED, invited: true, inviteSkipped: true });
    expect(screen.getByRole("button", { name: /^Invite your Team/ })).not.toHaveTextContent(
      /skipped/,
    );
  });
});
