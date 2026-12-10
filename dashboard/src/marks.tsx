// Warden's drawn marks (spec #1448): the shield with a tick, which the app header's brand and the signed-out landing
// bar both show, the sidebar's page icons, and the Ask Warden panel header's tool icons. Each is decoration beside a
// word or on a button that names it, so each is hidden from screen readers and drawn in `currentColor`, taking its
// text's colour.
import type { ReactNode } from "react";

/** The shield with a tick, `size` pixels square, before "Warden". */
export function ShieldMark({ size = 22 }: { size?: number }) {
  return (
    <svg
      className="shield-mark"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      aria-hidden="true"
    >
      <path d="M12 2 4 5v6c0 5 3.5 9.5 8 11 4.5-1.5 8-6 8-11V5z" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  );
}

/**
 * The page icons, by name, as the prototype drew them (`prototypes/restyle/restyle.css`, branch
 * prototype/job-board-design): Findings a shield with an exclamation mark, Overview a house, Products a box, People two
 * people, Setup a gear, Me one person. Each header page names its own in App.tsx's page table, so a new page can't
 * leave its icon out.
 */
const PAGE_ICONS = {
  findings: (
    <>
      <path d="M12 3l8 3v6c0 4.5-3.4 8-8 9-4.6-1-8-4.5-8-9V6z" />
      <path d="M12 8v5M12 16h.01" />
    </>
  ),
  overview: (
    <>
      <path d="M4 11l8-7 8 7v9H4z" />
      <path d="M10 20v-5h4v5" />
    </>
  ),
  products: (
    <>
      <path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z" />
      <path d="M4 7.5l8 4.5 8-4.5M12 12v9" />
    </>
  ),
  people: (
    <>
      <circle cx="9" cy="8" r="3.5" />
      <path d="M2.5 20c.6-3.5 3.2-5.5 6.5-5.5s5.9 2 6.5 5.5" />
      <path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14.8c2 .7 3.2 2.4 3.5 5.2" />
    </>
  ),
  setup: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 2.5v3M12 18.5v3M4.2 6.5l2.6 1.5M17.2 16l2.6 1.5M4.2 17.5l2.6-1.5M17.2 8l2.6-1.5" />
    </>
  ),
  me: (
    <>
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21c.8-4 4-6.5 8-6.5s7.2 2.5 8 6.5" />
    </>
  ),
} satisfies Record<string, ReactNode>;

/** A page icon's name. */
export type PageIconName = keyof typeof PAGE_ICONS;

/** An 18px line icon, drawn in its text's colour on a 24-unit grid, as the page and panel tool icons are. */
function StrokeIcon({ className, children }: { className: string; children: ReactNode }) {
  return (
    <svg
      className={className}
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

/** The icon before a page link's label. */
export function PageIcon({ name }: { name: PageIconName }) {
  return <StrokeIcon className="page-icon">{PAGE_ICONS[name]}</StrokeIcon>;
}

/**
 * The Ask Warden panel header's tool icons (spec #1448, story 9), as the prototype drew them (`prototypes/restyle/
 * findings.html`, branch prototype/job-board-design): New chat a pencil, Clear chat a bin, Pin a pushpin. Pinned, the
 * pushpin's head is filled, so pinned and floating differ by shape, not only by the button's name.
 */
const pushpin = (head: "none" | "currentColor") => (
  <>
    <path d="M9 4h6l-1 6 3 3H7l3-3z" fill={head} />
    <path d="M12 13v7" />
  </>
);

const PANEL_TOOL_ICONS = {
  pencil: (
    <>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" />
    </>
  ),
  bin: (
    <>
      <path d="M3 6h18" />
      <path d="M8 6V4h8v2" />
      <path d="M6 6l1 14h10l1-14" />
      <path d="M10 11v5M14 11v5" />
    </>
  ),
  pushpin: pushpin("none"),
  "pushpin-filled": pushpin("currentColor"),
} satisfies Record<string, ReactNode>;

/** A panel tool icon's name. */
export type PanelToolIconName = keyof typeof PANEL_TOOL_ICONS;

/** The drawn tick before the landing's example Fix PR line (#1566), in its text's colour. */
export function TickMark() {
  return (
    <StrokeIcon className="tick-mark">
      <path d="m5 12.5 4.5 4.5L19 7.5" />
    </StrokeIcon>
  );
}

/** The icon a panel header's tool button shows in place of its name, which the button carries as its label. */
export function PanelToolIcon({ name }: { name: PanelToolIconName }) {
  return <StrokeIcon className="panel-tool-icon">{PANEL_TOOL_ICONS[name]}</StrokeIcon>;
}
