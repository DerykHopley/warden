// The Scan progress panel (spec #1275, story 8): under Setup's Scan now, one Scan's first line, its bar, a line per Repo
// and what it checks for, in `scanProgressView`'s words. It reads nothing itself, so Me's Scan step can show it too.
import type { ScanBody } from "@warden/contracts";
import { scanProgressView } from "./scan-progress.ts";

/**
 * With no Scan (`null`), only its status region, empty: a screen reader announces a live region's change, not one put
 * on the page already holding words, so the region waits on the page before a Scan gives it its first line. Keep it
 * rendered wherever a Scan may start.
 */
export function ScanProgressPanel({ scan }: { scan: ScanBody | null }) {
  const view = scan === null ? null : scanProgressView(scan);
  return (
    <div className={view === null ? undefined : "scan-progress"}>
      <p className="scan-progress-head" role="status">
        {view?.headline}
      </p>
      {view !== null && (
        <>
          <span
            className="scan-progress-bar"
            role="progressbar"
            aria-label="Scan progress"
            aria-valuemin={0}
            aria-valuemax={view.total}
            aria-valuenow={view.done}
            aria-valuetext={view.valueText}
          >
            <span className="scan-progress-fill" style={{ width: `${view.fill * 100}%` }} />
          </span>
          <ul className="scan-progress-repos" aria-label="Repos in this Scan">
            {view.lines.map((line) => (
              <li key={line.key}>
                {/* Only a Repo read in full is ticked in --ok: a part-read one's ✓ stays muted. */}
                <span
                  className={
                    line.outcome === "read" ? "scan-progress-mark ticked" : "scan-progress-mark"
                  }
                  aria-hidden="true"
                >
                  {line.mark}
                </span>
                <span>
                  <span className="scan-progress-ref">{line.ref}</span>
                  {line.words !== null && (
                    <>
                      {" "}
                      <span className="muted">{line.words}</span>
                    </>
                  )}
                </span>
              </li>
            ))}
          </ul>
          <p className="scan-progress-topics muted">{view.checkingFor}</p>
        </>
      )}
    </div>
  );
}
