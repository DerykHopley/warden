// The Findings page (story 9, docs/design.md direction E): a one-line summary, the five most urgent Open Findings as
// cards ("Start here"), then every Finding that matches the view in a table, with filter tabs. The view lives in the
// URL: a filter pushes a history entry, so Back and Forward step through views; selecting a Finding replaces the
// entry, so a reload or a shared link selects it again, and opens the Ask Warden panel as a click does.
import {
  atLeast,
  FindingsView,
  findingsViewPath,
  Module,
  Severity,
  startsScans,
  type Asset,
  type Finding,
  type FirstDayStartBody,
  type Level,
  type ListedRepoBody,
  type Product,
  type Role,
} from "@warden/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { askAboutTeam, type GetToken } from "./api.ts";
import type { PageProps } from "./App.tsx";
import { AssetRef } from "./AssetRef.tsx";
import { useBoundedCall } from "./bounded-wait.ts";
import { FINDING_GONE } from "./decisions.ts";
import { deviceName, fetchTeamDevicesInTeam, type DevicesResult } from "./devices.ts";
import { usePanelFindingFocus } from "./finding-focus.ts";
import {
  ASSET_KIND_WORDS,
  LEVEL_WORDS,
  MODULE_WORDS,
  SEVERITY_WORDS,
  STATUS_WORDS,
  UNCONFIRMED_FIX,
} from "./finding-words.ts";
import {
  assetLabel,
  checkedTotals,
  fetchCoverage,
  fetchFindings,
  inView,
  productName,
  ruleLine,
  rulesByTopic,
  scanLine,
  shortId,
  summaryLine,
  topFive,
  type CoverageResult,
  type FindingsResult,
  type LastScan,
} from "./findings.ts";
import { fetchRepos, REPOS_ANCHOR, type ReposResult } from "./github-setup.ts";
import { JOURNEY_ANCHOR } from "./overview.ts";
import { findingsViewWords } from "./panel.ts";
import { useClerkUsers } from "./person-name.ts";
import { fetchFirstDayStart, setFirstDayFact } from "./me.ts";
import { askProducts, writeInTeam, type ProductsResult } from "./products.ts";
import { SeverityPill } from "./SeverityPill.tsx";
import { CallRefused, TeamRefused, useWardenCall } from "./warden-call.tsx";

/** The view the address bar's query names; a value it doesn't know reads as that field's default. */
const viewInAddress = () =>
  FindingsView.parse(Object.fromEntries(new URLSearchParams(location.search)));

const here = () => location.pathname + location.search;

/** A page whose line under the summary reads no repos: a Member with Findings, or no Team. Never asks Warden. */
const REPOS_NOT_READ = { kind: "not-read" } as const;
type ReposRead = ReposResult | typeof REPOS_NOT_READ;

type Choice<V> = { value: V; label: string };

/** A Member's page's Devices read: no call, since only a Lead or an Admin reads them. */
const NOT_LEAD: DevicesResult = { kind: "not-admin" };

// The order the page offers them in: Open first, as the default.
const STATUS_CHOICES: Choice<FindingsView["status"]>[] = [
  { value: "open", label: STATUS_WORDS.open },
  { value: "accepted", label: STATUS_WORDS.accepted },
  { value: "fixed", label: STATUS_WORDS.fixed },
  { value: "false_positive", label: STATUS_WORDS.false_positive },
  { value: "all", label: "Every status" },
];
const SEVERITY_CHOICES: Choice<FindingsView["severity"]>[] = [
  { value: "all", label: "Any severity" },
  ...Severity.options.map((value) => ({ value, label: SEVERITY_WORDS[value] })),
];
const MODULE_CHOICES: Choice<FindingsView["module"]>[] = [
  { value: "all", label: "Any module" },
  ...Module.options.map((value) => ({ value, label: MODULE_WORDS[value] })),
];

/** Whether a first-day start says to send `findingsSeen`: the Team has had a Scan, and the person hasn't seen it yet. */
const findingsSeenDue = (start: FirstDayStartBody | null | undefined) =>
  start?.scanRun === true && !start.findingsSeen;

/**
 * The person's own first-day start, read once per page load and Team while `reads` holds: for the Findings page while
 * the shell reads none (the first day hidden, #1553). Null until it answers, and after a read that doesn't answer, or
 * one about a Team the person has since switched away from.
 */
function useOwnFirstDayStart(getToken: GetToken, team: string | null, reads: boolean) {
  const [own, setOwn] = useState<{ team: string | null; start: FirstDayStartBody } | null>(null);
  const readFor = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (!reads || readFor.current === team) return;
    readFor.current = team;
    void fetchFirstDayStart(getToken).then((answer) => {
      if (answer.kind === "first-day-start") setOwn({ team, start: answer.body });
    });
  }, [reads, getToken, team]);
  return own?.team === team ? own.start : null;
}

/**
 * Tells the server the person saw the Team's Findings (#1533), so a Member's and a Lead's first-day step 1 is done by
 * opening this page, not by the Team's Scan: once the Team has had a Scan and they haven't yet, once the Findings read
 * has answered with the list (`listed`: a failed or refused read showed them nothing), once per page load and Team.
 * While their first day shows, the shell's start says whether to; while it's hidden, the shell reads no start, so the
 * page reads the person's own start itself once the list loads, and a visit with the path hidden still counts when
 * they show it again (#1553). That one start read per Findings load while the path is hidden is the accepted cost; the
 * send, and its Team check, go only when the start says one is due. A failed read or send changes nothing; the next
 * page load sends again. After a saved one, the shell reads the start again, so the path moves on.
 */
function useFindingsSeen({
  getToken,
  me,
  refreshStart,
  firstDayStart,
  readsFirstDayStart,
  listed,
}: Pick<PageProps, "getToken" | "me" | "refreshStart" | "firstDayStart" | "readsFirstDayStart"> & {
  listed: boolean;
}) {
  const sentFor = useRef<string | null | undefined>(undefined);
  const readsOwnStart = readsFirstDayStart === false;
  const ownStart = useOwnFirstDayStart(getToken, me.team, readsOwnStart && listed);
  const sends = listed && findingsSeenDue(readsOwnStart ? ownStart : firstDayStart);
  useEffect(() => {
    if (!sends || sentFor.current === me.team) return;
    sentFor.current = me.team;
    void writeInTeam(getToken, me.team, (confirmed) =>
      setFirstDayFact(confirmed, "findingsSeen"),
    ).then((result) => {
      if (result.kind === "saved") refreshStart?.();
    });
  }, [sends, getToken, me.team, refreshStart]);
}

export function FindingsPage({
  getToken,
  me,
  onSessionEnded,
  panel,
  refreshStart,
  firstDayStart,
  readsFirstDayStart,
}: PageProps) {
  // An answer about a Team the person just switched away from is asked again, then counts as not answering.
  const listFindings = useCallback(
    (signal: AbortSignal) =>
      askAboutTeam(
        () => fetchFindings(getToken),
        (result) => (result.kind === "findings" ? result.team : undefined),
        me.team,
        signal,
      ),
    [getToken, me.team],
  );
  const list = useWardenCall<FindingsResult>(listFindings, onSessionEnded);
  const findings =
    list.result !== "loading" && list.result.kind === "findings" ? list.result.findings : null;
  useFindingsSeen({
    getToken,
    me,
    refreshStart,
    firstDayStart,
    readsFirstDayStart,
    listed: findings !== null,
  });
  // What Warden checked: asked beside the list, not after it, and the page shows the two together, so the block never
  // lands above Start here and the table once they're on screen, moving them under a click or a Tab. It's optional: the
  // page waits for it at most READ_WAIT_MS after the list answers, then shows without it (#1293). An answer after that
  // isn't shown on this page load, so Start here and the table never move down; the repos line waits the same (#1297).
  const askCoverage = useCallback(
    (signal: AbortSignal) =>
      askAboutTeam(
        () => fetchCoverage(getToken),
        (result) => (result.kind === "coverage" ? result.team : undefined),
        me.team,
        signal,
      ),
    [getToken, me.team],
  );
  const coverage = useBoundedCall<CoverageResult>(askCoverage, findings !== null, onSessionEnded);
  const lastScan = coverage.result?.kind === "coverage" ? coverage.result.last_scan : null;
  // The Team's Products, once per page load, only to name a Product Asset and link it to Products: until they come, or
  // when they're refused, each Asset shows its ref, with no link, and the page says nothing about it.
  const listProducts = useCallback(
    (signal: AbortSignal) => askProducts(getToken, me.team, signal),
    [getToken, me.team],
  );
  const productsCall = useWardenCall<ProductsResult>(listProducts, onSessionEnded);
  const products =
    productsCall.result !== "loading" && productsCall.result.kind === "products"
      ? productsCall.result.products
      : null;
  // The Team's Devices, once per page load, and their people's names in Clerk, only to name a Device Asset (#897):
  // until they come, when they're refused, or for a Device they don't hold, it reads "a Device" and the page says
  // nothing about it. Only a Lead or an Admin reads the Devices: a Member's page never asks.
  const readsDevices = me.role !== null && atLeast(me.role, "lead");
  const listDevices = useCallback(
    (): Promise<DevicesResult> =>
      readsDevices ? fetchTeamDevicesInTeam(getToken, me.team) : Promise.resolve(NOT_LEAD),
    [getToken, me.team, readsDevices],
  );
  const devicesCall = useWardenCall<DevicesResult>(listDevices, onSessionEnded);
  const devices =
    devicesCall.result !== "loading" && devicesCall.result.kind === "devices"
      ? devicesCall.result.devices
      : null;
  // While Clerk's memberships load, "a Device", not the person's user id.
  const clerkUsers = useClerkUsers();
  const nameDevice = (asset: Asset) =>
    deviceName(asset, devices, clerkUsers.loading ? null : clerkUsers.byId);
  const [view, setView] = useState(viewInAddress);

  // Back and Forward bring back the view their entry's address names.
  useEffect(() => {
    const onPopState = () => setView(viewInAddress());
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  // The Team's repos, for the line under the summary (#1297). A Lead or an Admin reads them with or without Findings, so
  // they're asked beside the list; a Member only with none, once the list says so. They join the coverage wait, on the
  // same bound, so the line comes with the summary, never above Start here later. A new Team asks them again.
  const readsRepos = startsScans(me.role) || findings?.length === 0;
  const askRepos = useCallback(
    (): Promise<ReposRead> =>
      readsRepos && me.team !== null ? fetchRepos(getToken) : Promise.resolve(REPOS_NOT_READ),
    [getToken, me.team, readsRepos],
  );
  const reposCall = useBoundedCall<ReposRead>(
    askRepos,
    findings !== null && readsRepos,
    onSessionEnded,
  );
  // The line is a pointer: nothing while the repos are asked for, late, or can't be read (a 403, a 409, a body that
  // doesn't parse), rather than a notice.
  const repos = reposCall.result?.kind === "repos" ? reposCall.result.repos : null;
  const waiting = coverage.waiting || reposCall.waiting;
  // A focused id the Team's list doesn't have selects nothing; until the list arrives it's kept as the address has it.
  const focused =
    findings === null || findings.some((f) => f.id === view.finding) ? view.finding : undefined;
  const shown: FindingsView = { ...view, finding: focused };
  const path = findingsViewPath(shown);

  // The address bar always reads the view as findingsViewPath writes it: a value it didn't know, or an id the Team
  // doesn't have, is rewritten in place, so it doesn't stay in history.
  useEffect(() => {
    if (here() !== path) history.replaceState(null, "", path);
  }, [path]);

  /** A filter tab: a new history entry, and the table swaps at once. A tab already chosen changes nothing. */
  function choose(change: Partial<FindingsView>) {
    const next = { ...shown, ...change };
    const nextPath = findingsViewPath(next);
    if (nextPath === path) return;
    history.pushState(null, "", nextPath);
    setView(next);
  }

  // The Ask Warden panel talks about this view and the focused Finding; its detail card's ✕ clears the focus. A
  // decision in the card asks for the list again, so the card and the table show the new Status.
  const focusedFinding = findings?.find((f) => f.id === focused) ?? null;
  const focusedProductName =
    focusedFinding === null ? null : productName(focusedFinding.asset, products);
  const focusedDeviceName = focusedFinding === null ? null : nameDevice(focusedFinding.asset);
  // Its Unconfirmed fix's candidates, in its order; one the list doesn't hold is left out.
  const candidates = useMemo(
    () =>
      (focusedFinding?.unconfirmed_fix?.candidates ?? []).flatMap((id) =>
        (findings ?? []).filter((f) => f.id === id),
      ),
    [findings, focusedFinding],
  );
  const clearFocus = useCallback(() => setView((old) => ({ ...old, finding: undefined })), []);
  const { open: openPanel } = panel;
  const { status, severity, module } = shown;
  const viewWords = useMemo(
    () => findingsViewWords({ status, severity, module }),
    [status, severity, module],
  );
  // A decision on a Finding the Team no longer has: said on the page, as People says a person who left. As on the
  // Overview (#395, #452), a panel over the page closes, without storing that as the person's choice; a pinned one
  // stays. Focus that was in the closed panel (#491, as #453), or in a pinned panel's card that goes with the Finding
  // (#492), moves to the notice, so the next Tab goes on into the page.
  const { gone, setGone, noticeRef } = usePanelFindingFocus(panel, list.refresh, {
    view: viewWords,
    focus: focusedFinding,
    control: null,
    clearFocus,
    candidates,
    productName: focusedProductName,
    deviceName: focusedDeviceName,
  });

  // A link that names a Finding opens a closed panel as selecting it does, once the Team's list holds it: only on the
  // page's load, so a list asked for again doesn't reopen a panel the person closed.
  const linked = useRef(view.finding);
  useEffect(() => {
    if (linked.current === undefined || findings === null) return;
    if (focusedFinding?.id === linked.current) openPanel();
    linked.current = undefined;
  }, [findings, focusedFinding, openPanel]);

  /** Selecting a Finding replaces the address's entry (the effect above writes it), and opens a closed panel. */
  const select = (id: string) => {
    setGone(false);
    setView({ ...shown, finding: id });
    openPanel();
  };

  return (
    <>
      {gone && (
        <p ref={noticeRef} className="notice" role="alert" tabIndex={-1}>
          {FINDING_GONE}
        </p>
      )}
      {(list.result === "loading" || waiting) && <p className="muted">Loading Findings…</p>}
      {list.result !== "loading" && <CallRefused result={list.result} onRetry={list.retry} />}
      {list.result !== "loading" && <TeamRefused result={list.result} />}
      {findings !== null && !waiting && (
        <>
          {me.level !== null && <LevelLine level={me.level} />}
          <h1 className="summary-line">{summaryLine(findings)}</h1>
          {findings.length === 0 ? (
            <NoFindingsLine repos={repos} role={me.role} />
          ) : (
            <FindingsScanLine repos={repos} role={me.role} />
          )}
          {lastScan !== null && <CheckedBlock scan={lastScan} products={products} />}
          <TopFive
            findings={topFive(findings)}
            products={products}
            nameDevice={nameDevice}
            focused={focused}
            onSelect={select}
          />
          {findings.length > 0 && (
            <section className="all-findings" aria-labelledby="all-findings">
              <h2 id="all-findings">All Findings</h2>
              <div className="filters">
                <FilterTabs
                  label="Status"
                  choices={STATUS_CHOICES}
                  chosen={shown.status}
                  onChoose={(status) => choose({ status })}
                />
                <FilterTabs
                  label="Severity"
                  choices={SEVERITY_CHOICES}
                  chosen={shown.severity}
                  onChoose={(severity) => choose({ severity })}
                />
                <FilterTabs
                  label="Module"
                  choices={MODULE_CHOICES}
                  chosen={shown.module}
                  onChoose={(module) => choose({ module })}
                />
                <code className="view-path">{path}</code>
              </div>
              <FindingsTable
                findings={inView(findings, shown)}
                products={products}
                nameDevice={nameDevice}
                focused={focused}
                onSelect={select}
              />
            </section>
          )}
        </>
      )}
    </>
  );
}

/** The Team's Level, one quiet line above the summary, linking to the journey on Overview. */
function LevelLine({ level }: { level: Level }) {
  return (
    <p className="level-line">
      Level: {LEVEL_WORDS[level]} · <a href={`/overview#${JOURNEY_ANCHOR}`}>see the journey</a>
    </p>
  );
}

/**
 * A line under the summary, from the Team's linked repos the page read: `null` when it has none to show (late, or
 * unreadable).
 */
type ReposLineProps = { repos: ListedRepoBody[] | null; role: Role | null };

/**
 * With no Findings, the line under the summary that says how the first Findings come. While the Team has no linked
 * repos, an Admin gets the link to connect GitHub on Setup, and a Lead or Member is told who connects it; with linked
 * repos, it's the Scan now line for a Lead or an Admin. Nothing when the repos can't be shown: the summary already says
 * there are no Findings.
 */
function NoFindingsLine({ repos, role }: ReposLineProps) {
  if (repos === null) return null;
  if (repos.length > 0) return startsScans(role) ? <ScanLine /> : null;
  if (role !== "admin") {
    return <p className="setup-line">An Admin connects GitHub on Setup to run the first Scan.</p>;
  }
  return (
    <p className="setup-line">
      Connect GitHub on <a href="/setup">Setup</a> to run the first Scan.
    </p>
  );
}

/**
 * With Findings, the Scan now line, by the same rule as with none (#349): only once the Team's repos answer with at least
 * one linked repo, since Setup has nothing to Scan without one. Nothing when they can't be shown. A Member starts no
 * Scan, so the page doesn't ask for the repos.
 */
function FindingsScanLine({ repos, role }: ReposLineProps) {
  if (!startsScans(role) || repos === null || repos.length === 0) return null;
  return <ScanLine />;
}

/**
 * A Lead's or an Admin's line under the summary (#342): Scans start from Setup's Scan now, so "Scan now" links to
 * Setup's Repos, where the button is. Its callers show it only to a Role that `startsScans`.
 */
function ScanLine() {
  return (
    <p className="setup-line">
      <a href={`/setup#${REPOS_ANCHOR}`}>Scan now</a> on Setup.
    </p>
  );
}

/**
 * What Warden checked (spec #1275, story 10): the Team's last Guard Scan as four counts and a line, and its Rules by
 * topic behind a button, for every Role. A pointer, not a notice, as the repos lines are: the page shows nothing before
 * the first Guard Scan, when it can't be read, or for an answer about a Team the person switched away from. Open ruled
 * cells, as the landing page's totals (spec #1448, story 8).
 */
function CheckedBlock({ scan, products }: { scan: LastScan; products: readonly Product[] | null }) {
  const [open, setOpen] = useState(false);
  const totals = checkedTotals(scan);
  const cells = [
    ["Repos", totals.repos],
    ["Rules", totals.rules],
    ["Passed", totals.passed],
    ["Found something", totals.found],
  ] as const;
  return (
    <section className="what-checked" aria-labelledby="what-checked">
      <h2 id="what-checked">What Warden checked</h2>
      <dl className="checked-totals ruled-cells">
        {cells.map(([name, count]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{count}</dd>
          </div>
        ))}
      </dl>
      <div className="checked-line">
        <p>{scanLine(scan)}</p>
        <button
          type="button"
          className="secondary"
          aria-expanded={open}
          onClick={() => setOpen((was) => !was)}
        >
          {open ? "Hide the Rules" : "Show the Rules by topic"}
        </button>
      </div>
      {open &&
        rulesByTopic(scan).map(({ topic, name, rules }) => (
          <div key={topic} className="checked-topic">
            <h3 id={`checked-${topic}`}>{name}</h3>
            <ul aria-labelledby={`checked-${topic}`}>
              {rules.map((rule) => (
                <li key={rule.rule_id}>{ruleLine(rule, products)}</li>
              ))}
            </ul>
          </div>
        ))}
    </section>
  );
}

/** Up to five Open Findings as cards, most urgent first. Nothing when none is Open. */
function TopFive(props: {
  findings: Finding[];
  products: readonly Product[] | null;
  /** A Device Asset's name (`deviceName`), or null when the page can't name it. */
  nameDevice: (asset: Asset) => string | null;
  focused: string | undefined;
  onSelect: (id: string) => void;
}) {
  if (props.findings.length === 0) return null;
  return (
    <section className="start-here" aria-labelledby="start-here">
      {/* Its own line, not the heading's ::before, so the heading and the list stay named "Start here" alone. */}
      <p className="eyebrow">Fix these first</p>
      <h2 id="start-here">Start here</h2>
      <ol className="top-five" aria-labelledby="start-here">
        {props.findings.map((finding, i) => (
          <li key={finding.id}>
            {/* A button: Enter and Space select it as a click does. Selected, it's the page's current Finding. */}
            <button
              type="button"
              className="finding-card"
              data-finding={finding.id}
              aria-current={finding.id === props.focused ? "true" : undefined}
              onClick={() => props.onSelect(finding.id)}
            >
              <span className="card-top">
                <span className="card-rank">{i + 1}</span>
                <SeverityPill finding={finding} />
              </span>
              <span className="card-title">{finding.title}</span>
              <span className="card-summary">{finding.evidence.summary}</span>
              <span className="card-asset">
                <span className="asset-ref">
                  {assetLabel(finding.asset, props.products, props.nameDevice(finding.asset))}
                </span>
                <AssetKind asset={finding.asset} />
              </span>
            </button>
          </li>
        ))}
      </ol>
    </section>
  );
}

/**
 * The Asset's kind word under its name; none for a Device, whose words already say it ("a Device", "<person>'s Company
 * device"), as the detail card leaves it out.
 */
function AssetKind({ asset }: { asset: Asset }) {
  if (asset.kind === "device") return null;
  return <span className="asset-kind">{ASSET_KIND_WORDS[asset.kind]}</span>;
}

/** One filter group: a choice per button, the chosen one pressed. */
function FilterTabs<V extends string>(props: {
  label: string;
  choices: Choice<V>[];
  chosen: V;
  onChoose: (value: V) => void;
}) {
  return (
    <div className="filter-tabs" role="group" aria-label={props.label}>
      {props.choices.map(({ value, label }) => (
        <button
          key={value}
          type="button"
          className="filter-tab"
          aria-pressed={value === props.chosen}
          onClick={() => props.onChoose(value)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

function FindingsTable(props: {
  findings: Finding[];
  products: readonly Product[] | null;
  /** A Device Asset's name (`deviceName`), or null when the page can't name it. */
  nameDevice: (asset: Asset) => string | null;
  focused: string | undefined;
  onSelect: (id: string) => void;
}) {
  return (
    <table className="findings-table" aria-labelledby="all-findings">
      <thead>
        <tr>
          <th scope="col">Severity</th>
          <th scope="col">Finding</th>
          <th scope="col" className="asset-col">
            Asset
          </th>
          <th scope="col">Status</th>
        </tr>
      </thead>
      <tbody>
        {props.findings.length === 0 && (
          <tr>
            <td colSpan={4} className="muted">
              Nothing matches this view.
            </td>
          </tr>
        )}
        {props.findings.map((finding) => (
          // A click anywhere on the row selects it; the keyboard and screen readers use the button in its title cell.
          <tr
            key={finding.id}
            className={finding.id === props.focused ? "selected" : undefined}
            onClick={() => props.onSelect(finding.id)}
          >
            <td className="narrow">
              <SeverityPill finding={finding} />
            </td>
            <td>
              <button
                type="button"
                className="finding-link"
                aria-current={finding.id === props.focused ? "true" : undefined}
                onClick={() => props.onSelect(finding.id)}
              >
                <span className="finding-title">{finding.title}</span>
                <code className="rule-id">
                  {finding.rule_id} · {shortId(finding.id)}
                </code>
              </button>
            </td>
            <td className="asset-col">
              <AssetRef
                asset={finding.asset}
                productName={productName(finding.asset, props.products)}
                deviceName={props.nameDevice(finding.asset)}
              />
              <AssetKind asset={finding.asset} />
            </td>
            <td className="narrow">
              {STATUS_WORDS[finding.status]}
              {finding.status === "fixed" && finding.unconfirmed_fix !== null && (
                <span className="flag">{UNCONFIRMED_FIX}</span>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
