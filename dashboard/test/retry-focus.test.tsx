// `useRetryFocus`, the one hook behind every card's and page's Retry (#510, #714, #747), tested once here rather than
// per section, through the shared `CallRefused` that shows its Retry: a press asks again once and holds Retry busy
// until its answer, and that answer moves focus only when the press was for this call, focus is still free, and the
// session hasn't ended.
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef } from "react";
import { describe, expect, it, vi } from "vitest";
import { CallRefused, useRetryFocus } from "../src/warden-call.tsx";
import { focusedElsewhere } from "./fake-api.ts";

type Answer = { kind: "read" } | { kind: "failed"; id: number } | { kind: "session-ended" };

/** A card with a heading, an element of its own to fall back to, and CallRefused's Retry while its answer is a failure. */
function Card({
  call,
  result,
  refresh,
  ownFallback = false,
}: {
  call: unknown;
  result: Answer | "loading";
  refresh: () => void;
  ownFallback?: boolean;
}) {
  const own = useRef<HTMLDivElement>(null);
  const retry = useRetryFocus<Answer, HTMLDivElement>(
    call,
    result,
    refresh,
    ownFallback ? own : undefined,
  );
  return (
    <>
      <div
        role="heading"
        aria-level={4}
        tabIndex={-1}
        ref={ownFallback ? undefined : retry.fallbackRef}
      >
        Card
      </div>
      <div role="table" aria-label="The caller's own" tabIndex={-1} ref={own} />
      {result !== "loading" && (
        <CallRefused result={result} retryable={{ failed: "It failed" }} retry={retry} />
      )}
    </>
  );
}

const failed = (id = 1): Answer => ({ kind: "failed", id });
const retryButton = () => screen.getByRole("button", { name: "Retry" });

/** The card after a failure, its Retry pressed from the keyboard. */
async function pressed(props: { ownFallback?: boolean } = {}) {
  const refresh = vi.fn();
  const first = failed();
  const shown = render(<Card call="a" result={first} refresh={refresh} {...props} />);
  retryButton().focus();
  await userEvent.keyboard("{Enter}");
  const answer = (result: Answer | "loading", call: unknown = "a") =>
    shown.rerender(<Card call={call} result={result} refresh={refresh} {...props} />);
  return { refresh, answer };
}

describe("useRetryFocus", () => {
  it("a press asks again once and holds Retry busy, aria-disabled but not disabled so it keeps focus (#695); another press while it waits asks nothing", async () => {
    const { refresh } = await pressed();
    expect(refresh).toHaveBeenCalledOnce();
    expect(retryButton()).toHaveAttribute("aria-busy", "true");
    expect(retryButton()).toHaveAttribute("aria-disabled", "true");
    expect(retryButton()).toBeEnabled();
    expect(retryButton()).toHaveFocus();

    await userEvent.keyboard("{Enter}");
    await userEvent.click(retryButton());
    expect(refresh).toHaveBeenCalledOnce();
    expect(retryButton()).toHaveFocus();
  });

  it("another failure straight after the press keeps focus on Retry, no longer busy", async () => {
    const { answer } = await pressed();
    answer(failed(2));
    expect(retryButton()).not.toHaveAttribute("aria-busy");
    expect(retryButton()).not.toHaveAttribute("aria-disabled");
    expect(retryButton()).toHaveFocus();
  });

  it("an answer that takes Retry away moves focus to the card's heading", async () => {
    const { answer } = await pressed();
    answer({ kind: "read" });
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Card" })).toHaveFocus();
  });

  it("an answer that takes Retry away moves focus to the caller's own element, when it names one", async () => {
    const { answer } = await pressed({ ownFallback: true });
    answer({ kind: "read" });
    expect(screen.getByRole("table", { name: "The caller's own" })).toHaveFocus();
  });

  it("focus moved elsewhere while Retry's ask waits stays there when the answer comes", async () => {
    const { answer } = await pressed();
    const elsewhere = focusedElsewhere();
    answer({ kind: "read" });
    expect(elsewhere).toHaveFocus();
  });

  it("a session that ended after the press moves no focus", async () => {
    const { answer } = await pressed();
    answer({ kind: "session-ended" });
    expect(document.body).toHaveFocus();
  });

  it("an answer for a new call (a new focus or Team) after the press moves no focus", async () => {
    const { answer } = await pressed();
    answer("loading", "b");
    answer({ kind: "read" }, "b");
    expect(document.body).toHaveFocus();
  });

  it.each<[string, Answer]>([
    ["an answer", { kind: "read" }],
    ["a failure", failed()],
  ])("the first ask answering %s, with no press, moves no focus", (_, result) => {
    const refresh = vi.fn();
    const shown = render(<Card call="a" result="loading" refresh={refresh} />);
    shown.rerender(<Card call="a" result={result} refresh={refresh} />);
    expect(document.body).toHaveFocus();
  });
});
