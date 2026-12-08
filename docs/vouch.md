# Vouch

Vouch answers "Are we ready for the audit?" on the Overview: **Yes**, when every Control of each Catalogue on is
reviewed with no Gap; **Not yet**, with how many Gaps there are and how many Controls wait for a review; or, with no
Catalogue on, that Warden can answer once Vouch checks the Team's Controls.

**What it checks.** An Admin turns VDA ISA 2027.1 on in Setup. Vouch judges four of its Controls, 1.3.3, 1.3.4, 4.1.3
and 5.2.4, from the Team's Findings under each Control's Rules: the Rule-to-Control map (`RULE_CONTROLS` in the Vouch
module) names the Guard and Patch Rules behind 1.3.3, 1.3.4 and 4.1.3, and 5.2.4 reads the Judge's Spot runs. For each
Rule it reads Scan coverage on the Team's held Repo Assets (a Guard Rule) or Products (a Patch Rule) over the last 30
days, and the Open Findings on them, and gives each Control a Verdict, Evidenced, Partly evidenced or Not evidenced,
with a one-line reason and the Findings it cites. Severity doesn't change a Verdict, and Accepted and False positive
Findings don't count against one. The Verdict is worked out on each read, never stored.

**Reviews.** A Lead or an Admin confirms or overrides each Verdict from its Control's card; Not applicable is given
only by override, and an override needs a reason. Every review is kept in an append-only log. A Control whose
worked-out Verdict has moved since its review reads "Changed since review" and waits for a review again. A Gap is a
reviewed Control at Not evidenced or Partly evidenced. The Team is Audit-ready when a Catalogue is on and every one of
its Controls has been reviewed.

**No model call, no outside call.** Vouch calls no model and no outside service: the Catalogue ships in the server
image (`server/src/modules/vouch/vda-isa-2027.1/`) and is read from there at start-up.

**What it stores** (`docs/data.md`, the Vouch rows): the Catalogue's text with its source and licence, in the image;
each Team's Catalogue choices (`team_catalogues`); and the review log (`control_reviews`). A Team's choices and reviews
are kept for the life of the Team.

**Credit and licence.** VDA ISA 2027.1 is © 2026 ENX Association, licensed under CC BY-ND 4.0
(<https://creativecommons.org/licenses/by-nd/4.0/>). The full credit, the licence and how its text was taken from the
ISA Excel are in `NOTICE.md` in the Vouch module's `vda-isa-2027.1` folder.
