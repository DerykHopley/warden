// The Ask Warden panel's rules (docs/design.md: Side panel, Chat context, Layout): its starting state by window width
// and a person's stored choice, what a change shows and what it chooses, how each state shows at a width, and the
// context line's view words.
import type { AuditCatalogue, AuditControl, Finding, FindingsView } from "@warden/contracts";
import type { RefObject } from "react";
import { MODULE_WORDS, SEVERITY_WORDS, STATUS_WORDS } from "./finding-words.ts";

/** A person's choice: closed (a button), floating over the page, or pinned beside it. */
export type PanelMode = "closed" | "floating" | "pinned";
const MODES: readonly PanelMode[] = ["closed", "floating", "pinned"];

/** The panel's state: its mode, and its width when pinned or floating. */
export type PanelState = { mode: PanelMode; width: number };

/** The pinned panel's width limits and default, and the divider's keyboard step, in pixels. */
export const PANEL_WIDTH = { min: 320, max: 680, default: 400, step: 24 } as const;

/** Under this window width an open panel fills the screen. */
const FULL_SCREEN_UNDER = 640;
/** From this window width the panel can be pinned. */
export const PIN_FROM = 1100;
/** Over this window width the panel starts pinned. */
const PINNED_OVER = 1600;

/** Where the person's choice is kept in `localStorage`. */
export const PANEL_STORAGE_KEY = "warden.askWardenPanel";

export const clampWidth = (width: number) =>
  Math.min(PANEL_WIDTH.max, Math.max(PANEL_WIDTH.min, Math.round(width)));

/** Whether `value` is a choice `startingPanel` takes: a known mode, and a whole width within the limits. */
function isPanelState(value: unknown): value is PanelState {
  if (typeof value !== "object" || value === null) return false;
  const { mode, width } = value as Record<string, unknown>;
  return (
    MODES.includes(mode as PanelMode) &&
    typeof width === "number" &&
    Number.isInteger(width) &&
    width >= PANEL_WIDTH.min &&
    width <= PANEL_WIDTH.max
  );
}

/**
 * The panel's state on load: the person's stored choice when it parses, else the width default (pinned over 1600px,
 * closed otherwise, at the default width). A stored value that doesn't parse, or a width outside the limits, is ignored.
 */
export function startingPanel(windowWidth: number, stored: string | null): PanelState {
  if (stored !== null) {
    try {
      const value: unknown = JSON.parse(stored);
      if (isPanelState(value)) return { mode: value.mode, width: value.width };
    } catch {
      // Not JSON: the width default.
    }
  }
  return {
    mode: windowWidth > PINNED_OVER ? "pinned" : "closed",
    width: PANEL_WIDTH.default,
  };
}

/**
 * The panel's state: what shows, and the person's latest choice (null until they make one), which is what's stored. An
 * automatic open (selecting a Finding) and a drag in progress change only what shows.
 */
export type PanelStore = { shown: PanelState; chosen: PanelState | null };

export type PanelAction =
  /** The person's choice of mode: it shows, and it's chosen. */
  | { type: "choose"; mode: PanelMode }
  /** A mode that shows without being chosen: a close that keeps a pinned choice. */
  | { type: "show"; mode: PanelMode }
  /** An automatic open (selecting a Finding): floating when closed, not chosen; an open panel stays as it is. */
  | { type: "open" }
  /** A width that shows (clamped) without being chosen: the divider while it's dragged. */
  | { type: "resize"; width: number }
  /** What shows becomes the person's choice: a drag's end, or a keyboard step after its resize. */
  | { type: "commit" }
  /**
   * A page's notice must be read: a panel over the page at `windowWidth` (floating, or full screen) closes, not chosen;
   * one pinned beside the page, or closed, stays as it is.
   */
  | { type: "uncover"; windowWidth: number };

export function panelReducer(store: PanelStore, action: PanelAction): PanelStore {
  switch (action.type) {
    case "choose": {
      const shown = { ...store.shown, mode: action.mode };
      return { shown, chosen: shown };
    }
    case "show":
      return { ...store, shown: { ...store.shown, mode: action.mode } };
    case "open":
      return store.shown.mode === "closed"
        ? panelReducer(store, { type: "show", mode: "floating" })
        : store;
    case "resize":
      return { ...store, shown: { ...store.shown, width: clampWidth(action.width) } };
    case "commit":
      return { ...store, chosen: store.shown };
    case "uncover":
      return coversPage(panelShownAs(store.shown.mode, action.windowWidth))
        ? panelReducer(store, { type: "show", mode: "closed" })
        : store;
  }
}

/** How a panel shows at a window width (`panelShownAs`). */
export type PanelShownAs = "closed" | "floating" | "pinned" | "full-screen";

/** How a mode shows at a window width: an open panel fills a phone's screen, and floats where pinning isn't offered. */
export function panelShownAs(mode: PanelMode, windowWidth: number): PanelShownAs {
  if (mode === "closed") return "closed";
  if (windowWidth < FULL_SCREEN_UNDER) return "full-screen";
  if (mode === "pinned" && windowWidth < PIN_FROM) return "floating";
  return mode;
}

/** The sidebar's width from 900px: the stylesheet's `--side-width` (panel-stylesheet.test.ts keeps the two in step). */
export const SIDE_WIDTH = 248;
/**
 * A floating panel's inset from the window's edges: the stylesheet's `--panel-inset` (panel-stylesheet.test.ts keeps
 * the two in step).
 */
export const PANEL_INSET = 16;
/**
 * The narrowest page column an open panel leaves from 1100px: a phone's width, the narrowest every page is checked at
 * (docs/design.md, Layout; #1503).
 */
const COLUMN_FLOOR = 390;

/**
 * The widest a panel in `mode` shows, at most 680px: from 1100px an open panel leaves the page column at least 390px
 * (the document's width less the sidebar, a floating panel's two insets, and the column), never under 320px. Under
 * 1100px (over the page, or full screen) and closed, no cap but the limit.
 *
 * `windowWidth` is the window's (the media queries'), which says how the panel shows; `pageWidth` is the document's
 * (its `clientWidth`: the window's less a classic scroll bar), which the frame lays the column and the panel out in.
 */
export function panelWidthCap(
  mode: PanelMode,
  windowWidth: number,
  pageWidth: number = windowWidth,
): number {
  const shownAs = panelShownAs(mode, windowWidth);
  if (windowWidth < PIN_FROM || (shownAs !== "floating" && shownAs !== "pinned"))
    return PANEL_WIDTH.max;
  const insets = shownAs === "floating" ? 2 * PANEL_INSET : 0;
  const room = pageWidth - SIDE_WIDTH - insets - COLUMN_FLOOR;
  return Math.min(PANEL_WIDTH.max, Math.max(PANEL_WIDTH.min, room));
}

/**
 * The width a panel shows: its stored width, capped from 1100px (`panelWidthCap`, which says what the two widths
 * are). The stored width itself never changes: a wider window shows it again.
 */
export function panelShownWidth(
  state: PanelState,
  windowWidth: number,
  pageWidth: number = windowWidth,
): number {
  return Math.min(state.width, panelWidthCap(state.mode, windowWidth, pageWidth));
}

/**
 * Whether a panel in `mode` hides the window's dock (Feedback and the closed button) at `windowWidth`: full screen, or
 * floating over the page under 1100px, as the stylesheet's `.ask-warden-dock` rules say.
 */
export function hidesDock(mode: PanelMode, windowWidth: number): boolean {
  const shownAs = panelShownAs(mode, windowWidth);
  return shownAs === "full-screen" || (shownAs === "floating" && windowWidth < PIN_FROM);
}

/** Whether a panel shown as `shownAs` covers the page (floating, or full screen): the panel `uncover` closes. */
export function coversPage(shownAs: PanelShownAs): boolean {
  return shownAs === "floating" || shownAs === "full-screen";
}

/**
 * A Control the Overview has focused (spec #341, slice 7a): its Catalogue, whose credit the card shows with its text,
 * and the Control as the Overview's row shows it.
 */
export type ControlFocus = {
  catalogue: AuditCatalogue;
  control: AuditControl;
  /** Clears the page's focus: the Control card's ✕. */
  clear: () => void;
  /** Asks the page's answer again: the card's read is newer than the row (`rowAgrees`). */
  refreshRow: () => void;
  /** The card stored a review of this Control, its Done words `done`: the page says so if the Control then goes. */
  onReviewed: (done: string) => void;
};

/** What a page is talking about: the panel's context line and detail card read it. */
export type PanelContext = {
  /** The view's words: the page, then each filter that isn't "all". */
  view: string[];
  /** The Finding the page has focused, or null. A page sets at most one of `focus` and `control`. */
  focus: Finding | null;
  /** The Control the page has focused, or null. */
  control: ControlFocus | null;
  /** Clears the page's focus: the detail card's ✕. */
  clearFocus: () => void;
  /** A decision or an approval in the detail card changed the focused Finding: the page asks for it again. */
  onFindingChanged: () => void;
  /** The server has no such Finding in the Team: the page says so, where it outlives the card, and asks again. */
  onFindingGone: () => void;
  /** The focused Finding's Unconfirmed-fix candidates, as the page's list holds them; empty without one. */
  candidates: Finding[];
  /** The focused Finding's Product name (`productName`); null with no focus, or for an Asset that isn't a Product. */
  productName: string | null;
  /** The focused Finding's Device name (`deviceName`); null with no focus, for an Asset that isn't a Device, or a
   * Device the page can't name (the card then says "a Device"). */
  deviceName: string | null;
};

/** A context callback with nothing to do: no focus to clear, or no Finding to ask for again. */
export const nothingToDo = () => {};

/** What the shell gives a page to talk to the panel. Both functions keep their identity across renders. */
export type PagePanel = {
  /** Tells the panel what the page is talking about; null (as the page unmounts) gives it back the page's name. */
  setContext: (context: PanelContext | null) => void;
  /** Opens the panel floating when it's closed; an open or pinned panel stays as it is. */
  open: () => void;
  /**
   * Closes a panel that covers the page (floating, or full screen), not stored, so a notice on it can be read. When
   * focus was in that panel, or in a pinned panel's detail card of the Control or Finding the notice says is gone
   * (the card goes with it), it moves to `notice` once the panel has closed, rather than falling to the page's body;
   * focus elsewhere stays where it is.
   */
  uncover: (notice?: RefObject<HTMLElement | null>) => void;
  /**
   * The page asks the panel to wait (an Admin's first-day path on Me, #945, #1358): true while the path shows, false
   * once it's gone. The panel waits until a Finding is focused, so the path is the one thing the first day offers.
   */
  setOwnChat?: (shown: boolean) => void;
};

/** The Findings page's view words: "Findings", then each filter that isn't "all", as status, severity, module. */
export function findingsViewWords(view: Pick<FindingsView, "status" | "severity" | "module">) {
  return [
    "Findings",
    ...(view.status === "all" ? [] : [STATUS_WORDS[view.status]]),
    ...(view.severity === "all" ? [] : [SEVERITY_WORDS[view.severity]]),
    ...(view.module === "all" ? [] : [MODULE_WORDS[view.module]]),
  ];
}

/** The closed panel's button: "Ask Warden", then "· 2 messages" once the person has sent any. */
export function askWardenLabel(sent: number): string {
  if (sent === 0) return "Ask Warden";
  return `Ask Warden · ${sent} ${sent === 1 ? "message" : "messages"}`;
}
