// The Scan progress panel (spec #1275, story 8) on its own: how it draws `scanProgressView`'s words for a screen reader
// and the eye. Its words are tested below it (scan-progress.test.ts); where Setup shows it, in Setup.test.tsx.
import { render, screen, within } from "@testing-library/react";
import type { ScanBody } from "@warden/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ScanProgressPanel } from "../src/ScanProgressPanel.tsx";

const repo = (name: string) => ({ kind: "repo" as const, ref: `https://github.com/acme/${name}` });

const scan = (fields: Partial<ScanBody> = {}): ScanBody => ({
  id: "0b6f1e9c-2d1f-4c55-9a3e-7f1d2c3b4a5e",
  module: "guard",
  state: "done",
  assets: [repo("web"), repo("api")],
  rules: ["guard/secret-in-repo"],
  queued_at: "2026-12-08T09:00:00.000Z",
  started_at: "2026-12-08T09:00:20.000Z",
  ended_at: "2026-12-08T09:01:00.000Z",
  progress: {
    current: null,
    done: [
      { asset: repo("web"), outcome: "read", found: 2 },
      { asset: repo("api"), outcome: "partial", found: 0 },
    ],
  },
  ...fields,
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ScanProgressPanel", () => {
  it("with no Scan, is only its status region, empty, which then says a Scan's first line, so a screen reader announces it", () => {
    // A live region put on the page already holding words isn't read: the region waits empty, then its words change.
    const { rerender } = render(<ScanProgressPanel scan={null} />);
    const status = screen.getByRole("status");
    expect(status).toBeEmptyDOMElement();
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.queryByText(/^Checking for: /)).toBeNull();

    rerender(<ScanProgressPanel scan={scan({ state: "queued" })} />);
    expect(screen.getByRole("status")).toBe(status);
    expect(status).toHaveTextContent("Starting the Scan…");

    rerender(<ScanProgressPanel scan={scan()} />);
    expect(screen.getByRole("status")).toBe(status);
    expect(status).toHaveTextContent("Scan done.");
  });

  it("names its list of Repos, apart from Setup's repo list", () => {
    render(<ScanProgressPanel scan={scan()} />);

    expect(screen.getByRole("list", { name: "Repos in this Scan" })).toBeInTheDocument();
  });

  it("draws the ✓ of a Repo read in full in --ok, and a part-read Repo's ✓ muted", () => {
    render(<ScanProgressPanel scan={scan()} />);
    const marks = within(screen.getByRole("list", { name: "Repos in this Scan" }))
      .getAllByRole("listitem")
      .map((line) => line.querySelector(".scan-progress-mark")!);

    expect(marks.map((mark) => mark.textContent)).toEqual(["✓", "✓"]);
    expect(marks[0]).toHaveClass("ticked");
    expect(marks[1]).not.toHaveClass("ticked");
  });

  it("keeps two Repos of the Scan with one ref but different kinds apart", () => {
    const shared = "https://github.com/acme/web";
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    render(
      <ScanProgressPanel
        scan={scan({
          assets: [
            { kind: "repo", ref: shared },
            { kind: "product", ref: shared },
          ],
          progress: { current: null, done: [] },
        })}
      />,
    );

    expect(
      within(screen.getByRole("list", { name: "Repos in this Scan" })).getAllByRole("listitem"),
    ).toHaveLength(2);
    expect(error).not.toHaveBeenCalled();
  });
});
