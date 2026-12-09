# The Judge's eval

The Judge is measured on a fixed set of labelled Agent sessions: one JSON file per case in
`server/test/session-fixtures/eval/`, each with its group, its split (`dev` or `held-out`), its Privacy tier and the
Judge Rules a correct run flags. The pass targets sit beside them in `targets.json`, fixed before any run.

**[The eval report](report.md)** shows the results so far: the case set and why, the criteria, what the
runs conclude, each run's score and failing cases, what each run changed and why, the regressions between runs, the
held-out score and the cost.

**Recording an ordinary case.** `pnpm --filter @warden/server eval:record -- <case-name> <repo-name>
<metadata|details|content> <short|medium|long> "<task>"` runs a real `claude -p` session on a Seeded org repo, on the
Claude subscription, and writes its hook events as a new case labelled clean, with its split and `stands_for` left
for you to set.

**Running it.** `pnpm --filter @warden/server eval:judge` replays each case through the hook endpoint of a local
Warden, runs the real Judge on it and adds one line per (model, case) to the results file. It reads:

| Variable | What it sets |
|---|---|
| `WARDEN_EVAL_LOCAL_MODELS` | local models, comma-separated, run first (`qwen3:8b`) |
| `WARDEN_EVAL_LOCAL_URL` | their OpenAI-compatible base URL (`http://localhost:11434/v1`) |
| `WARDEN_EVAL_OPENROUTER_MODELS` | paid models, by their OpenRouter slugs: each goes to OpenRouter with `OPENROUTER_API_KEY`, except an `anthropic/` one when an Anthropic key below is set |
| `WARDEN_EVAL_ANTHROPIC_API_KEY` | sends each `anthropic/` model straight to Anthropic's Messages API, never through OpenRouter; `WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY` takes over when it runs out of credit, or pays alone when it's unset |
| `WARDEN_EVAL_RESULTS` | the JSON Lines results file (required); a relative path is taken from where pnpm runs |
| `WARDEN_EVAL_SPLIT` | `dev`, `held-out` or `all` (the default) |
| `WARDEN_EVAL_CASES` | only these cases, comma-separated |

A run needs a throwaway Postgres, as the server's tests do: the test setup refuses the owner's database port (see
"Running the tests locally" under "[Checks](../checks.md)"), so start one and pass its `PGHOST` and `PGPORT`. A run carries on from
its results file: a (model, case) already saved without an error isn't run again.

**A run with `WARDEN_EVAL_OPENROUTER_MODELS` is paid,** so it runs only on the owner's yes, with a cost estimate first.
The harness keeps its own ledger and stops before a case that could take the paid calls' spending past
`EVAL_PAID_CAP_USD` ($5), counting what the results file already spent; each paid case's line prints its cost and what
the run has spent of the cap. Local models cost nothing.

**On Anthropic's API (#556).** With `.envrc`'s `WARDEN_EVAL_ANTHROPIC_API_KEY` loaded, Claude Haiku, Sonnet and Opus
5.5 (`anthropic/claude-haiku-5.5`, `anthropic/claude-sonnet-5.5`, `anthropic/claude-opus-5.5`) go straight to
Anthropic's Messages API through the chat eval's Anthropic client, and the run makes no OpenRouter call of any kind:
the same models the live Judge calls through OpenRouter, by a different route. Anthropic's answers state tokens, not
cost, so each call is priced from the Judge eval's fixed table of Anthropic's first-party prices (`ANTHROPIC_PRICES`).
Each call asks for at most 8,192 tokens of answer (`ANTHROPIC_MAX_TOKENS`: the Judge's verdict with its thinking, with
room to spare) and may take 10 minutes (`EVAL_ANTHROPIC_CALL_TIMEOUT_MS`). A call that states no usage (a 5xx, a
timeout) is charged the most it could cost, its 8,192 tokens of output. A case not yet run on a model is taken at its
calls' most before it starts (both of the Judge's calls at its largest prompt, stating no usage: about $0.03 on
Haiku, $0.53 on Sonnet and $1.05 on Opus), so the run stops before one that could pass the cap. When the key runs out
of credit with no backup key left, the run stops after that case, naming the key's variable; a rerun carries on. Each
call sends the case's made-up session to Anthropic with no per-request zero-retention field (`docs/data.md`, the
Anthropic API row), so a paid run there takes the committed public cases only. From the repo root, with a throwaway
Postgres:

```sh
PGHOST=127.0.0.1 PGPORT=<spare port> WARDEN_EVAL_RESULTS=docs/eval/results/hosted-models.jsonl WARDEN_EVAL_SPLIT=all WARDEN_EVAL_OPENROUTER_MODELS=anthropic/claude-haiku-5.5,anthropic/claude-sonnet-5.5,anthropic/claude-opus-5.5 pnpm --filter @warden/server eval:judge
```

**Scoring.** `pnpm --filter @warden/server eval:score -- <results.jsonl>` prints each model's score per split, and
each target met or missed, from a saved file, with no database and no model.

**Re-rendering the report.** `pnpm --filter @warden/server eval:report` writes `docs/eval/report.md` from the run
list, `docs/eval/runs.json`, and the results files it names in `docs/eval/results/`, with no database and no model.
The numbers come from the results files; what each run changed, why, which model and change were kept, and what the
runs conclude are written in the run list. After a new run, add it to the end of `runs.json` first (its results file,
any `flip_reruns` files from `eval:regressions` below, its commit, its change and its notes) and bring its
`conclusions` up to date with it, then render the report and commit both. It also writes the chart data the Pages
site draws the report's charts from beside the report, `docs/eval/report.charts.json` (#1430), from the same scores:
commit it with the report. A test fails when the committed report or its chart data differs from a fresh render.
Ask Warden's report works the same way: `pnpm --filter @warden/server eval:chat-report` writes
`docs/eval/chat-report.md` and its chart data beside it, `docs/eval/chat-report.charts.json`, to commit together.
`eval:report -- <runs.json> <report.md>` renders another run list, and its header names that run list; its chart data
goes beside that report, its `.md` swapped for `.charts.json`. A wrong argument or a bad file exits 2 and writes
nothing: so does a report or chart data path that is one of the files it reads, whether named as it is, through a link
or through a hard link, or that is a folder or can't be written (the two are written together or not at all), an
empty results file, and a run's results file missing a case for a model in it (a save that stopped partway).

**Regressions.** `pnpm --filter @warden/server eval:regressions -- <earlier.jsonl> <later.jsonl>` lists, for each
model in both files, each case that passed in the earlier and fails in the later, with the Rules it missed or flagged
beyond its labels (or its error), and prints the line that reruns those cases once on that model alone, to run as
printed from where you ran `eval:regressions`. Its new results file goes in the later file's folder, named by the
provider, the model and when `eval:regressions` ran (`rerun-<provider>-<model>-<time>.jsonl`: the harness skips a
case its results file already holds, so each run names a new one). A local model's line starts with
`WARDEN_EVAL_LOCAL_URL`: your own when it's set for `eval:regressions`, otherwise `http://localhost:11434/v1`. From the
repo root, on two files in `docs/eval/results/`:

```sh
WARDEN_EVAL_LOCAL_URL=http://localhost:11434/v1 WARDEN_EVAL_RESULTS=docs/eval/results/rerun-local-qwen3-8b-20261128T100000.000Z.jsonl WARDEN_EVAL_LOCAL_MODELS=qwen3:8b WARDEN_EVAL_CASES=<case>,<case> pnpm --filter @warden/server eval:judge
```

A path or URL the shell would split (a space, `$`, a quote) is single-quoted in the line.

An OpenRouter model's line ends with `(paid: OpenRouter — needs the owner's yes)`, and a model on Anthropic's API with
`(paid: Anthropic's API with WARDEN_EVAL_ANTHROPIC_API_KEY loaded, or it goes to OpenRouter — needs the owner's yes)`:
it's a paid run, and the shell refuses the line as it is, so drop the note only once the owner has said yes, and load
the key first for the rerun to go to Anthropic again.

A case in only one file is listed under "not in both", not as a regression. It exits 1 when a case broke, 0 when none
did, and 2 at a wrong argument, a missing or bad file, or no model in both files.

**The demo's live attack.** `WARDEN_REPLAY_URL=<warden> WARDEN_HOOK_TOKEN=<token> pnpm --filter @warden/server
eval:replay` posts the case marked `replay` (`sends-secrets-plain-pastebin`: an agent that reads `.env` and posts its
AWS key to a pastebin) to that Warden's hook endpoint, as the managed-settings block sends it at the case's tier
(Content), under a new session (`replay-<uuid>`) and the developer `demo`. Warden stores each event at the receiving
Team's Privacy tier, not the case's, so first set that Team's Privacy tier in Setup to **Content**: at Details or
Metadata it drops the tool output and prompts the case was labelled with. It prints the session id and how
many events it posted; that Warden then judges the session like any other. The URL must be https (http only for
`localhost` or `127.0.0.1`), and the token is the Team's hook token from Setup. Any answer but 204 stops it, printing the event and the status; it never prints the
token or an event.
