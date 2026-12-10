// The preview card a shared link shows (#1566), laid out at 1200×630 from the landing's own parts: on the left the
// shield and "Warden", the hero's two-line headline and a line saying what Warden does; on the right the example Agent
// session's final frame, without its meta line and its unflagged step (`StillSession`). It isn't part of the app:
// preview-card.html renders it, the browser tests' build alone includes that page, and e2e/preview-card.spec.ts checks
// it and, asked to, writes its screenshot to public/preview-card.png, the image the og: tags name.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { StillSession } from "./LandingSession.tsx";
import { ShieldMark } from "./marks.tsx";
import "./styles.css";

/** The preview card's line under the headline, in the owner's words of 2026-12-10. */
const PREVIEW_CARD_LINE = "Agent sessions and Repos, read for risk. Findings fixed by PR.";

function PreviewCard() {
  return (
    <main className="preview-card">
      <div className="preview-card-words">
        <p className="landing-mark">
          <ShieldMark size={30} />
          Warden
        </p>
        <h1 className="landing-headline">
          Secure agents. <span className="landing-headline-second">Secure business.</span>
        </h1>
        <p className="preview-card-line">{PREVIEW_CARD_LINE}</p>
      </div>
      <StillSession />
    </main>
  );
}

const root = document.getElementById("root");
if (root === null) throw new Error("preview-card.html has no #root element");

createRoot(root).render(
  <StrictMode>
    <PreviewCard />
  </StrictMode>,
);
