// The landing page's example Findings card leans toward the mouse (#1510; docs/design.md, Motion): from 1100px, with
// a mouse, the card turns a few degrees from its resting tilt toward the pointer as it moves over the hero, and eases
// back when it leaves. Decoration only: a transform, so no focus, layout or reading order changes.
import { useEffect, type RefObject } from "react";

/**
 * When the card leans: the window from 1100px (where it's tilted at all), a pointer that can hover and is fine (a mouse
 * or a trackpad, not touch), and no reduced motion. styles.css reads the lean under the same query, so the card stays
 * at rest outside it whatever the page has set.
 */
export const LEANS_WHEN =
  "(min-width: 1100px) and (hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)";

/** The most the card turns from its resting tilt, each way, about either axis, in degrees. */
export const LEAN_DEGREES = 4;

/** A box on screen, in the window's CSS pixels. */
export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * How far the card turns from its resting tilt for a pointer at `pointer` (window coordinates), in degrees: `x` added
 * to its `rotateX` (positive turns its face up), `y` to its `rotateY` (positive turns its face right). Each is the
 * pointer's distance from the card's centre over half the hero's width (or height), held within -1 to 1, times
 * `LEAN_DEGREES`; so the card's face follows the pointer, and stops turning at the range wherever the pointer goes. A
 * hero with no size gives no lean.
 */
export function cardLean(
  pointer: { x: number; y: number },
  card: Box,
  hero: Box,
): { x: number; y: number } {
  const across = reach(pointer.x - (card.left + card.width / 2), hero.width / 2);
  const down = reach(pointer.y - (card.top + card.height / 2), hero.height / 2);
  // `+ 0` turns a -0 into 0, so a pointer on the centre line reads as no lean either way.
  return { x: -down * LEAN_DEGREES + 0, y: across * LEAN_DEGREES + 0 };
}

/** `distance` over `half`, held within -1 to 1; 0 when `half` isn't a positive size. */
function reach(distance: number, half: number): number {
  if (!(half > 0)) return 0;
  return Math.min(1, Math.max(-1, distance / half));
}

/**
 * Leans `card` toward a mouse moving over `hero` while `LEANS_WHEN` matches: each move sets the card's `--lean-x` and
 * `--lean-y` (degrees, read by styles.css) at most once a frame. Leaving the hero, the query ceasing to match (the
 * window narrowed, reduced motion turned on) or the page closing clears them, so the card eases back to rest. A touch
 * is never followed, for a screen with both. Without `matchMedia` (jsdom) it does nothing.
 */
export function useCardLean(
  hero: RefObject<HTMLElement | null>,
  card: RefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    const area = hero.current;
    const leaning = card.current;
    if (area === null || leaning === null || typeof window.matchMedia !== "function") return;
    const leans = window.matchMedia(LEANS_WHEN);
    let pointer = { x: 0, y: 0 };
    let frame = 0;

    const lean = () => {
      frame = 0;
      const { x, y } = cardLean(pointer, layoutBox(leaning, area), area.getBoundingClientRect());
      leaning.style.setProperty("--lean-x", `${x}deg`);
      leaning.style.setProperty("--lean-y", `${y}deg`);
    };
    const rest = () => {
      cancelAnimationFrame(frame);
      frame = 0;
      leaning.style.removeProperty("--lean-x");
      leaning.style.removeProperty("--lean-y");
    };
    const move = (event: PointerEvent) => {
      if (!leans.matches || event.pointerType === "touch") return;
      pointer = { x: event.clientX, y: event.clientY };
      if (frame === 0) frame = requestAnimationFrame(lean);
    };
    const change = () => {
      if (!leans.matches) rest();
    };

    area.addEventListener("pointermove", move);
    area.addEventListener("pointerleave", rest);
    leans.addEventListener("change", change);
    return () => {
      area.removeEventListener("pointermove", move);
      area.removeEventListener("pointerleave", rest);
      leans.removeEventListener("change", change);
      rest();
    };
  }, [hero, card]);
}

/**
 * The card's box on screen as laid out, before its own transform: its offset from the hero's (both share an offset
 * parent, neither being positioned) placed at the hero's box, which nothing transforms. Its transformed box would move
 * with each lean and feed back into the next.
 */
function layoutBox(card: HTMLElement, hero: HTMLElement): Box {
  const area = hero.getBoundingClientRect();
  return {
    left: area.left + card.offsetLeft - hero.offsetLeft,
    top: area.top + card.offsetTop - hero.offsetTop,
    width: card.offsetWidth,
    height: card.offsetHeight,
  };
}
