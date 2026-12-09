// Warden's drawn marks (spec #1448): the shield with a tick, which the app header's brand and the signed-out landing
// bar both show, and the sidebar's page icons. Each is decoration beside a word that names it, so each is hidden from
// screen readers and drawn in `currentColor`, taking its text's colour.
import type { ReactNode } from "react";
import { ME_PAGE } from "./landing.ts";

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
 * Each page's icon, by its header path, as the prototype drew them (`prototypes/restyle/restyle.css`, branch
 * prototype/job-board-design): Findings a shield with an exclamation mark, Overview a house, Products a box, People two
 * people, Setup a gear, Me one person.
 */
const PAGE_ICONS: Record<string, ReactNode> = {
  "/findings": (
    <>
      <path d="M12 3l8 3v6c0 4.5-3.4 8-8 9-4.6-1-8-4.5-8-9V6z" />
      <path d="M12 8v5M12 16h.01" />
    </>
  ),
  "/overview": (
    <>
      <path d="M4 11l8-7 8 7v9H4z" />
      <path d="M10 20v-5h4v5" />
    </>
  ),
  "/products": (
    <>
      <path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z" />
      <path d="M4 7.5l8 4.5 8-4.5M12 12v9" />
    </>
  ),
  "/people": (
    <>
      <circle cx="9" cy="8" r="3.5" />
      <path d="M2.5 20c.6-3.5 3.2-5.5 6.5-5.5s5.9 2 6.5 5.5" />
      <path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14.8c2 .7 3.2 2.4 3.5 5.2" />
    </>
  ),
  "/setup": (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 2.5v3M12 18.5v3M4.2 6.5l2.6 1.5M17.2 16l2.6 1.5M4.2 17.5l2.6-1.5M17.2 8l2.6-1.5" />
    </>
  ),
  [ME_PAGE]: (
    <>
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21c.8-4 4-6.5 8-6.5s7.2 2.5 8 6.5" />
    </>
  ),
};

/** The icon before a page link's label, for the page at `path`; nothing for a path with none. */
export function PageIcon({ path }: { path: string }) {
  const drawing = PAGE_ICONS[path];
  if (drawing === undefined) return null;
  return (
    <svg
      className="page-icon"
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
      {drawing}
    </svg>
  );
}
