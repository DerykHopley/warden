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
