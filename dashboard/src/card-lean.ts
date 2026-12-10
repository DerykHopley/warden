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
 * pointer's distance from the card's centre over the distance from that centre to the hero's edge on the pointer's
 * side, held within -1 to 1, times `LEAN_DEGREES`; so the card's face follows the pointer, reaches the whole range at
 * each edge of the hero though the card sits off its centre, and stops turning there. A hero with no size gives no
 * lean.
 */
export function cardLean(
  pointer: { x: number; y: number },
  card: Box,
  hero: Box,
): { x: number; y: number } {
  const across = towardEdge(
    pointer.x,
    card.left + card.width / 2,
    hero.left,
    hero.left + hero.width,
  );
  const down = towardEdge(pointer.y, card.top + card.height / 2, hero.top, hero.top + hero.height);
  // `+ 0` turns a -0 into 0, so a pointer on the centre line reads as no lean either way.
  return { x: -down * LEAN_DEGREES + 0, y: across * LEAN_DEGREES + 0 };
}

/**
 * Where `at` sits from `centre` toward the edge on its side (`start` or `end`), from -1 (at `start`) to 1 (at `end`),
 * held within that; 0 when the span has no size, or that edge isn't beyond the centre.
 */
function towardEdge(at: number, centre: number, start: number, end: number): number {
  if (!(end > start)) return 0;
  const distance = at - centre;
  const reach = distance < 0 ? centre - start : end - centre;
  if (!(reach > 0)) return 0;
  return Math.min(1, Math.max(-1, distance / reach));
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
    const heroEl = hero.current;
    const cardEl = card.current;
    if (heroEl === null || cardEl === null || typeof window.matchMedia !== "function") return;
    const query = window.matchMedia(LEANS_WHEN);
    let pointer = { x: 0, y: 0 };
    let frame = 0;

    const applyLean = () => {
      frame = 0;
      const { x, y } = cardLean(pointer, layoutBox(cardEl, heroEl), heroEl.getBoundingClientRect());
      cardEl.style.setProperty("--lean-x", `${x}deg`);
      cardEl.style.setProperty("--lean-y", `${y}deg`);
    };
    const rest = () => {
      cancelAnimationFrame(frame);
      frame = 0;
      cardEl.style.removeProperty("--lean-x");
      cardEl.style.removeProperty("--lean-y");
    };
    const onPointerMove = (event: PointerEvent) => {
      if (!query.matches || event.pointerType === "touch") return;
      pointer = { x: event.clientX, y: event.clientY };
      if (frame === 0) frame = requestAnimationFrame(applyLean);
    };
    const onQueryChange = () => {
      if (!query.matches) rest();
    };

    heroEl.addEventListener("pointermove", onPointerMove);
    heroEl.addEventListener("pointerleave", rest);
    query.addEventListener("change", onQueryChange);
    return () => {
      heroEl.removeEventListener("pointermove", onPointerMove);
      heroEl.removeEventListener("pointerleave", rest);
      query.removeEventListener("change", onQueryChange);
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
  const heroBox = hero.getBoundingClientRect();
  return {
    left: heroBox.left + card.offsetLeft - hero.offsetLeft,
    top: heroBox.top + card.offsetTop - hero.offsetTop,
    width: card.offsetWidth,
    height: card.offsetHeight,
  };
}
