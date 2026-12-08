# Cohort feedback

What the first real users of Warden (a cohort on the live app) reported, and what Warden changed for each report.
There's one row for each GitHub issue labelled
[`cohort-feedback`](https://github.com/DerykHopley/warden/issues?q=label%3Acohort-feedback), open or closed: 17 as of
2026-12-08.

The repo is public, so this page names no one: no person, GitHub account, repo, Team or company. Each report is
described by what happened, in Warden's own words ([GLOSSARY.md](../GLOSSARY.md)), never by who said it.

## States

| State | Meaning | Rows |
| --- | --- | --- |
| Fixed and confirmed | The change is live, and the person who reported it tried it on live and it worked. | 2 |
| Fixed | The change is merged into `main` and released. | 6 |
| Being built | The change is part of work under way: a spec's integration branch, or an open PR. | 4 |
| Planned | The change is written up as a ticket, ready to build, and not started. | 0 |
| Idea | Kept in the idea pool (the `Next` milestone): not planned yet. | 5 |

## The feedback

| Issue | What was reported | What changed | State | PR |
| --- | --- | --- | --- | --- |
| [#1268](https://github.com/DerykHopley/warden/issues/1268) | After linking GitHub and granting write access, every Scan of the Team failed, with no reason given. One Repo was past the archive size limit, and that one Repo failed the whole Scan. | A Repo past the archive size limit is skipped, and the Scan reads and reconciles the Team's other Repos. Its error has its own name in the Scan's log. Setup saying why a Repo was skipped is a follow-up ([#1274](https://github.com/DerykHopley/warden/issues/1274)). | Fixed and confirmed | [#1276](https://github.com/DerykHopley/warden/pull/1276) |
| [#1273](https://github.com/DerykHopley/warden/issues/1273) | A follow-up to #1268: rather than skip a large Repo, scan it for what matters. | A Repo too large for its archive is read through its file tree, plus the agent settings files Guard's Rules read. Six per-file Rules run on it in full; the Rules that need the whole Repo are left out of what the Scan covered, so they never read as clean. The person who reported #1268 pressed Scan now on live again, and it worked. | Fixed and confirmed | [#1278](https://github.com/DerykHopley/warden/pull/1278) |
| [#966](https://github.com/DerykHopley/warden/issues/966) | A Team made through the sign-in provider's own form, not Warden's Name your Team page, showed in the Team switcher, but choosing it was a dead end: every page said the Team wasn't created on Warden. | The message now gives the way out: choose another Team in the Team switcher, make one with New Team, or ask a Team's Admin for an Invitation. New people are sent to Name your Team, and the provider's own Team creation is turned off. | Fixed | [#983](https://github.com/DerykHopley/warden/pull/983) |
| [#967](https://github.com/DerykHopley/warden/issues/967) | After installing the GitHub app, the Connect GitHub page read as asking to link the Repos again. The write app's Grant write access page did the same. | Both pages say GitHub installed the app, and that signing in with GitHub is the last step, and why: so Warden can check you manage that installation. | Fixed | [#987](https://github.com/DerykHopley/warden/pull/987) |
| [#968](https://github.com/DerykHopley/warden/issues/968) | After linking GitHub or granting write access, the page GitHub returns to gave no next step. | A link that started a Scan says Warden is scanning the Repos now and links to Findings. A write grant says to open a Fix PR from a Finding's card, and links to Findings. | Fixed | [#978](https://github.com/DerykHopley/warden/pull/978) |
| [#969](https://github.com/DerykHopley/warden/issues/969) | On Setup, the linked GitHub installation was a small line under the install link, so it was hard to tell GitHub was linked, or what to do next. | With an installation linked, Setup's GitHub section leads with "GitHub is linked", then the next step (Repos, then Findings). The install link reads "Install the GitHub app on another account". | Fixed | [#989](https://github.com/DerykHopley/warden/pull/989) |
| [#970](https://github.com/DerykHopley/warden/issues/970) | People offered a Role picker on the only Admin's row, though a Team needs an Admin and every change was refused. | The only Admin's row shows their Role as a word, with no picker. | Fixed | [#994](https://github.com/DerykHopley/warden/pull/994) |
| [#971](https://github.com/DerykHopley/warden/issues/971) | Products didn't say what a Product is, so a form with both Repo URLs and frameworks was unclear. | One line under the heading says what a Product is, and why it has Repo URLs and frameworks with their versions. | Fixed | [#996](https://github.com/DerykHopley/warden/pull/996) |
| [#1275](https://github.com/DerykHopley/warden/issues/1275) | New people felt overwhelmed: Me showed too much at once, and the header listed every page from the first minute. | A spec: Me's first day becomes one numbered path for each Role, each step saying what you'll get from it. The header shows only the pages the path has reached. A Scan shows its progress, Findings says what the last Scan checked, and a card with no Fix PR says why. | Being built | [#1286](https://github.com/DerykHopley/warden/pull/1286) (open) |
| [#1269](https://github.com/DerykHopley/warden/issues/1269) | A new Team couldn't tell which steps to take, in what order, or what result to expect. | Folded into spec #1275: one numbered first-day path for each Role, each step with what you'll get from it. | Being built | [#1286](https://github.com/DerykHopley/warden/pull/1286) (open) |
| [#982](https://github.com/DerykHopley/warden/issues/982) | A Scan is a black box: nothing says what it checked, what it covered, or why a Finding matters, and there's no choice of what to scan for. | Spec #1275 shows each Repo as a Scan checks it, and "What Warden checked" above Findings: the last Scan's Repos, its Rules by topic, and how many passed or found something. Choosing what to scan for, and a full Scan report, stay ideas. | Being built | [#1286](https://github.com/DerykHopley/warden/pull/1286) (open) |
| [#974](https://github.com/DerykHopley/warden/issues/974) | After granting write access, a Finding's card showed no Fix PR button, with no word on why. | In spec #1275, a Guard Finding's card with no Fix PR button says why in one line: the Finding isn't Open, Warden doesn't open Fix PRs for its Rule yet, or the Team hasn't granted write access. | Being built | [#1328](https://github.com/DerykHopley/warden/pull/1328) (into the spec), then [#1286](https://github.com/DerykHopley/warden/pull/1286) (open) |
| [#972](https://github.com/DerykHopley/warden/issues/972) | After marking one Finding a False positive, the same Rule's Findings in other files stayed Open after the next Scan. The ask: stack Findings of the same Rule, and mark them together. | Nothing yet. A False positive covers one Finding, as designed. Stacking Findings and deciding on many at once is in the idea pool. | Idea | None |
| [#973](https://github.com/DerykHopley/warden/issues/973) | Accepting a Finding's risk asks for a reason and a reopen date; both felt like they should be optional. | Nothing yet. An Accepted Finding keeps a reason and an expiry date by design. Defaults for them are in the idea pool. | Idea | None |
| [#975](https://github.com/DerykHopley/warden/issues/975) | "Open a Fix PR" stays under the Fix PR's link after it was opened, and reads as going to that PR. | Nothing yet. Hiding it needs Warden to know whether the Fix PR is still open on GitHub. | Idea | None |
| [#1270](https://github.com/DerykHopley/warden/issues/1270) | Ask Warden couldn't answer how Setup works. | Nothing yet. Answering how-to questions from Warden's own docs needs retrieval and its own eval cases, so it's a spec of its own. | Idea | None |
| [#1351](https://github.com/DerykHopley/warden/issues/1351) | Patch only knows a fixed list of AI frameworks, so a Team can't watch any other package or product, such as WordPress and its plugins. | Nothing yet. A live CVE lookup for any package or product is in the idea pool. | Idea | None |

## Keeping it current

When a `cohort-feedback` issue is filed, or its state changes, its row here changes in the same PR as the change, or
in a docs Fix soon after. The page on [Warden's site](https://derykhopley.github.io/warden/cohort-feedback.html) is
rebuilt from this file on each change to it on `main`.
