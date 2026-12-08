// The path's card holding a step (#1390): an Admin's step 3 keeps the card while Me says it holds (a Scan under way,
// or its result), even once the start moves on, and only while it holds. Me.test.tsx shows the path on the page; these
// pin the hold itself.
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { FirstDayStartBody } from "@warden/contracts";
import { createRef } from "react";
import { describe, expect, it } from "vitest";
import { firstDayPath } from "../src/first-day-path.ts";
import { FirstDayPath, type StepParts } from "../src/FirstDayPath.tsx";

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
