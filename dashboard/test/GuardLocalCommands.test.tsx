// Guard Local's two commands, shared by Me's Connect step and Setup's Laptop profiles (#1222), rendered alone: each has
// a Copy button that puts its exact command on the clipboard (#1688), with HookSection's words for a copy that took and
// one that didn't. Where the list sits on each page is MeConnectStep.test.tsx's and LaptopProfilesSection.test.tsx's.
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANT_COPY, COPIED } from "../src/clipboard.ts";
import { GuardLocalCommands } from "../src/GuardLocalCommands.tsx";

let writeText: ReturnType<typeof vi.fn<(text: string) => Promise<void>>>;
beforeEach(() => {
  writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});
afterEach(() => {
  cleanup();
  delete (navigator as Partial<Navigator> & { clipboard?: unknown }).clipboard;
});

const INSTALL = `curl -fsSL ${location.origin}/api/guard-local/install.sh | sh`;
const LOGIN = "guard-local login --team org_kauri";

function renderCommands(team = "org_kauri") {
  const view = render(
    <>
      <h3 id="install-heading">Install Guard Local</h3>
      <GuardLocalCommands team={team} labelledBy="install-heading" />
    </>,
  );
  return {
    ...view,
    steps: () => within(screen.getByRole("list", { name: "Install Guard Local" })),
  };
}
const copyInstall = () => screen.getByRole("button", { name: "Copy install command" });
const copyLogin = () => screen.getByRole("button", { name: "Copy login command" });

describe("GuardLocalCommands: copying a command", () => {
  it("has a Copy button in each step, beside its own command", () => {
    const { steps } = renderCommands();
    const [install, login] = steps().getAllByRole("listitem");
    if (!install || !login) throw new Error("two steps");
    expect(within(install).getByRole("button")).toBe(copyInstall());
    expect(within(login).getByRole("button")).toBe(copyLogin());
    expect(copyInstall()).toHaveAttribute("type", "button");
    expect(copyInstall()).toHaveClass("secondary");
  });

  it("writes each button's exact command to the clipboard, saying Copied. beside that button only", async () => {
    renderCommands();

    await userEvent.click(copyInstall());
    expect(writeText).toHaveBeenLastCalledWith(INSTALL);
    const [install, login] = screen.getAllByRole("listitem");
    if (!install || !login) throw new Error("two steps");
    expect(await within(install).findByRole("status")).toHaveTextContent(COPIED);
    expect(within(login).queryByText(COPIED)).toBeNull();

    await userEvent.click(copyLogin());
    expect(writeText).toHaveBeenLastCalledWith(LOGIN);
    expect(await within(login).findByRole("status")).toHaveTextContent(COPIED);
    expect(screen.getAllByText(COPIED)).toHaveLength(1);
    expect(writeText).toHaveBeenCalledTimes(2);
  });

  it("copies the new Team's login command after a Team switch, its old Copied. gone", async () => {
    const { rerender } = renderCommands();
    await userEvent.click(copyLogin());
    expect(await screen.findByText(COPIED)).toBeInTheDocument();

    rerender(
      <>
        <h3 id="install-heading">Install Guard Local</h3>
        <GuardLocalCommands team="org_rata" labelledBy="install-heading" />
      </>,
    );
    expect(screen.queryByText(COPIED)).toBeNull();
    await userEvent.click(copyLogin());
    expect(writeText).toHaveBeenLastCalledWith("guard-local login --team org_rata");
  });

  it("shows the select-by-hand line, not an error, in a browser with no clipboard", async () => {
    delete (navigator as Partial<Navigator> & { clipboard?: unknown }).clipboard;
    renderCommands();

    await userEvent.click(copyInstall());
    const [install] = screen.getAllByRole("listitem");
    if (!install) throw new Error("a step");
    expect(await within(install).findByRole("alert")).toHaveTextContent(CANT_COPY);
    expect(screen.queryByText(COPIED)).toBeNull();
    // The command is still there to select by hand.
    expect(within(install).getByText(INSTALL)).toBeInTheDocument();
  });

  it("shows the same line when the browser refuses the copy", async () => {
    writeText.mockRejectedValue(new DOMException("Denied", "NotAllowedError"));
    renderCommands();

    await userEvent.click(copyLogin());
    expect(await screen.findByRole("alert")).toHaveTextContent(CANT_COPY);
    expect(writeText).toHaveBeenCalledWith(LOGIN);
  });
});
