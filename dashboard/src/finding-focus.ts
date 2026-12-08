// What a page whose Findings open in the detail card tells the Ask Warden panel (the Findings page, Me's Your sessions):
// its context, kept up to date and taken back as the page goes, and the notice it shows for a Finding the Team no
// longer has. One hook, so both pages answer the card alike.
import { useCallback, useEffect, useRef, useState } from "react";
import type { PagePanel, PanelContext } from "./panel.ts";

/**
 * The context a page gives the panel, less the two answers to the card that `usePanelFindingFocus` makes. `view` and
 * `candidates` keep their identity across renders (a constant, or `useMemo`): a new one each render would send the
 * context again each render.
 */
export type PageFindingContext = Omit<PanelContext, "onFindingChanged" | "onFindingGone">;

/**
 * Tells `panel` what the page shows and focuses, and keeps it told. A decision in the card asks again (`refresh`), so
 * the card and the page show the new Status. A decision on a Finding the Team no longer has sets `gone`, which the
 * page says in a notice held by `noticeRef`, since the card goes once the answer comes back without it: a panel over
 * the page closes so the notice can be read, focus in the panel moves to the notice (`uncover`), and the page asks
 * again. As the page goes (a Team switch, sign-out), its context goes with it.
 */
export function usePanelFindingFocus(
  panel: PagePanel,
  refresh: () => void,
  context: PageFindingContext,
) {
  const { setContext, uncover } = panel;
  const [gone, setGone] = useState(false);
  const noticeRef = useRef<HTMLParagraphElement>(null);
  const onFindingGone = useCallback(() => {
    setGone(true);
    uncover(noticeRef);
    refresh();
  }, [uncover, refresh]);
  const { view, focus, control, clearFocus, candidates, productName, deviceName } = context;
  useEffect(() => {
    setContext({
      view,
      focus,
      control,
      clearFocus,
      onFindingChanged: refresh,
      onFindingGone,
      candidates,
      productName,
      deviceName,
    });
  }, [
    setContext,
    view,
    focus,
    control,
    clearFocus,
    refresh,
    onFindingGone,
    candidates,
    productName,
    deviceName,
  ]);
  useEffect(() => () => setContext(null), [setContext]);
  return { gone, setGone, noticeRef };
}
