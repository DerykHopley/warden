// The Ask Warden panel (docs/design.md direction E: Side panel, Chat context, Layout, Motion): closed (a button),
// floating over the page, or pinned beside it with a divider that resizes it. The detail card for the page's focus sits
// above the chat, and the context line above the input. The chat asks about the Finding in focus (spec #1072, slice
// 2b-i): one question at a time, its answer streamed into Warden's message, which ends with a line for a cut-off,
// refused, failed or dropped answer, or holds a refusal's words in its place. With no Finding in focus it says so and
// asks nothing. The chat is kept by the shell (`useAskWardenChat`) so it outlives the panel, and empties when the Team
// changes. It starts with the person's latest conversation in the Team, read from the server; New chat and Clear chat
// in the header empty it (story 6, #1188).
import {
  useCallback,
  useEffect,
  useReducer,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { createPortal, flushSync } from "react-dom";
import type { Finding, Role } from "@warden/contracts";
import { askAboutTeam, type GetToken } from "./api.ts";
import {
  ASKING,
  askWardenInTeam,
  clearChat,
  LOAD_FAILED,
  loadConversation,
  NO_FINDING,
  startNewChat,
} from "./chat.ts";
import { ChatAnswer } from "./ChatAnswer.tsx";
import { ControlCard } from "./ControlCard.tsx";
import { DetailCard } from "./DetailCard.tsx";
import { shortId } from "./findings.ts";
import { PanelToolIcon, type PanelToolIconName } from "./marks.tsx";
import {
  askWardenLabel,
  coversPage,
  PANEL_STORAGE_KEY,
  PANEL_WIDTH,
  panelReducer,
  panelShownAs,
  panelShownWidth,
  panelWidthCap,
  PIN_FROM,
  startingPanel,
  type PagePanel,
  type PanelContext,
  type PanelMode,
  type PanelShownAs,
  type PanelState,
} from "./panel.ts";
import { useClerkUsers } from "./person-name.ts";
import { fetchProposals, type ProposalsResult } from "./proposals.ts";
import { useWardenCall } from "./warden-call.tsx";

/**
 * One message in the chat. Warden's has the text so far, the line it ended with (null while it's open, or when the text
 * stands as it is), whether it's still open (waiting or streaming), and whether its text is the model's answer, shown
 * as its Markdown subset (`ChatAnswer`), or Warden's own fixed words (the no-Finding reply, a refusal's), shown as text.
 * `feedback`: it ended at the asker's Total spending limit (#1710), so a Feedback button follows it.
 */
type ChatMessage =
  | { id: number; from: "person"; text: string }
  | {
      id: number;
      from: "warden";
      text: string;
      ending: string | null;
      busy: boolean;
      answer: boolean;
      feedback?: true;
    };

/**
 * The person's latest conversation, read once a Team: `unread` until its read answers (it starts once the shell knows
 * the Team), `done` once it's shown (or dropped, as New chat or Clear chat was pressed first), `failed` when it
 * couldn't be read.
 */
type Load = "unread" | "done" | "failed";

/** The panel header's two chat buttons. */
export type ChatChange = "new" | "clear";

/**
 * The chat, and the Team its messages are about: the latest conversation's read, the chat button whose call is
 * running, and the line a refused one left under the header.
 */
type Chat = {
  team: string | null;
  messages: ChatMessage[];
  load: Load;
  changing: ChatChange | null;
  notice: string | null;
};

const emptyChat = (team: string | null): Chat => ({
  team,
  messages: [],
  load: "unread",
  changing: null,
  notice: null,
});

function readStored(): string | null {
  try {
    return window.localStorage.getItem(PANEL_STORAGE_KEY);
  } catch {
    return null;
  }
}

function store(state: PanelState) {
  try {
    window.localStorage.setItem(PANEL_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Storage blocked: the choice lasts for this page only.
  }
}

/** The window's width, kept current as it resizes. */
function useWindowWidth(): number {
  const [width, setWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const onResize = () => setWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return width;
}

/** The document's width now: the window's less a classic scroll bar; jsdom, which lays nothing out, says 0. */
const readPageWidth = () => document.documentElement.clientWidth || window.innerWidth;

/**
 * The document's width (`readPageWidth`), the width the frame lays out in, kept current as the window resizes and as a
 * classic scroll bar comes or goes with the page's length (the root's box resizes then, the window doesn't).
 */
function usePageWidth(): number {
  const [width, setWidth] = useState(readPageWidth);
  useEffect(() => {
    const onResize = () => setWidth(readPageWidth());
    window.addEventListener("resize", onResize);
    const resizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(onResize);
    resizes?.observe(document.documentElement);
    return () => {
      window.removeEventListener("resize", onResize);
      resizes?.disconnect();
    };
  }, []);
  return width;
}

export type PanelControls = {
  /** What shows. Its width is the stored one; `shownWidth` is what the window has room for. */
  state: PanelState;
  /** The width that shows at the window's width now (`panelShownWidth`): it follows the window as it resizes. */
  shownWidth: number;
  /** The widest the panel shows at the window's width now (`panelWidthCap`): the divider's most. */
  widthCap: number;
  /** The person's choice of mode: it shows, and it's stored. */
  choose: (mode: PanelMode) => void;
  /** A mode that shows without being stored. */
  show: (mode: PanelMode) => void;
  /** A width that shows (clamped) without being stored: the divider while it's dragged. */
  resize: (width: number) => void;
  /** Stores what shows: a drag's end, or a keyboard step. */
  commit: () => void;
  /** Opens the panel floating when it's closed, without storing it; an open or pinned panel stays as it is. */
  openFloating: () => void;
  /** As the page's `uncover`, at the window's width now. */
  uncover: PagePanel["uncover"];
};

/**
 * Whether focus is in something that goes as a page's notice shows: the panel while it covers the page (`uncover`
 * closes it), or the panel's detail card of the Control or Finding that's gone, which goes even when the panel stays
 * pinned (#492). Focus in a pinned panel's chat input stays.
 */
function focusInWhatGoes(): boolean {
  const active = document.activeElement;
  if (active === null) return false;
  // The shell writes `data-shown` from `panelShownAs`.
  const shownAs = active.closest<HTMLElement>(".ask-warden")?.dataset.shown as
    PanelShownAs | undefined;
  if (shownAs === undefined) return false;
  // DetailCard (a Finding's) and ControlCard (a Control's) write `data-detail-card` on their root.
  return coversPage(shownAs) || active.closest("[data-detail-card]") !== null;
}

/**
 * The panel's state, for the shell: the width default or the person's stored choice on load. Each choice the person
 * makes is stored, so it wins over the width default next time; an automatic open and a drag in progress aren't.
 * Every function keeps its identity across renders.
 */
export function usePanelState(): PanelControls {
  const [{ shown, chosen }, dispatch] = useReducer(panelReducer, undefined, () => ({
    shown: startingPanel(window.innerWidth, readStored()),
    chosen: null,
  }));
  useEffect(() => {
    if (chosen !== null) store(chosen);
  }, [chosen]);

  const choose = useCallback((mode: PanelMode) => dispatch({ type: "choose", mode }), []);
  const show = useCallback((mode: PanelMode) => dispatch({ type: "show", mode }), []);
  const resize = useCallback((width: number) => dispatch({ type: "resize", width }), []);
  const commit = useCallback(() => dispatch({ type: "commit" }), []);
  const openFloating = useCallback(() => dispatch({ type: "open" }), []);
  // Focus in a panel that closes, or in a pinned panel's card that goes, would fall to the page's body: it goes to the
  // page's notice after the render the close brings (a notice set in the same update has rendered by then too). Each
  // uncover that moves focus is a new request, so the effect runs once for it, in the same render as the close.
  const [focusAfterUncover, setFocusAfterUncover] = useState<{
    notice: RefObject<HTMLElement | null>;
  } | null>(null);
  const uncover = useCallback((notice?: RefObject<HTMLElement | null>) => {
    setFocusAfterUncover(notice !== undefined && focusInWhatGoes() ? { notice } : null);
    dispatch({ type: "uncover", windowWidth: window.innerWidth });
  }, []);
  useEffect(() => {
    focusAfterUncover?.notice.current?.focus();
  }, [focusAfterUncover]);
  const windowWidth = useWindowWidth();
  const pageWidth = usePageWidth();
  const shownWidth = panelShownWidth(shown, windowWidth, pageWidth);
  const widthCap = panelWidthCap(shown.mode, windowWidth, pageWidth);
  return {
    state: shown,
    shownWidth,
    widthCap,
    choose,
    show,
    resize,
    commit,
    openFloating,
    uncover,
  };
}

export type AskWardenChat = {
  messages: ChatMessage[];
  /** Whether Warden's answer is open (waiting or streaming): one question at a time. */
  answering: boolean;
  /** Whether the person's latest conversation is still to be read, or being read. */
  loading: boolean;
  /** Whether it couldn't be read (LOAD_FAILED shows). */
  loadFailed: boolean;
  /** The chat button whose call is running, or null. */
  changing: ChatChange | null;
  /** The line a refused New chat or Clear chat left under the header, or null. */
  notice: string | null;
  /**
   * Adds the person's question and Warden's reply: the answer about `focus`, streamed in, or NO_FINDING with nothing
   * asked when no Finding is in focus. Nothing while an answer is open, or while New chat or Clear chat runs. A
   * question sent while the latest conversation's read is open is asked once that read answers.
   */
  send: (question: string, focus: Finding | null) => void;
  /**
   * New chat or Clear chat: sent once /api/me confirms the Team. Answered 204, the chat empties and it resolves true;
   * refused, its line shows and the messages stay, and a conversation still unread is read again. Nothing is sent while
   * an answer is open or either one runs.
   */
  change: (which: ChatChange) => Promise<boolean>;
};

/**
 * The chat, for the shell: kept above the panel, so an answer keeps streaming into its message while the panel isn't
 * there (an Admin's first day on Me hides it once the Finding's focus is cleared), and shows whole when it's back.
 * `team` is the active Organization: each message was about it (spec Q11), so a switch aborts the open answer and
 * empties the chat; the shell going (signing out) aborts it too. Once `teamKnown` (the shell's /api/me named `team`),
 * the person's latest conversation in it is read, whether the panel is open or not, and shows before any question
 * sent meanwhile (story 6). A read that answers after a Team switch, New chat or Clear chat shows nothing.
 */
export function useAskWardenChat({
  getToken,
  team,
  teamKnown,
  onSessionEnded,
}: {
  getToken: GetToken;
  team: string | null;
  teamKnown: boolean;
  onSessionEnded: () => void;
}): AskWardenChat {
  const [chat, setChat] = useState<Chat>(() => emptyChat(team));
  if (chat.team !== team) setChat(emptyChat(team));
  const current = chat.team === team ? chat : emptyChat(team);
  const { messages, changing } = current;
  const nextId = useRef(0);
  /** The open answer's request: aborted when the Team changes or the shell goes. */
  const answerRef = useRef<AbortController | null>(null);
  /**
   * The latest conversation's read, and its promise, settled once its answer is handled: dropped when the Team changes,
   * the shell goes, or a chat button is pressed.
   */
  const loadRef = useRef<{ controller: AbortController; read: Promise<void> } | null>(null);
  /** The chat button's call: its answer is dropped when the Team changes or the shell goes. */
  const changeRef = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      answerRef.current?.abort();
      loadRef.current?.controller.abort();
      loadRef.current = null;
      changeRef.current?.abort();
      changeRef.current = null;
    },
    [team],
  );
  const answering = messages.some((m) => m.from === "warden" && m.busy);

  // Read while the Team's conversation is unread and the shell knows the Team; one read at a time, and none while a chat
  // button runs. A press drops a read still open; a refused one leaves the conversation unread, so it's read again.
  const reading =
    teamKnown && team !== null && current.load === "unread" && current.changing === null;
  useEffect(() => {
    if (!reading || team === null || loadRef.current !== null) return;
    const controller = new AbortController();
    const read = loadConversation(getToken, team, controller.signal).then((result) => {
      if (loadRef.current?.controller !== controller) return;
      loadRef.current = null;
      const ended = (load: Load, loaded: ChatMessage[] = []) =>
        setChat((now) =>
          now.team === team ? { ...now, load, messages: [...loaded, ...now.messages] } : now,
        );
      switch (result.kind) {
        case "session-ended":
          ended("done");
          onSessionEnded();
          return;
        case "failed":
          ended("failed");
          return;
        case "loaded":
          ended(
            "done",
            result.turns.flatMap(({ question, answer }): ChatMessage[] => [
              { id: nextId.current++, from: "person", text: question },
              {
                id: nextId.current++,
                from: "warden",
                text: answer,
                ending: null,
                busy: false,
                answer: true,
              },
            ]),
          );
      }
    });
    loadRef.current = { controller, read };
  }, [reading, team, getToken, onSessionEnded]);

  const change = async (which: ChatChange): Promise<boolean> => {
    if (answering || changeRef.current !== null) return false;
    const controller = new AbortController();
    changeRef.current = controller;
    // A read still open would bring back turns from before the press. The conversation's load stays as it was: unread
    // until the press is done, so a refused one reads it again.
    loadRef.current?.controller.abort();
    loadRef.current = null;
    /** `change` applied to the chat when it's still this Team's: a switch since the press leaves the new one's alone. */
    const inTeam = (change: (now: Chat) => Chat) =>
      setChat((now) => (now.team === team ? change(now) : now));
    inTeam((now) => ({ ...now, changing: which, notice: null }));
    const result = await (which === "new" ? startNewChat : clearChat)(getToken, team);
    if (changeRef.current !== controller) return false;
    changeRef.current = null;
    switch (result.kind) {
      case "done":
        inTeam((now) => ({ ...now, messages: [], load: "done", changing: null }));
        return true;
      case "refused":
        inTeam((now) => ({ ...now, changing: null, notice: result.words }));
        return false;
      case "session-ended":
        inTeam((now) => ({ ...now, changing: null }));
        onSessionEnded();
        return false;
    }
  };

  const send = (question: string, focus: Finding | null) => {
    if (answering || changing !== null) return;
    const asked: ChatMessage = { id: nextId.current++, from: "person", text: question.trim() };
    if (focus === null) {
      const reply: ChatMessage = {
        id: nextId.current++,
        from: "warden",
        text: NO_FINDING,
        ending: null,
        busy: false,
        answer: false,
      };
      setChat((now) => ({ ...now, messages: [...now.messages, asked, reply] }));
      return;
    }
    const id = nextId.current++;
    setChat((now) => ({
      ...now,
      messages: [
        ...now.messages,
        asked,
        { id, from: "warden", text: "", ending: null, busy: true, answer: true },
      ],
    }));
    const controller = new AbortController();
    answerRef.current = controller;
    const update = (change: (message: ChatMessage & { from: "warden" }) => ChatMessage | null) =>
      setChat((now) => ({
        ...now,
        messages: now.messages.flatMap((m) => {
          if (m.id !== id || m.from !== "warden") return [m];
          const changed = change(m);
          return changed === null ? [] : [changed];
        }),
      }));
    // A read still open could find this answer already stored and show it again before the local copy: the question is
    // asked once the read has answered, so the read never holds it.
    const readFirst = loadRef.current?.read.catch(() => undefined) ?? Promise.resolve();
    void readFirst
      .then(() =>
        askWardenInTeam(
          getToken,
          focus.team,
          { finding_id: focus.id, question },
          {
            signal: controller.signal,
            onText: (piece) => {
              if (!controller.signal.aborted) update((m) => ({ ...m, text: m.text + piece }));
            },
          },
        ),
      )
      .then((result) => {
        if (answerRef.current === controller) answerRef.current = null;
        switch (result.kind) {
          case "aborted":
            return;
          case "session-ended":
            update(() => null);
            onSessionEnded();
            return;
          case "refused":
            update((m) => ({
              ...m,
              text: result.words,
              busy: false,
              answer: false,
              ...(result.feedback && { feedback: true }),
            }));
            return;
          case "answered":
            update((m) => ({
              ...m,
              ending: result.ending,
              busy: false,
              ...(result.feedback && { feedback: true }),
            }));
        }
      });
  };
  return {
    messages,
    answering,
    // Busy from the start, not only once the read is sent: a list that says it's settled before the shell knows the Team
    // would be read as the conversation being empty.
    loading: team !== null && current.load === "unread",
    loadFailed: current.load === "failed",
    changing,
    notice: current.notice,
    send,
    change,
  };
}

/** The panel header's chat buttons, in order, with their names and icons (story 9 of spec #1448). */
const CHAT_BUTTONS = [
  ["new", "New chat", "pencil"],
  ["clear", "Clear chat", "bin"],
] as const satisfies readonly (readonly [ChatChange, string, PanelToolIconName])[];

/** The header's Pin button, by whether the panel is pinned: its name, its icon and the mode a press chooses. */
const PIN_BUTTON = {
  pinned: { name: "Unpin", icon: "pushpin-filled", target: "floating" },
  unpinned: { name: "Pin", icon: "pushpin", target: "pinned" },
} as const satisfies Record<string, { name: string; icon: PanelToolIconName; target: PanelMode }>;

/** Not asked: the Proposals load while the detail card shows. */
const NOT_ASKED = { kind: "not-asked" } as const;

/** What the person does that ends the chat's hold on its newest message after the panel opens. */
const PERSON_ACTS = ["pointerdown", "keydown", "wheel", "touchstart"] as const;
/** What ends a mouse press in the panel's body: the button coming up, or a drag of selected text ending (#1515). */
const PRESS_ENDS = ["mouseup", "dragend"] as const;
/** Has `listener` hear each end of a press anywhere on the page, before the page's own listeners. */
function hearPressEnds(listener: () => void) {
  for (const type of PRESS_ENDS) document.addEventListener(type, listener, true);
}
/** Stops `listener` hearing the ends of a press: the pair of `hearPressEnds`. */
function stopHearingPressEnds(listener: () => void) {
  for (const type of PRESS_ENDS) document.removeEventListener(type, listener, true);
}

/** What Tab reaches: a link, an enabled form control, a summary, or anything with a tabindex of 0 or more. */
const TABBABLE =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex^="-"])';

/**
 * Whether Tab passes over the panel's body (#1233), by Chromium's rule for a scroll container, in every browser: while
 * it overflows and holds a control, it isn't a Tab stop of its own, as the arrow keys on that control scroll it, where
 * Firefox would add a stop with no ring or name. Otherwise the browser's own way holds: an overflowing body with no
 * control is a Tab stop in both, so the keyboard reaches the chat and its arrow keys scroll it.
 */
function tabSkipsBody(body: HTMLElement) {
  return body.scrollHeight > body.clientHeight && body.querySelector(TABBABLE) !== null;
}

export function AskWardenPanel(props: {
  panel: PanelControls;
  context: PanelContext;
  getToken: GetToken;
  /** The active Team: an answer about another is asked again, never shown. */
  team: string | null;
  /** The person's Role in the Team (null until /api/me answers): it picks the detail card's buttons. */
  role: Role | null;
  /** The signed-in person's user id: their own Proposals read "Asked by you". */
  userId: string | null;
  /** Ask /api/me again: the server said the person's Role is too low for a decision. */
  refreshMe: () => void;
  onSessionEnded: () => void;
  /** The chat, kept by the shell (`useAskWardenChat`), so it outlives the panel. */
  chat: AskWardenChat;
  /**
   * The shell's dock in the window's bottom-right corner, where the closed button goes, after the Feedback button
   * (#1712); nothing shows until it's mounted.
   */
  dock: HTMLElement | null;
  /** Opens the dock's Feedback form: the Feedback button after an answer at the Total spending limit (#1710). */
  onOpenFeedback: () => void;
}) {
  const { panel, context, getToken, team, onSessionEnded, chat } = props;
  const { messages, answering } = chat;
  const windowWidth = useWindowWidth();
  const shownAs = panelShownAs(panel.state.mode, windowWidth);
  const { byId, complete } = useClerkUsers();
  const clerkUsers = { byId, complete };
  const [draft, setDraft] = useState("");
  const buttonRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  /** Where focus goes once the next render lands: back to the closed button, or into the input. */
  const focusNext = useRef<"button" | "input" | null>(null);

  // The Proposals load whenever the detail card shows a newly focused Finding, so a Proposal asked since shows too.
  const cardFocus = shownAs === "closed" ? null : (context.focus?.id ?? null);
  const askProposals = useCallback(
    async (signal: AbortSignal) =>
      cardFocus === null
        ? NOT_ASKED
        : askAboutTeam(
            () => fetchProposals(getToken),
            (result) => (result.kind === "proposals" ? result.team : undefined),
            team,
            signal,
          ),
    [cardFocus, getToken, team],
  );
  const proposals = useWardenCall<ProposalsResult | typeof NOT_ASKED>(askProposals, onSessionEnded);

  // A sent message, each piece of Warden's reply, and the panel opening each jump the chat to its newest message's
  // bottom edge, with no smooth scroll, so reduced motion needs nothing of its own: an answer that ended while the
  // panel was closed shows when it opens. Opening the card or deciding in it doesn't scroll the chat.
  const bodyRef = useRef<HTMLDivElement>(null);
  const open = shownAs !== "closed";
  useEffect(() => {
    const body = bodyRef.current;
    if (open && body !== null && messages.length > 0) body.scrollTop = body.scrollHeight;
  }, [messages, open]);
  // What arrives after the panel opens (the card's Proposals, above the chat) keeps the chat at its newest message, until
  // the person does anything: a click, a key, a wheel or a touch.
  const hasMessages = messages.length > 0;
  useEffect(() => {
    const body = bodyRef.current;
    if (!open || body === null || !hasMessages || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      body.scrollTop = body.scrollHeight;
    });
    for (const child of Array.from(body.children)) observer.observe(child);
    const stop = () => {
      observer.disconnect();
      for (const type of PERSON_ACTS) document.removeEventListener(type, stop, true);
    };
    for (const type of PERSON_ACTS) document.addEventListener(type, stop, true);
    return stop;
  }, [open, hasMessages]);

  // Whether Tab passes over the body, measured again as what it holds changes or it or its contents change size.
  const [skipsBody, setSkipsBody] = useState(false);
  useEffect(() => {
    const body = bodyRef.current;
    if (!open || body === null) return;
    const measure = () => setSkipsBody(tabSkipsBody(body));
    const resizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    // The body, and each card and list in it (as the effect above watches them), however many there are now.
    const watchSizes = () => {
      resizes?.disconnect();
      resizes?.observe(body);
      for (const child of Array.from(body.children)) resizes?.observe(child);
    };
    watchSizes();
    measure();
    const changes = new MutationObserver(() => {
      watchSizes();
      measure();
    });
    changes.observe(body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["disabled", "href", "tabindex"],
    });
    return () => {
      changes.disconnect();
      resizes?.disconnect();
    };
  }, [open]);
  // A mouse press in a body Tab passes over doesn't focus it, as on a body with no tabindex: Tab then goes on from where
  // the person clicked, to the Message input, not (in Firefox) to the page's header. The press takes the tabindex off
  // until the button comes up, wherever it does. The press listens for that itself, not from an effect: Firefox sends a
  // tap's mouseup straight after its mousedown, before an effect would be set up (#1239). It takes the tabindex off at
  // once (flushSync), before the browser focuses what was pressed: Firefox's tap renders nothing between its mousedown
  // and mouseup, so the body would be focused with its tabindex on, and Tab would leave it for the page's header. A drag
  // of selected text ends with dragend, not mouseup, so the press ends with whichever comes first (#1515).
  const [pressed, setPressed] = useState(false);
  const endPress = useRef<(() => void) | null>(null);
  const press = () => {
    endPress.current?.();
    flushSync(() => setPressed(true));
    const released = () => {
      stopHearingPressEnds(released);
      endPress.current = null;
      setPressed(false);
    };
    endPress.current = released;
    hearPressEnds(released);
  };
  // A panel that goes mid-press stops listening for the press's end.
  useEffect(
    () => () => {
      const end = endPress.current;
      if (end !== null) stopHearingPressEnds(end);
    },
    [],
  );

  useEffect(() => {
    if (focusNext.current === "button") buttonRef.current?.focus();
    if (focusNext.current === "input") inputRef.current?.focus();
    focusNext.current = null;
  });

  const { choose, show } = panel;
  const mode = panel.state.mode;
  // Closing where pinning isn't offered keeps a pinned choice: the person chose pinned for a wider window.
  const close = useCallback(() => {
    focusNext.current = "button";
    if (mode === "pinned" && windowWidth < PIN_FROM) show("closed");
    else choose("closed");
  }, [mode, windowWidth, choose, show]);

  // Esc closes a floating (or full-screen) panel, wherever focus is, unless something else took it first or an input
  // method is composing.
  const overPage = shownAs === "floating" || shownAs === "full-screen";
  useEffect(() => {
    if (!overPage) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      close();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [overPage, close]);

  const sent = messages.filter((m) => m.from === "person").length;

  if (shownAs === "closed") {
    // The dock places the button: over the page's bottom right, or under 640px in a strip the page scrolls under.
    const button = (
      <button
        ref={buttonRef}
        type="button"
        className="secondary ask-warden-button"
        onClick={() => {
          focusNext.current = "input";
          choose("floating");
        }}
      >
        {askWardenLabel(sent)}
      </button>
    );
    return props.dock === null ? null : createPortal(button, props.dock);
  }

  function onSend(event: FormEvent) {
    event.preventDefault();
    if (draft.trim() === "" || answering || chat.changing !== null) return;
    setDraft("");
    // The question goes as typed (the server trims it and checks its length).
    chat.send(draft, context.focus);
    // Send disables while an answer is open, so focus stays in the input rather than falling to the page.
    if (context.focus !== null) focusNext.current = "input";
  }

  const proposalsShown =
    proposals.result === "loading" || proposals.result.kind === "not-asked"
      ? "loading"
      : proposals.result;
  const pin = PIN_BUTTON[shownAs === "pinned" ? "pinned" : "unpinned"];

  return (
    <aside
      className={`ask-warden ${shownAs}`}
      data-shown={shownAs}
      aria-labelledby="ask-warden-title"
    >
      {shownAs === "pinned" && (
        <Divider
          width={panel.shownWidth}
          max={panel.widthCap}
          onResize={panel.resize}
          onCommit={panel.commit}
        />
      )}
      <div className="panel-header">
        <h2 id="ask-warden-title">Ask Warden</h2>
        {CHAT_BUTTONS.map(([which, name, icon]) => (
          <button
            key={which}
            type="button"
            className="secondary icon-button panel-tool"
            aria-label={name}
            title={name}
            aria-busy={chat.changing === which}
            aria-disabled={answering || chat.changing !== null}
            onClick={() => {
              if (answering || chat.changing !== null) return;
              void chat.change(which).then((emptied) => {
                if (emptied) inputRef.current?.focus();
              });
            }}
          >
            <PanelToolIcon name={icon} />
          </button>
        ))}
        {windowWidth >= PIN_FROM && (
          <button
            type="button"
            className="secondary icon-button panel-tool"
            aria-label={pin.name}
            title={pin.name}
            onClick={() => choose(pin.target)}
          >
            <PanelToolIcon name={pin.icon} />
          </button>
        )}
        <button type="button" className="icon-button" aria-label="Close Ask Warden" onClick={close}>
          ✕
        </button>
      </div>
      {chat.notice !== null && (
        <p className="notice chat-notice" role="alert">
          {chat.notice}
        </p>
      )}
      <div
        className="panel-body"
        ref={bodyRef}
        tabIndex={skipsBody && !pressed ? -1 : undefined}
        onMouseDown={() => {
          if (skipsBody) press();
        }}
      >
        {context.focus !== null && (
          <DetailCard
            key={context.focus.id}
            finding={context.focus}
            proposals={proposalsShown}
            clerkUsers={clerkUsers}
            role={props.role}
            userId={props.userId}
            getToken={getToken}
            candidates={context.candidates}
            productName={context.productName}
            deviceName={context.deviceName}
            onRetryProposals={proposals.retry}
            onClear={() => {
              focusNext.current = "input";
              context.clearFocus();
            }}
            onFindingChanged={context.onFindingChanged}
            onFindingGone={context.onFindingGone}
            onProposalsChanged={proposals.refresh}
            refreshMe={props.refreshMe}
            onSessionEnded={onSessionEnded}
          />
        )}
        {context.control !== null && (
          <ControlCard
            key={`${context.control.catalogue.id} ${context.control.control.ref}`}
            focus={context.control}
            team={team}
            getToken={getToken}
            userId={props.userId}
            role={props.role}
            refreshMe={props.refreshMe}
            clerkUsers={clerkUsers}
            onClear={() => {
              focusNext.current = "input";
              context.control?.clear();
            }}
            onSessionEnded={onSessionEnded}
          />
        )}
        {chat.loadFailed && <p className="muted chat-load-failed">{LOAD_FAILED}</p>}
        <ol className="chat-messages" aria-label="Messages" aria-busy={chat.loading}>
          {messages.map((message) =>
            message.from === "person" ? (
              <li key={message.id} className="chat-message from-person" data-from="person">
                {message.text}
              </li>
            ) : (
              <li
                key={message.id}
                className="chat-message from-warden"
                data-from="warden"
                aria-busy={message.busy}
              >
                {message.busy && message.text === "" ? (
                  <p className="muted">{ASKING}</p>
                ) : (
                  <>
                    {message.answer ? (
                      <ChatAnswer text={message.text} streaming={message.busy} />
                    ) : (
                      message.text !== "" && <p>{message.text}</p>
                    )}
                    {message.ending !== null && <p>{message.ending}</p>}
                    {message.feedback && (
                      <button
                        type="button"
                        className="text-button chat-feedback"
                        onClick={props.onOpenFeedback}
                      >
                        Feedback
                      </button>
                    )}
                  </>
                )}
              </li>
            ),
          )}
        </ol>
      </div>
      <div className="panel-foot">
        <ContextLine context={context} />
        <form className="chat-form" onSubmit={onSend}>
          <input
            ref={inputRef}
            className="chat-input"
            aria-label="Message"
            autoComplete="off"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
          <button type="submit" className="primary" disabled={answering || chat.changing !== null}>
            Send
          </button>
        </form>
      </div>
    </aside>
  );
}

/**
 * What "this" means to the chat: "Talking about: 3f9a1c2e · view: Findings, Open, High", the focused Finding's short
 * id in mono, or a focused Control's ref ("Talking about: 1.3.3 · view: Overview"); without a focus "Talking about:
 * view: Findings, Open".
 */
export function ContextLine({ context }: { context: PanelContext }) {
  return (
    <p className="context-line">
      Talking about:{" "}
      {context.focus !== null && (
        <>
          <code>{shortId(context.focus.id)}</code> ·{" "}
        </>
      )}
      {context.control !== null && (
        <>
          <code>{context.control.control.ref}</code> ·{" "}
        </>
      )}
      view: {context.view.join(", ")}
    </p>
  );
}

/**
 * The pinned panel's divider: a focusable separator. Dragging it resizes the panel, stored when the drag ends; ← widens
 * and → narrows it by 24px from the width that shows, each step stored. Either way the width stays within 320px and
 * `max`, the cap that keeps the page column 390px (#1503), so what's stored is what showed; a key that can't change
 * the width (← at the cap, → at 320px) stores nothing, so a stored width wider than the cap stays for a wider window.
 */
function Divider({
  width,
  max,
  onResize,
  onCommit,
}: {
  /** The width that shows (`panelShownWidth`). */
  width: number;
  /** The widest it shows at the window's width (`panelWidthCap`). */
  max: number;
  onResize: (width: number) => void;
  onCommit: () => void;
}) {
  const [dragging, setDragging] = useState(false);

  function onKeyDown(event: KeyboardEvent) {
    const step = { ArrowLeft: PANEL_WIDTH.step, ArrowRight: -PANEL_WIDTH.step }[event.key];
    if (step === undefined) return;
    event.preventDefault();
    const next = Math.min(max, Math.max(PANEL_WIDTH.min, width + step));
    if (next === width) return;
    onResize(next);
    onCommit();
  }

  function endDrag() {
    if (!dragging) return;
    setDragging(false);
    onCommit();
  }

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize Ask Warden"
      aria-valuenow={width}
      aria-valuemin={PANEL_WIDTH.min}
      aria-valuemax={max}
      tabIndex={0}
      className="panel-divider"
      data-dragging={dragging ? "true" : undefined}
      onKeyDown={onKeyDown}
      // A drag selects no text on the page.
      onMouseDown={(event) => event.preventDefault()}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        setDragging(true);
      }}
      onPointerMove={(event) => {
        // The panel's right edge is the viewport's: its width is what lies right of the pointer, at most the cap.
        if (dragging) onResize(Math.min(max, document.documentElement.clientWidth - event.clientX));
      }}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
    />
  );
}
