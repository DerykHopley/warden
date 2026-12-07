// Setup's Laptop profiles section (Guard Local spec #562, stories 1 and 3; #817, #842): an Admin lists the Team's
// Laptop profiles, adds one and edits one, and sets a Standing acceptance in one, one form at a time, as the Product
// form does. A profile's Application key is write-only: the list says only that it's set, and an edit keeps the stored
// one unless a new key is typed. The server checks every field and its refusal names the one that's wrong, in the line
// under Save (or Set).
import {
  LAPTOP_PROFILE_NAME_MAX,
  type LaptopProfile,
  type LaptopProfileAgent,
  type LaptopProfileMode,
  type StandingAcceptance,
} from "@warden/contracts";
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { refusalWords } from "./change-refused.ts";
import { onEscape, useFormFocus } from "./form-focus.ts";
import {
  fetchLaptopProfiles,
  saveLaptopProfile,
  setStandingAcceptance,
  type LaptopProfileSave,
  type LaptopProfilesResult,
} from "./laptop-profiles.ts";
import { useReportAnswered, type SectionProps } from "./setup-section.ts";
import {
  acceptanceBody,
  acceptanceFocus,
  acceptanceReady,
  EMPTY_ACCEPTANCE,
  SET_ACCEPTANCE,
  StandingAcceptanceForm,
  StandingAcceptanceList,
  withAcceptance,
  type AcceptanceDraft,
} from "./StandingAcceptances.tsx";
import { CallRefused, TeamRefused, useLastAnswer, useTeamRead } from "./warden-call.tsx";

const ADMIN_SETS_UP = "An Admin sets up Laptop profiles.";
const ONLY_ADMIN = "Only an Admin changes Laptop profiles.";
const ONLY_ADMIN_SETS = "Only an Admin sets Standing acceptances.";
const MAYBE_SET =
  "Warden's server didn't answer, so the Standing acceptance may have been set. Check the list before you try again.";
const GONE = "This Laptop profile is no longer in your Team.";
const ADD = "Add a Laptop profile";
const MAYBE_SAVED =
  "Warden's server didn't answer, so the Laptop profile may have been saved. Check the list before you try again.";
const NAME_TOO_LONG = `A Laptop profile's name can be at most ${LAPTOP_PROFILE_NAME_MAX} characters.`;

// Block comes in a later release (#984): until then every profile flags, whatever its stored mode, and the form offers
// no choice. A profile stored as block keeps it (Edit sends it back unchanged) and its card says it's set to block.
const FLAG_WORDS = "Flag: flagged tool calls reach Warden.";
const SET_TO_BLOCK = "Set to block, which comes in a later release; until then it flags.";
const BLOCK_LATER = "Block comes in a later release.";
const AGENT_WORDS: Record<LaptopProfileAgent, string> = { "claude-code": "Claude Code" };
/** A profile's card with no Langfuse host and Application key (#1221). */
const NO_TRACES = "None: this profile sends no traces.";
/** The agents a save covers: every `LaptopProfileAgent`, as Claude Code is the only one for now. */
const AGENTS: LaptopProfileAgent[] = ["claude-code"];

type LaptopProfilesSectionProps = SectionProps & {
  /** Setup's one ask for the Role, which the other sections' 403s share as the page opens. */
  roleChanged: () => void;
};

/**
 * An Admin's Laptop profiles; a Lead or a Member reads who sets them up, and the route is never called. Only an Admin's
 * Setup waits for the list to answer.
 */
export function LaptopProfilesSection(props: LaptopProfilesSectionProps) {
  return props.me.role === "admin" ? (
    <LaptopProfiles {...props} />
  ) : (
    <p className="muted">{ADMIN_SETS_UP}</p>
  );
}

/** What the form holds as typed: the orgs one per line, and the Application key's two halves. */
type Draft = {
  name: string;
  mode: LaptopProfileMode;
  orgs: string;
  host: string;
  publicKey: string;
  secretKey: string;
};

const EMPTY_DRAFT: Draft = {
  name: "",
  mode: "flag",
  orgs: "",
  host: "",
  publicKey: "",
  secretKey: "",
};

/**
 * A listed profile as Edit's form opens with it: its key fields empty, as the stored key is never answered, and its
 * host blank when it has no Langfuse.
 */
const draftOf = (profile: LaptopProfile): Draft => ({
  name: profile.name,
  mode: profile.mode,
  orgs: profile.allowedOrgs.join("\n"),
  host: profile.langfuseHost ?? "",
  publicKey: "",
  secretKey: "",
});

/** Whether the draft names a Langfuse host: text other than spaces. The Application key group shows only then. */
const hasHost = (draft: Draft) => draft.host.trim() !== "";

/**
 * The save's body: every field trimmed, one org per line with blank lines dropped. A blank host sends
 * `langfuseHost: null` and no Application key, whatever was typed in its fields (#1221). With a host, the key is sent
 * unless `keyStored` (an edit of a profile with a stored key) and both halves are empty, which keeps the stored key.
 * Otherwise an empty or half-filled pair reaches the server, whose 400 names the empty half, on Add and on an edit of
 * a profile with no key to keep alike.
 */
function bodyOf(draft: Draft, keyStored: boolean): LaptopProfileSave {
  const body: LaptopProfileSave = {
    name: draft.name.trim(),
    agents: AGENTS,
    mode: draft.mode,
    allowedOrgs: draft.orgs
      .split(/\r?\n/)
      .map((org) => org.trim())
      .filter((org) => org !== ""),
    langfuseHost: hasHost(draft) ? draft.host.trim() : null,
  };
  if (body.langfuseHost === null) return body;
  const applicationKey = { publicKey: draft.publicKey.trim(), secretKey: draft.secretKey.trim() };
  return !keyStored || applicationKey.publicKey !== "" || applicationKey.secretKey !== ""
    ? { ...body, applicationKey }
    : body;
}

/** The list with `saved` in it: in its entry's place on an edit, last when new. */
function withSaved(
  old: LaptopProfilesResult | "loading",
  saved: LaptopProfile,
): LaptopProfilesResult | "loading" {
  if (old === "loading" || old.kind !== "profiles") return old;
  const known = old.profiles.some(({ id }) => id === saved.id);
  return {
    ...old,
    profiles: known
      ? old.profiles.map((profile) => (profile.id === saved.id ? saved : profile))
      : [...old.profiles, saved],
  };
}

/** The list with `set` in it, in place of the shown one for its profile, Rule and kind. */
function withSet(
  old: LaptopProfilesResult | "loading",
  set: StandingAcceptance,
): LaptopProfilesResult | "loading" {
  if (old === "loading" || old.kind !== "profiles") return old;
  return { ...old, standingAcceptances: withAcceptance(old.standingAcceptances, set) };
}

/**
 * The open form: Add's (id null) or an Edit's, the name it opened with, whether its profile has a stored Application
 * key to keep (it had a Langfuse host), what's typed, its refusal line, and whether a 404 said its profile has gone
 * (it then sits above the list, whatever the list says).
 */
type OpenForm = {
  id: string | null;
  name: string;
  keyStored: boolean;
  draft: Draft;
  refusal: string | null;
  gone: boolean;
};

/** The open Set form: its profile and the name it opened with, what's typed, its refusal line, and a 404's gone. */
type OpenSet = {
  profileId: string;
  name: string;
  draft: AcceptanceDraft;
  refusal: string | null;
  gone: boolean;
};

function LaptopProfiles({
  getToken,
  me,
  onSessionEnded,
  refreshMe,
  roleChanged,
  onAnswered,
}: LaptopProfilesSectionProps) {
  // Asked only once /api/me confirms the Team Setup was opened in, as every Setup section reads (#820).
  const call = useTeamRead(fetchLaptopProfiles, { getToken, me, onSessionEnded });
  // The last list read, kept on screen (with any open form) when a read again after a save is refused.
  const listed = useLastAnswer(call, "profiles");
  useReportAnswered(call.result !== "loading", "laptop-profiles", onAnswered);
  // A 403 as the page opens: the Role changed since /api/me answered, so Setup asks again, once the page has rendered.
  // A 403 on a later save asks the shell itself (`refreshMe`), as the Judge's model's does.
  const notAdmin = call.result !== "loading" && call.result.kind === "not-admin";
  useEffect(() => {
    if (notAdmin) roleChanged();
  }, [notAdmin, roleChanged]);

  const [form, setOpen] = useState<OpenForm | null>(null);
  const [saving, setSaving] = useState(false);
  // Set at the press (or the Enter) itself, before React renders the busy Save: one request per save.
  const saveCall = useRef(false);

  // What takes focus once the next render lands, by its `data-focus` in this section (an opener, the form's name, a
  // profile's name), and Enter's hand-off to Save and back, as on Products.
  const sectionRef = useRef<HTMLDivElement>(null);
  const { focusOn, handToSave } = useFormFocus(sectionRef);

  // The Set form, apart from the profile form's state: the one-form-at-a-time rule spans both.
  const [standing, setStanding] = useState<OpenSet | null>(null);
  const [setting, setSetting] = useState(false);
  // Set at the press (or the Enter) itself, as `saveCall` is: one request per set.
  const setCall = useRef(false);

  // The result a read again (after a 404, or a write with no answer) started from: while it's still the call's result,
  // that read hasn't answered, and Save and Set wait, so its older list never replaces a newer write (#842 review).
  const [rereadFrom, setRereadFrom] = useState<LaptopProfilesResult | "loading" | null>(null);
  const rereading = rereadFrom !== null && rereadFrom === call.result;
  const readAgain = (from: LaptopProfilesResult | "loading") => {
    setRereadFrom(from);
    call.refresh();
  };

  const profiles = listed.last?.profiles ?? null;
  const acceptances = listed.last?.standingAcceptances ?? [];
  const anyFormOpen = form !== null || standing !== null;

  function openSet(profile: LaptopProfile) {
    focusOn("acceptance-rule");
    setStanding({
      profileId: profile.id,
      name: profile.name,
      draft: EMPTY_ACCEPTANCE,
      refusal: null,
      gone: false,
    });
  }

  function cancelSet() {
    if (standing === null) return;
    const inList = profiles?.some(({ id }) => id === standing.profileId);
    focusOn(inList ? `set-acceptance:${standing.profileId}` : "add");
    setStanding(null);
  }

  const refuseSet = (refusal: string) =>
    setStanding((old) => (old === null ? old : { ...old, refusal }));

  async function set(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (standing === null || setCall.current || rereading || !acceptanceReady(standing.draft)) {
      return;
    }
    const handBack = handToSave(event);
    // The list as the press found it: a read again after the answer starts from it.
    const pressedOn = call.result;
    setCall.current = true;
    setSetting(true);
    const result = await setStandingAcceptance(
      getToken,
      me.team,
      standing.profileId,
      acceptanceBody(standing.draft),
    );
    setCall.current = false;
    setSetting(false);
    if (result.kind !== "set") handBack();
    switch (result.kind) {
      case "set": {
        const { acceptance } = result;
        listed.setResult((old) => withSet(old, acceptance));
        focusOn(acceptanceFocus(acceptance));
        setStanding(null);
        return;
      }
      case "gone":
        // The form moves above the list in this commit, so its Rule takes focus there rather than drop to <body>.
        focusOn("acceptance-rule");
        setStanding((old) => (old === null ? old : { ...old, gone: true, refusal: GONE }));
        readAgain(pressedOn);
        return;
      case "maybe-set":
        refuseSet(MAYBE_SET);
        readAgain(pressedOn);
        return;
      case "forbidden":
        refreshMe();
        break;
    }
    const words = refusalWords(result, ONLY_ADMIN_SETS);
    if (words === null) return onSessionEnded();
    refuseSet(words);
  }

  function openForm(profile: LaptopProfile | null) {
    focusOn("form-name");
    setOpen(
      profile === null
        ? { id: null, name: "", keyStored: false, draft: EMPTY_DRAFT, refusal: null, gone: false }
        : {
            id: profile.id,
            name: profile.name,
            keyStored: profile.langfuseHost !== null,
            draft: draftOf(profile),
            refusal: null,
            gone: false,
          },
    );
  }

  function cancel() {
    if (form === null) return;
    const inList = form.id !== null && profiles?.some(({ id }) => id === form.id);
    focusOn(inList ? `edit:${form.id}` : "add");
    setOpen(null);
  }

  const refuse = (refusal: string) => setOpen((old) => (old === null ? old : { ...old, refusal }));

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (form === null || saveCall.current || rereading) return;
    const name = form.draft.name.trim();
    if (name === "") return;
    // Checked on the trimmed name, so a pasted name with spaces round it is never cut short as it's typed.
    if (name.length > LAPTOP_PROFILE_NAME_MAX) return refuse(NAME_TOO_LONG);
    const handBack = handToSave(event);
    const pressedOn = call.result;
    saveCall.current = true;
    setSaving(true);
    const result = await saveLaptopProfile(
      getToken,
      me.team,
      form.id,
      bodyOf(form.draft, form.keyStored),
    );
    saveCall.current = false;
    setSaving(false);
    if (result.kind !== "saved") handBack();
    switch (result.kind) {
      case "saved": {
        const { profile } = result;
        listed.setResult((old) => withSaved(old, profile));
        focusOn(`name:${profile.id}`);
        setOpen(null);
        return;
      }
      case "gone":
        // The form moves above the list in this commit, so its Name takes focus there rather than drop to <body>.
        focusOn("form-name");
        setOpen((old) => (old === null ? old : { ...old, gone: true, refusal: GONE }));
        readAgain(pressedOn);
        return;
      case "maybe-saved":
        refuse(MAYBE_SAVED);
        readAgain(pressedOn);
        return;
      case "forbidden":
        refreshMe();
        break;
    }
    const words = refusalWords(result, ONLY_ADMIN);
    if (words === null) return onSessionEnded();
    refuse(words);
  }

  if (call.result === "loading") {
    return <p className="muted">Asking Warden's server about Laptop profiles…</p>;
  }
  if (call.result.kind === "not-admin") return <p className="muted">{ADMIN_SETS_UP}</p>;
  if (profiles === null) {
    return (
      <>
        <CallRefused result={call.result} onRetry={call.retry} />
        <TeamRefused result={call.result} />
      </>
    );
  }

  const profileForm = (open: OpenForm) => (
    <LaptopProfileForm
      label={open.id === null ? ADD : `Edit ${open.name}`}
      keyStored={open.keyStored}
      draft={open.draft}
      onDraft={(draft) => setOpen((old) => (old === null ? old : { ...old, draft }))}
      refusal={open.refusal}
      busy={saving}
      waiting={rereading}
      onSubmit={(event) => void save(event)}
      onCancel={cancel}
    />
  );
  // Edit's form takes its entry's place; Add's, and an Edit whose profile has gone (a 404, or a list without it), sits
  // above the list.
  const formAbove =
    form !== null && (form.id === null || form.gone || !profiles.some(({ id }) => id === form.id));
  const setForm = (open: OpenSet) => (
    <StandingAcceptanceForm
      profileName={open.name}
      draft={open.draft}
      onDraft={(draft) => setStanding((old) => (old === null ? old : { ...old, draft }))}
      refusal={open.refusal}
      busy={setting}
      waiting={rereading}
      onSubmit={(event) => void set(event)}
      onCancel={cancelSet}
    />
  );
  // The Set form sits in its profile's card, under its list; above the list once its profile has gone, as Edit's does.
  const setAbove =
    standing !== null && (standing.gone || !profiles.some(({ id }) => id === standing.profileId));

  return (
    <div className="laptop-profiles" ref={sectionRef}>
      {listed.kept && (
        // A read again after a save was refused: its line and Retry above the list it keeps.
        <div className="laptop-profiles-refused">
          <CallRefused
            result={call.result}
            onRetry={call.refresh}
            retryName="Retry loading the Laptop profiles"
          />
          <TeamRefused result={call.result} />
        </div>
      )}
      {profiles.length === 0 && (
        <p className="muted">
          No Laptop profiles yet. Guard Local stays off on your Team's laptops until you add one.
        </p>
      )}
      <div className="laptop-profiles-toolbar">
        <button
          type="button"
          className="primary"
          data-focus="add"
          disabled={anyFormOpen}
          onClick={() => openForm(null)}
        >
          {ADD}
        </button>
      </div>
      {formAbove && <div className="laptop-profile laptop-profile-adding">{profileForm(form)}</div>}
      {setAbove && <div className="laptop-profile laptop-profile-adding">{setForm(standing)}</div>}
      {profiles.length > 0 && (
        <ul className="laptop-profile-list" aria-label="Laptop profiles">
          {profiles.map((profile) =>
            !formAbove && form?.id === profile.id ? (
              <li key={profile.id} className="laptop-profile">
                {profileForm(form)}
              </li>
            ) : (
              <LaptopProfileEntry
                key={profile.id}
                profile={profile}
                acceptances={acceptances.filter(
                  ({ laptopProfileId }) => laptopProfileId === profile.id,
                )}
                openersDisabled={anyFormOpen}
                onEdit={() => openForm(profile)}
                onSet={() => openSet(profile)}
                setForm={!setAbove && standing?.profileId === profile.id ? setForm(standing) : null}
              />
            ),
          )}
        </ul>
      )}
    </div>
  );
}

function LaptopProfileEntry({
  profile,
  acceptances,
  openersDisabled,
  onEdit,
  onSet,
  setForm,
}: {
  profile: LaptopProfile;
  acceptances: StandingAcceptance[];
  /** Edit and Set wait while any form in the section is open. */
  openersDisabled: boolean;
  onEdit: () => void;
  onSet: () => void;
  /** The Set form, when it's open on this profile. */
  setForm: ReactNode;
}) {
  return (
    <li className="laptop-profile">
      <div className="laptop-profile-head">
        {/* Focus lands here after a save, so it takes focus from script only. */}
        <h3 className="laptop-profile-name" tabIndex={-1} data-focus={`name:${profile.id}`}>
          {profile.name}
        </h3>
        <div className="laptop-profile-actions">
          <button
            type="button"
            className="secondary"
            aria-label={`Edit ${profile.name}`}
            data-focus={`edit:${profile.id}`}
            disabled={openersDisabled}
            onClick={onEdit}
          >
            Edit
          </button>
        </div>
      </div>
      <p>{FLAG_WORDS}</p>
      {profile.mode === "block" && <p className="muted">{SET_TO_BLOCK}</p>}
      <p>Covers: {profile.agents.map((agent) => AGENT_WORDS[agent]).join(", ")}</p>
      <dl className="laptop-profile-setting">
        <dt>Allowed orgs</dt>
        <dd>
          <ul className="laptop-profile-orgs">
            {profile.allowedOrgs.map((org) => (
              <li key={org}>
                <code className="laptop-profile-value">{org}</code>
              </li>
            ))}
          </ul>
        </dd>
        <dt>Langfuse</dt>
        {profile.langfuseHost === null ? (
          <dd className="muted">{NO_TRACES}</dd>
        ) : (
          <dd>
            <code className="laptop-profile-value">{profile.langfuseHost}</code>
          </dd>
        )}
      </dl>
      {profile.langfuseHost !== null && <p className="muted">Application key set</p>}
      <StandingAcceptanceList acceptances={acceptances} />
      <div className="standing-acceptance-actions">
        <button
          type="button"
          className="secondary"
          aria-label={`${SET_ACCEPTANCE} in ${profile.name}`}
          data-focus={`set-acceptance:${profile.id}`}
          disabled={openersDisabled}
          onClick={onSet}
        >
          {SET_ACCEPTANCE}
        </button>
      </div>
      {setForm}
    </li>
  );
}

function LaptopProfileForm(props: {
  label: string;
  /** An Edit of a profile with a stored Application key: the key group says empty fields keep it. */
  keyStored: boolean;
  draft: Draft;
  onDraft: (draft: Draft) => void;
  refusal: string | null;
  busy: boolean;
  /** The list is being read again: Save waits, busy, while the fields and Cancel stay open. */
  waiting: boolean;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onCancel: () => void;
}) {
  const { draft, busy } = props;
  const saveBusy = busy || props.waiting;
  const set = (change: Partial<Draft>) => props.onDraft({ ...draft, ...change });
  const orgsId = useId();
  const orgsHintId = useId();
  return (
    // noValidate: the server checks each field and its 400 names the one that's wrong, in the refusal line. Esc
    // anywhere in the form cancels it (focus back on its opener); not while it saves.
    <form
      className="laptop-profile-form"
      aria-label={props.label}
      noValidate
      onSubmit={props.onSubmit}
      onKeyDown={(event) =>
        onEscape(event, () => {
          if (!busy) props.onCancel();
        })
      }
    >
      {/* While a save runs, every control waits, so nothing typed then is lost or sent half-way. */}
      <fieldset className="laptop-profile-form-fields" disabled={busy}>
        <label className="field">
          <span className="field-label">Name</span>
          {/* No maxLength: it would cut a pasted name, spaces and all, before the trim; Save checks the trimmed one. */}
          <input
            type="text"
            data-focus="form-name"
            required
            autoComplete="off"
            value={draft.name}
            onChange={(event) => set({ name: event.target.value })}
          />
        </label>
        {/* Words, not a choice: Add saves flag, and Edit sends the stored mode back unchanged. */}
        <div className="field">
          <span className="field-label">Mode</span>
          <span>Flag</span>
          <p className="muted form-note">{BLOCK_LATER}</p>
        </div>
        <div className="field">
          <span className="field-label">Covers</span>
          <span>{AGENTS.map((agent) => AGENT_WORDS[agent]).join(", ")}</span>
        </div>
        <div className="field">
          <label className="field-label" htmlFor={orgsId}>
            Allowed Anthropic orgs
          </label>
          <textarea
            id={orgsId}
            rows={3}
            spellCheck={false}
            aria-describedby={orgsHintId}
            value={draft.orgs}
            onChange={(event) => set({ orgs: event.target.value })}
          />
          <p id={orgsHintId} className="muted form-note">
            One org UUID per line, up to 20.
          </p>
        </div>
        <label className="field">
          <span className="field-label">Langfuse host</span>
          <input
            type="text"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            placeholder="https://cloud.langfuse.com"
            value={draft.host}
            onChange={(event) => set({ host: event.target.value })}
          />
        </label>
        {/* Only with a host: a profile with no Langfuse has no key, and a cleared host sends none (#1221). */}
        {hasHost(draft) && (
          <fieldset className="field">
            <legend className="field-label">Application key</legend>
            {props.keyStored && (
              <p className="muted form-note">
                Leave both empty to keep the stored Application key.
              </p>
            )}
            <label className="field">
              <span className="field-label">Public key</span>
              <input
                type="text"
                autoComplete="off"
                spellCheck={false}
                value={draft.publicKey}
                onChange={(event) => set({ publicKey: event.target.value })}
              />
            </label>
            <label className="field">
              <span className="field-label">Secret key</span>
              {/* new-password: browsers ignore "off" on a password field and fill a saved sign-in into it. */}
              <input
                type="password"
                autoComplete="new-password"
                spellCheck={false}
                value={draft.secretKey}
                onChange={(event) => set({ secretKey: event.target.value })}
              />
            </label>
          </fieldset>
        )}
      </fieldset>
      {/* Outside the fieldset, so Save's busy is `aria-disabled`, not `disabled`, and focus stays on it (a browser
          drops it from a disabled button to <body>, #585); `save` sends nothing more. Cancel waits, disabled. */}
      <div className="form-actions">
        <button
          type="submit"
          className="primary"
          disabled={draft.name.trim() === "" && !saveBusy}
          aria-disabled={saveBusy ? "true" : undefined}
          aria-busy={saveBusy ? "true" : undefined}
        >
          Save
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={props.onCancel}>
          Cancel
        </button>
      </div>
      {props.refusal !== null && (
        <p className="notice" role="alert">
          {props.refusal}
        </p>
      )}
    </form>
  );
}
