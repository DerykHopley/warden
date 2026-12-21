// Feedback (#1712): the Feedback button's form, beside the Ask Warden button, sends a piece with the page it came from to `POST /api/feedback`, and says
// it was sent; the Feedback page lists every piece to an Operator, newest first as the server answers them, with the
// sender's email only when they ticked the box, and deletes one after a confirm. Anyone else gets the API's 404, and
// the page hands the address back to the shell, which shows what an unknown address shows. Each is rendered alone,
// with spy props; AppShell.test.tsx covers where the shell shows them.
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { FeedbackItem } from "@warden/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NOT_ANSWERING } from "../src/api.ts";
import { dayAndTimeWords } from "../src/date-words.ts";
import {
  DELETED_ACCOUNT,
  EMAIL_UNREAD,
  FEEDBACK_SENT,
  FeedbackButton,
  FeedbackPage,
  NOT_SHARED,
} from "../src/Feedback.tsx";
import { callsTo, deferred, fetchMock, json, noContent, serve } from "./fake-api.ts";

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  window.history.replaceState(null, "", "/findings");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const props = () => ({
  getToken: async () => "session-token" as string | null,
  onSessionEnded: vi.fn(),
  onNotFound: vi.fn(),
});

describe("FeedbackButton", () => {
  const feedbackButton = () => screen.getByRole("button", { name: "Feedback" });
  const textBox = () => screen.getByRole("textbox", { name: "Your Feedback" });
  const contactBox = () => screen.getByRole("checkbox", { name: "You can contact me about this" });
  const send = () => screen.getByRole("button", { name: "Send" });
  // The sent line has no role to find it by, so the test reads the one polite live region the button renders.
  const sentLine = () => document.querySelector('[aria-live="polite"]');

  async function openAndType(text: string, user = userEvent.setup()) {
    await user.click(feedbackButton());
    await user.type(textBox(), text);
    return user;
  }

  it("opens a form of a text box of at most 2,000 characters and an unticked contact box", async () => {
    render(<FeedbackButton {...props()} />);
    expect(feedbackButton()).toHaveAttribute("aria-expanded", "false");

    await userEvent.setup().click(feedbackButton());

    expect(feedbackButton()).toHaveAttribute("aria-expanded", "true");
    expect(textBox()).toHaveAttribute("maxLength", "2000");
    expect(textBox()).toHaveFocus();
    expect(contactBox()).not.toBeChecked();
  });

  it("sends the text, the page it's on and the tick box, then closes and says it was sent", async () => {
    const sent: unknown[] = [];
    serve({
      sendFeedback: (body) => {
        sent.push(body);
        return new Response(null, { status: 201 });
      },
    });
    window.history.replaceState(null, "", "/teams/new?from=switcher#top");
    render(<FeedbackButton {...props()} />);
    const user = await openAndType("Naming a Team took a while.");
    await user.click(contactBox());

    await user.click(send());

    expect(await screen.findByText(FEEDBACK_SENT)).toBeInTheDocument();
    expect(sent).toEqual([
      { text: "Naming a Team took a while.", page: "/teams/new", contactOk: true },
    ]);
    expect(screen.queryByRole("textbox", { name: "Your Feedback" })).not.toBeInTheDocument();
    expect(feedbackButton()).toHaveFocus();
  });

  // The sent line floats over the page's corner, so it doesn't stay there: a click or key takes it away, and its live
  // region stays in the page, empty, for the next send. Not one in its first 5 seconds, though: a screen reader speaks
  // a polite line once the person pauses, and one already gone at the next key (a Tab on from Feedback, or the screen
  // reader's own) was never spoken.
  it.each([
    {
      act: "a click",
      next: (user: ReturnType<typeof userEvent.setup>) => user.click(document.body),
    },
    { act: "a key", next: (user: ReturnType<typeof userEvent.setup>) => user.keyboard("{Tab}") },
  ])(
    "keeps the sent line through $act in its first 5 seconds, then takes it away at the next",
    async ({ next }) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        serve({ sendFeedback: () => new Response(null, { status: 201 }) });
        render(<FeedbackButton {...props()} />);
        const user = await openAndType(
          "Clear enough.",
          userEvent.setup({ advanceTimers: vi.advanceTimersByTime }),
        );
        await user.click(send());
        expect(await screen.findByText(FEEDBACK_SENT)).toBe(sentLine());

        await next(user);
        act(() => vi.advanceTimersByTime(4_900));
        await next(user);
        expect(sentLine()).toHaveTextContent(FEEDBACK_SENT);

        act(() => vi.advanceTimersByTime(100));
        expect(sentLine()).toHaveTextContent(FEEDBACK_SENT);
        await next(user);
        expect(sentLine()).toBeEmptyDOMElement();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // A live region, not a status: the button sits beside every page, and a page's own status line (an invitation's
  // sent line, Setup's) stays the page's one status, so a screen reader and a test each find it alone (#1712).
  it("keeps its sent line as a polite live region in the page from the start, with no status role", () => {
    render(<FeedbackButton {...props()} />);

    expect(sentLine()).toBeEmptyDOMElement();
    expect(sentLine()).toHaveAttribute("aria-atomic", "true");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("sends once for a double click", async () => {
    const answer = deferred<Response>();
    serve({ sendFeedback: () => answer.promise });
    render(<FeedbackButton {...props()} />);
    const user = await openAndType("Twice?");

    await user.dblClick(send());
    answer.resolve(new Response(null, { status: 201 }));

    expect(await screen.findByText(FEEDBACK_SENT)).toBeInTheDocument();
    expect(callsTo("/api/feedback")).toHaveLength(1);
  });

  it("shows the server's words for a refused piece, and keeps the text", async () => {
    serve({
      sendFeedback: () =>
        json(400, {
          error: "Feedback holds at most 2,000 characters; shorten it and send again",
        }),
    });
    render(<FeedbackButton {...props()} />);
    const user = await openAndType("Too long, the server says.");

    await user.click(send());

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Feedback holds at most 2,000 characters; shorten it and send again.",
    );
    expect(textBox()).toHaveValue("Too long, the server says.");
  });

  it("says when to send again past the hour's limit", async () => {
    serve({
      sendFeedback: () =>
        json(
          429,
          { error: "You can send 5 pieces of Feedback an hour" },
          { "Retry-After": "2501" },
        ),
    });
    render(<FeedbackButton {...props()} />);
    const user = await openAndType("A sixth.");

    await user.click(send());

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "You can send 5 pieces of Feedback an hour. Try again in 42 minutes.",
    );
  });

  it("says the server isn't answering when the send gets no answer", async () => {
    fetchMock.mockRejectedValue(new TypeError("offline"));
    render(<FeedbackButton {...props()} />);
    const user = await openAndType("Hello?");

    await user.click(send());

    expect(await screen.findByRole("alert")).toHaveTextContent(NOT_ANSWERING);
  });

  it("ends the session on a 401", async () => {
    serve({ sendFeedback: () => json(401, { error: "Not signed in" }) });
    const given = props();
    render(<FeedbackButton {...given} />);
    const user = await openAndType("Signed out?");

    await user.click(send());

    await vi.waitFor(() => expect(given.onSessionEnded).toHaveBeenCalledOnce());
  });

  it("closes on Cancel and on Esc, sending nothing, and hands focus back to the Feedback button", async () => {
    render(<FeedbackButton {...props()} />);
    const user = await openAndType("Never mind.");

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("textbox", { name: "Your Feedback" })).not.toBeInTheDocument();
    expect(feedbackButton()).toHaveFocus();

    await user.click(feedbackButton());
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("textbox", { name: "Your Feedback" })).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("FeedbackPage", () => {
  const ticked: FeedbackItem = {
    id: "0b6a3f9e-5f69-4a3e-9d5c-0c2a3f0a0001",
    text: "Ticked, and newest.",
    page: "/me",
    sentAt: "2026-12-15T10:30:00.000Z",
    contactOk: true,
    email: "ada@example.com",
    deletedAccount: false,
  };
  const unticked: FeedbackItem = {
    id: "0b6a3f9e-5f69-4a3e-9d5c-0c2a3f0a0002",
    text: "Not ticked.",
    page: "/findings",
    sentAt: "2026-12-14T09:00:00.000Z",
    contactOk: false,
    email: null,
    deletedAccount: false,
  };
  const unread: FeedbackItem = {
    id: "0b6a3f9e-5f69-4a3e-9d5c-0c2a3f0a0003",
    text: "Ticked, Clerk down.",
    page: "/overview",
    sentAt: "2026-12-13T08:00:00.000Z",
    contactOk: true,
    email: null,
    deletedAccount: false,
  };
  // #1725: its sender deleted their account, so the piece stays with no one linked to it.
  const unlinked: FeedbackItem = {
    id: "0b6a3f9e-5f69-4a3e-9d5c-0c2a3f0a0004",
    text: "From someone who left.",
    page: "/me",
    sentAt: "2026-12-12T07:00:00.000Z",
    contactOk: false,
    email: null,
    deletedAccount: true,
  };

  const pieces = () => screen.getAllByRole("article");

  it("lists every piece in the server's order, newest first: text, page, time, and the email only when ticked", async () => {
    serve({ feedback: () => json(200, { feedback: [ticked, unticked, unread] }) });

    render(<FeedbackPage {...props()} />);

    expect(await screen.findByRole("heading", { level: 1, name: "Feedback" })).toBeInTheDocument();
    await vi.waitFor(() => expect(pieces()).toHaveLength(3));
    const [first, second, third] = pieces().map((piece) => within(piece));
    expect(first!.getByText("Ticked, and newest.")).toBeInTheDocument();
    expect(first!.getByText("/me")).toBeInTheDocument();
    expect(first!.getByText(dayAndTimeWords(ticked.sentAt))).toBeInTheDocument();
    expect(first!.getByText("ada@example.com")).toBeInTheDocument();
    expect(second!.getByText("Not ticked.")).toBeInTheDocument();
    expect(second!.getByText(NOT_SHARED)).toBeInTheDocument();
    expect(second!.queryByText(/@/)).not.toBeInTheDocument();
    expect(third!.getByText(EMAIL_UNREAD)).toBeInTheDocument();
  });

  it("shows “deleted account” for a piece whose sender deleted their account (#1725)", async () => {
    serve({ feedback: () => json(200, { feedback: [unticked, unlinked] }) });

    render(<FeedbackPage {...props()} />);

    await vi.waitFor(() => expect(pieces()).toHaveLength(2));
    const [kept, left] = pieces().map((piece) => within(piece));
    expect(left!.getByText("From someone who left.")).toBeInTheDocument();
    expect(left!.getByText(DELETED_ACCOUNT)).toBeInTheDocument();
    expect(left!.queryByText(NOT_SHARED)).not.toBeInTheDocument();
    expect(kept!.queryByText(DELETED_ACCOUNT)).not.toBeInTheDocument();
  });

  it("says there's no Feedback yet for an empty list", async () => {
    serve({ feedback: () => json(200, { feedback: [] }) });

    render(<FeedbackPage {...props()} />);

    expect(await screen.findByText("No Feedback yet.")).toBeInTheDocument();
  });

  it("on the server's 404, an Admin's included, shows nothing of its own and hands the address back to the shell", async () => {
    serve({ feedback: () => json(404, { error: "Not found" }) });
    const pageProps = props();

    const { container } = render(<FeedbackPage {...pageProps} />);

    // Nothing names Feedback, its loading line included: the shell shows what an unknown address shows.
    expect(container).toBeEmptyDOMElement();
    await vi.waitFor(() => expect(pageProps.onNotFound).toHaveBeenCalledTimes(1));
    expect(container).toBeEmptyDOMElement();
  });

  it("deletes a piece after its confirm, and it's gone from the list", async () => {
    const deleted: string[] = [];
    serve({
      feedback: () => json(200, { feedback: [ticked, unticked] }),
      deleteFeedback: (id) => {
        deleted.push(id);
        return noContent();
      },
    });
    render(<FeedbackPage {...props()} />);
    await vi.waitFor(() => expect(pieces()).toHaveLength(2));
    const user = userEvent.setup();

    await user.click(within(pieces()[0]!).getByRole("button", { name: "Delete" }));
    const confirm = screen.getByRole("group", { name: "Delete this Feedback for good?" });
    expect(within(confirm).getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(deleted).toEqual([]);
    await user.click(within(confirm).getByRole("button", { name: "Delete" }));

    await vi.waitFor(() => expect(pieces()).toHaveLength(1));
    expect(deleted).toEqual([ticked.id]);
    expect(screen.queryByText("Ticked, and newest.")).not.toBeInTheDocument();
  });

  it("keeps the piece when its confirm is cancelled", async () => {
    serve({ feedback: () => json(200, { feedback: [ticked] }) });
    render(<FeedbackPage {...props()} />);
    await vi.waitFor(() => expect(pieces()).toHaveLength(1));
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Delete" }));
    await user.keyboard("{Escape}");

    expect(screen.queryByRole("group")).not.toBeInTheDocument();
    expect(screen.getByText("Ticked, and newest.")).toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE")).toEqual([]);
  });

  it("drops a piece another Operator already deleted", async () => {
    serve({
      feedback: () => json(200, { feedback: [ticked] }),
      deleteFeedback: () => json(404, { error: "Not found" }),
    });
    render(<FeedbackPage {...props()} />);
    await vi.waitFor(() => expect(pieces()).toHaveLength(1));
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Delete" }));
    await user.click(within(screen.getByRole("group")).getByRole("button", { name: "Delete" }));

    expect(await screen.findByText("No Feedback yet.")).toBeInTheDocument();
  });

  it("keeps the piece with a line when the delete gets no answer", async () => {
    serve({ feedback: () => json(200, { feedback: [ticked] }) });
    render(<FeedbackPage {...props()} />);
    await vi.waitFor(() => expect(pieces()).toHaveLength(1));
    fetchMock.mockRejectedValue(new TypeError("offline"));
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Delete" }));
    await user.click(within(screen.getByRole("group")).getByRole("button", { name: "Delete" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(NOT_ANSWERING);
    expect(screen.getByText("Ticked, and newest.")).toBeInTheDocument();
  });
});
