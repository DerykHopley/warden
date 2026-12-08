// The Scan progress panel (spec #1275, story 8): under Setup's Scan now, one Scan's first line, its bar, a line per Repo
// and what it checks for, in `scanProgressView`'s words. It reads nothing itself, so Me's Scan step can show it too.
import type { ScanBody } from "@warden/contracts";
import { scanProgressView } from "./scan-progress.ts";

export function ScanProgressPanel({ scan }: { scan: ScanBody }) {
  const view = scanProgressView(scan);
  return (
    <div className="scan-progress">
      <p className="scan-progress-head" role="status">
        {view.headline}
      </p>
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
      <ul className="scan-progress-repos">
        {view.lines.map((line) => (
          <li key={line.ref}>
            <span
              className={line.mark === "✓" ? "scan-progress-mark ticked" : "scan-progress-mark"}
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
    </div>
  );
}
