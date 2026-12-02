// People's Devices section (Guard Local spec #562, story 8; #896): under the people table, a Lead or an Admin sees each
// Device of the Team with its person, its kind, when it was last seen and its latest report, and an Admin changes a
// Device's kind. Only a Lead's or an Admin's page mounts it, so a Member's never asks for the Devices. Each read and
// write is sent only once /api/me confirms the Team the page was opened in, as every People call is.
import type { DeviceKind, LaptopProfileAgent, Role, TeamDevice } from "@warden/contracts";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { CHOOSE_A_TEAM, NOT_ANSWERING, TEAM_NOT_OPENED } from "./api.ts";
import type { PageProps } from "./App.tsx";
import { dayWords } from "./date-words.ts";
import { focusIsFree } from "./decision-form.tsx";
import {
  changeDeviceKindInTeam,
  DEVICE_KIND_WORDS,
  devicePlace,
  fetchTeamDevicesInTeam,
  personDevicePlace,
  type DevicesResult,
} from "./devices.ts";
import {
  isShared,
  PersonName,
  sayShared,
  useInFlight,
  useRefToFirstShown,
} from "./people-shared.tsx";
import { personName, type ClerkUser } from "./person-name.ts";
import {
  CallRefused,
  TeamRefused,
  useLastAnswer,
  useRetryFocus,
  useWardenCall,
} from "./warden-call.tsx";

/** The kinds in the select's order. */
const KINDS: DeviceKind[] = ["company", "personal"];

const AGENT_WORDS: Record<LaptopProfileAgent, string> = { "claude-code": "Claude Code" };

/** A kind change's refusals said under its select, in the Role change's words where they share one. */
const KIND_MESSAGES = {
  "no-such-device": "This Device is no longer in your Team.",
  "no-team": CHOOSE_A_TEAM,
  "team-not-opened": TEAM_NOT_OPENED,
  "not-answering": NOT_ANSWERING,
} as const;

// Said in the page notice: the header asks for the Role again, and the selects (or the section) go with a lower Role.
const NOT_ADMIN_KINDS = "Only an Admin changes a Device's kind.";
const NOT_LEAD_DEVICES = "Only a Lead or an Admin sees Devices.";

/** The read's own refusal worth a Retry, said in the section's place. */
const DEVICES_RETRYABLE = { "not-answering": "Couldn't load the Devices." };

/** The read's answers that say nothing in the section: the Devices, a session that ended, or a Role too low. */
const DEVICES_QUIET: ReadonlySet<string> = new Set<DevicesResult["kind"]>([
  "devices",
  "session-ended",
  "not-admin",
]);

/** One Device's kind change in flight (the kind picked), or the line its last change left. */
type RowState = { pending?: DeviceKind; message?: string };

export type DevicesSectionProps = Pick<PageProps, "getToken" | "onSessionEnded" | "refreshMe"> & {
  /** The Team the page was opened in: each call is sent only once /api/me confirms it. */
  team: string | null;
  /** Only a Lead's or an Admin's page mounts the section; an Admin's gets the kind selects. */
  role: Exclude<Role, "member">;
  setNotice: (notice: string | null) => void;
  /** The Team's people's Clerk names, to name each Device's person as the people table does. */
  clerkUsers: Map<string, ClerkUser>;
  /** Where Retry's answer moves focus when it shows no Devices table: something on the page that is always shown. */
  fallbackRef: RefObject<HTMLElement | null>;
};

export function DevicesSection(props: DevicesSectionProps) {
  const { getToken, team, role, onSessionEnded, refreshMe, setNotice, clerkUsers } = props;
  const listDevices = useCallback(() => fetchTeamDevicesInTeam(getToken, team), [getToken, team]);
  const call = useWardenCall<DevicesResult>(listDevices, onSessionEnded);
  // The last list read, kept under a refused read again (after a change), so the table stays under its line.
  const devices = useLastAnswer(call, "devices");
  const [rows, setRows] = useState<Record<string, RowState>>({});
  // Each Device a kind change found the Team no longer has (a 404): its row stays, without its select, so its line
  // can be read once the Devices are read again without it, until they're read fresh (Retry, or a kind changed), as
  // People's gone invitations stay.
  const [gone, setGone] = useState<TeamDevice[]>([]);
  // The rows' lines belong to the Team the Devices were read for: a new read starts clean. (A new Role mounts the
  // section afresh: People keys it by the Role.)
  const [readBy, setReadBy] = useState(() => listDevices);
  if (readBy !== listDevices) {
    setReadBy(() => listDevices);
    setRows({});
    setGone([]);
  }
  const readFresh = () => {
    setGone([]);
    call.refresh();
  };
  // A second pick sends nothing while its call runs. A busy select is `aria-disabled`, not `disabled`, so focus stays
  // on it, as the Role picker's does (#689).
  const changing = useInFlight();
  // Retry keeps its line while it asks; once the table takes its place, focus goes to it rather than <body> (#714), or
  // to the page's fallback when the answer lists no Device.
  const tableRef = useRef<HTMLTableElement>(null);
  const tableShown = useRefToFirstShown(tableRef, props.fallbackRef);
  const retry = useRetryFocus(listDevices, call.result, readFresh, tableShown);

  // A read refused for the Role asks for it again, and the page notice says why: the section goes with the Role.
  useEffect(() => {
    if (call.result !== "loading" && call.result.kind === "not-admin") {
      setNotice(sayShared(call.result, { onSessionEnded, refreshMe }, NOT_LEAD_DEVICES));
    }
  }, [call.result, onSessionEnded, refreshMe, setNotice]);

  const setRow = (id: string, state: RowState) => setRows((all) => ({ ...all, [id]: state }));

  async function change(device: TeamDevice, kind: DeviceKind) {
    const { id } = device;
    const result = await changing.run(id, () => {
      setRow(id, { pending: kind });
      setNotice(null);
      return changeDeviceKindInTeam(getToken, team, id, kind);
    });
    if (result === undefined) return;
    if (isShared(result)) {
      const words = sayShared(result, { onSessionEnded, refreshMe }, NOT_ADMIN_KINDS);
      // Not an Admin goes in the page notice: the selects go once the Role asked for again isn't Admin.
      if (result.kind === "not-admin") setNotice(words);
      setRow(id, words === null || result.kind === "not-admin" ? {} : { message: words });
      return;
    }
    switch (result.kind) {
      case "changed":
        setRow(id, {});
        // Shown at once, and kept under a refused read again; the read again then shows what the server holds.
        devices.setResult((old) =>
          old !== "loading" && old.kind === "devices"
            ? { ...old, devices: old.devices.map((d) => (d.id === id ? { ...d, kind } : d)) }
            : old,
        );
        readFresh();
        return;
      case "no-such-device":
        // Its row stays, with its line, once the Devices are read again without it.
        setRow(id, { message: KIND_MESSAGES["no-such-device"] });
        setGone((all) => [...all.filter((d) => d.id !== id), device]);
        call.refresh();
        return;
      default:
        setRow(id, { message: KIND_MESSAGES[result.kind] });
    }
  }

  // A read again refused for the Role hides the kept table too, its selects with it, whatever /api/me answers next:
  // the page notice says why.
  if (call.result !== "loading" && call.result.kind === "not-admin") return null;
  const listed = devices.last?.devices ?? [];
  const shown = [...listed, ...gone.filter((g) => !listed.some((d) => d.id === g.id))];
  const refused =
    call.result !== "loading" && !DEVICES_QUIET.has(call.result.kind) ? call.result : null;
  if (shown.length === 0 && refused === null) return null;

  return (
    <section className="devices" aria-labelledby="devices-heading">
      <h2 id="devices-heading">Devices</h2>
      {refused !== null && (
        <div className={shown.length > 0 ? "refused-above-table" : undefined}>
          <CallRefused
            result={refused}
            retry={retry}
            retryable={DEVICES_RETRYABLE}
            retryName="Retry loading the Devices"
          />
          <TeamRefused result={refused} />
        </div>
      )}
      {shown.length > 0 && (
        // Focusable but out of the Tab order: a Retry the table took the place of leaves focus here (#714).
        <table
          ref={tableRef}
          tabIndex={-1}
          className={role === "admin" ? "people with-picker" : "people"}
          aria-labelledby="devices-heading"
        >
          <thead>
            <tr>
              <th scope="col">Person</th>
              <th scope="col">Kind</th>
              <th scope="col" className="device-seen">
                Last seen
              </th>
              <th scope="col" className="device-report">
                Latest report
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((device) => (
              <DeviceRow
                key={device.id}
                device={device}
                clerkUser={clerkUsers.get(device.userId)}
                // Numbered among the Devices the Team lists, as Findings names them: a gone one doesn't count.
                place={devicePlace(device, listed)}
                selectPlace={personDevicePlace(device, listed)}
                state={rows[device.id] ?? {}}
                picker={role === "admin" && listed.some((d) => d.id === device.id)}
                onChange={(kind) => void change(device, kind)}
              />
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function DeviceRow(props: {
  device: TeamDevice;
  clerkUser: ClerkUser | undefined;
  /**
   * " (2)" for the person's second Device of its kind (`devicePlace`), after their name, so two rows that look alike
   * (the phone-width table shows only Person and Kind) can be told apart, in Findings' words; "" for the first.
   */
  place: string;
  /**
   * " (2)" for the person's second Device of either kind (`personDevicePlace`), in the select's name: no other select
   * of the person's shares it, and a change of kind leaves it as it is.
   */
  selectPlace: string;
  state: RowState;
  /** An Admin's page, for a Device still listed: the kind is a select; otherwise it shows as words. */
  picker: boolean;
  onChange: (kind: DeviceKind) => void;
}) {
  const { device, state } = props;
  const name = personName(device.userId, props.clerkUser);
  const busy = state.pending !== undefined;
  // A gone Device's select goes once the Devices read again leave it out: the focus it held goes to the line in its
  // place, not <body>. Noted after each commit while the select shows; a layout effect, so focus moves in the commit
  // that removes it. Focus the person moved elsewhere stays there.
  const selectRef = useRef<HTMLSelectElement>(null);
  const lineRef = useRef<HTMLParagraphElement>(null);
  const held = useRef(false);
  useLayoutEffect(() => {
    if (props.picker) {
      held.current = document.activeElement === selectRef.current;
      return;
    }
    if (held.current && focusIsFree(null)) lineRef.current?.focus();
    held.current = false;
  });

  return (
    <tr>
      <td>
        <PersonName userId={device.userId} clerkUser={props.clerkUser} />
        {props.place}
      </td>
      <td className="role-cell">
        {props.picker ? (
          <select
            ref={selectRef}
            className="role-picker"
            aria-label={`Kind for ${name}'s Device${props.selectPlace}`}
            value={state.pending ?? device.kind}
            aria-busy={busy || undefined}
            aria-disabled={busy || undefined}
            onChange={(event) => props.onChange(event.target.value as DeviceKind)}
          >
            {KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {DEVICE_KIND_WORDS[kind]}
              </option>
            ))}
          </select>
        ) : (
          DEVICE_KIND_WORDS[device.kind]
        )}
        {state.message !== undefined && (
          // Focusable but out of the Tab order: a gone Device's select leaves its focus here.
          <p ref={lineRef} tabIndex={-1} className="row-message" role="alert">
            {state.message}
          </p>
        )}
      </td>
      <td className="device-seen">
        {device.lastSeenAt === null ? (
          "Not seen yet"
        ) : (
          <time dateTime={device.lastSeenAt}>{dayWords(device.lastSeenAt)}</time>
        )}
      </td>
      <td className="device-report">
        <LatestReport latest={device.latestReport} />
      </td>
    </tr>
  );
}

/** A Device's latest report, one line each: when, Guard Local's version, each agent's login, and what's installed. */
function LatestReport(props: { latest: TeamDevice["latestReport"] }) {
  if (props.latest === null) return "Not reported yet";
  const { receivedAt, report } = props.latest;
  return (
    <ul className="device-report-lines">
      <li>
        <time dateTime={receivedAt}>Reported on {dayWords(receivedAt)}</time>
      </li>
      <li>Guard Local {report.guard_local.version}</li>
      {report.agents.map(({ agent, login_org }) => (
        <li key={agent}>
          {login_org === null ? (
            `${AGENT_WORDS[agent]}: signed out`
          ) : (
            <>
              {AGENT_WORDS[agent]}: signed in to org <code>{login_org}</code>
            </>
          )}
        </li>
      ))}
      <li>SafeAgents {report.safeagents === null ? "not installed" : "installed"}</li>
      <li>Plugin {report.plugin === null ? "not installed" : "installed"}</li>
    </ul>
  );
}
