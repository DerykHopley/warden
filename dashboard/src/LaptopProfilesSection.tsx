// Setup's Laptop profiles section (Guard Local spec #562, story 1; #817): an Admin lists the Team's Laptop profiles,
// adds one and edits one, one form at a time, as the Product form does. A profile's Application key is write-only: the
// list says only that it's set, and an edit keeps the stored one unless a new key is typed. The server checks every
// field and its refusal names the one that's wrong, in the line under Save.
import {
  LAPTOP_PROFILE_NAME_MAX,
  type LaptopProfile,
  type LaptopProfileAgent,
  type LaptopProfileMode,
} from "@warden/contracts";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { refusalWords } from "./change-refused.ts";
import {
  fetchLaptopProfiles,
  saveLaptopProfile,
  type LaptopProfileSave,
  type LaptopProfilesResult,
} from "./laptop-profiles.ts";
import { useReportAnswered, type SectionProps } from "./setup-section.ts";
import { CallRefused, TeamRefused, useWardenCall } from "./warden-call.tsx";

const ADMIN_SETS_UP = "An Admin sets up Laptop profiles.";
const ONLY_ADMIN = "Only an Admin changes Laptop profiles.";
const GONE = "This Laptop profile is no longer in your Team.";
const ADD = "Add a Laptop profile";

const MODE_WORDS: Record<LaptopProfileMode, string> = {
  flag: "Flag: flagged tool calls reach Warden.",
  block: "Block: flagged tool calls are stopped before they run.",
};
const AGENT_WORDS: Record<LaptopProfileAgent, string> = { "claude-code": "Claude Code" };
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

/** A listed profile as Edit's form opens with it: its key fields empty, as the stored key is never answered. */
const draftOf = (profile: LaptopProfile): Draft => ({
  name: profile.name,
  mode: profile.mode,
  orgs: profile.allowedOrgs.join("\n"),
  host: profile.langfuseHost,
  publicKey: "",
  secretKey: "",
});

/**
 * The save's body: every field trimmed, one org per line with blank lines dropped. Add sends the Application key; an
 * edit sends it only when either half has text, so a half-filled pair reaches the server, whose 400 names the empty
 * half, and two empty fields keep the stored key.
 */
function bodyOf(draft: Draft, editing: boolean): LaptopProfileSave {
  const body: LaptopProfileSave = {
    name: draft.name.trim(),
    agents: AGENTS,
    mode: draft.mode,
    allowedOrgs: draft.orgs
      .split(/\r?\n/)
      .map((org) => org.trim())
      .filter((org) => org !== ""),
    langfuseHost: draft.host.trim(),
  };
  const applicationKey = { publicKey: draft.publicKey.trim(), secretKey: draft.secretKey.trim() };
  return !editing || applicationKey.publicKey !== "" || applicationKey.secretKey !== ""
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
    kind: "profiles",
    profiles: known
      ? old.profiles.map((profile) => (profile.id === saved.id ? saved : profile))
      : [...old.profiles, saved],
  };
}

/**
 * A keydown handler that runs `cancel` on Esc, unless a control inside took the key first or an input method is
 * composing.
 */
const onEscape = (cancel: () => void) => (event: KeyboardEvent) => {
  if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
  event.preventDefault();
  cancel();
};

/** The open form: Add's (id null) or an Edit's, the name it opened with, what's typed, and its refusal line. */
type OpenForm = { id: string | null; name: string; draft: Draft; refusal: string | null };

function LaptopProfiles({
  getToken,
  me,
  onSessionEnded,
  refreshMe,
  roleChanged,
  onAnswered,
}: LaptopProfilesSectionProps) {
  const ask = useCallback(() => fetchLaptopProfiles(getToken), [getToken]);
  const call = useWardenCall<LaptopProfilesResult>(ask, onSessionEnded);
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

  /**
   * What takes focus once the next render lands, by its `data-focus` in this section: an opener, the form's name, or a
   * profile's name. A layout effect, so focus moves in the commit that shows the new state, as on Products (#772).
   */
  const sectionRef = useRef<HTMLDivElement>(null);
  const focusNext = useRef<string | null>(null);
  useLayoutEffect(() => {
    const target = focusNext.current;
    if (target === null) return;
    focusNext.current = null;
    [...(sectionRef.current?.querySelectorAll<HTMLElement>("[data-focus]") ?? [])]
      .find((element) => element.dataset.focus === target && !element.matches(":disabled"))
      ?.focus();
  });

  /**
   * Enter in a field hands focus to Save while the field waits (#695); a refusal hands it back, so the person goes on
   * typing where they were, as the Product form does. Focus they moved off Save since stays where they put it.
   */
  const refocusField = useRef<{ field: HTMLElement; submit: HTMLElement } | null>(null);
  useLayoutEffect(() => {
    const back = refocusField.current;
    if (back === null) return;
    refocusField.current = null;
    if (document.activeElement === back.submit && back.field.isConnected) back.field.focus();
  });

  const profiles =
    call.result !== "loading" && call.result.kind === "profiles" ? call.result.profiles : null;

  function openForm(profile: LaptopProfile | null) {
    focusNext.current = "form-name";
    setOpen(
      profile === null
        ? { id: null, name: "", draft: EMPTY_DRAFT, refusal: null }
        : { id: profile.id, name: profile.name, draft: draftOf(profile), refusal: null },
    );
  }

  function cancel() {
    if (form === null) return;
    const listed = form.id !== null && profiles?.some(({ id }) => id === form.id);
    focusNext.current = listed ? `edit:${form.id}` : "add";
    setOpen(null);
  }

  const refuse = (refusal: string) => setOpen((old) => (old === null ? old : { ...old, refusal }));

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (form === null || saveCall.current || form.draft.name.trim() === "") return;
    // Enter in a field submits, and that field waits, disabled, while the save runs: a browser would drop its focus to
    // <body>, so focus goes to Save, busy but focusable, as a press on Save leaves it (#695).
    const formElement = event.currentTarget;
    const submit = formElement.querySelector<HTMLButtonElement>('button[type="submit"]');
    const typedIn = document.activeElement;
    const handedToSave =
      submit !== null &&
      typedIn instanceof HTMLElement &&
      formElement.contains(typedIn) &&
      typedIn !== submit;
    if (handedToSave) submit.focus();
    saveCall.current = true;
    setSaving(true);
    const result = await saveLaptopProfile(
      getToken,
      me.team,
      form.id,
      bodyOf(form.draft, form.id !== null),
    );
    saveCall.current = false;
    setSaving(false);
    if (handedToSave && result.kind !== "saved") refocusField.current = { field: typedIn, submit };
    switch (result.kind) {
      case "saved": {
        const { profile } = result;
        call.setResult((old) => withSaved(old, profile));
        focusNext.current = `name:${profile.id}`;
        setOpen(null);
        return;
      }
      case "gone":
        refuse(GONE);
        call.refresh();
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
      editing={open.id !== null}
      draft={open.draft}
      onDraft={(draft) => setOpen((old) => (old === null ? old : { ...old, draft }))}
      refusal={open.refusal}
      busy={saving}
      onSubmit={(event) => void save(event)}
      onCancel={cancel}
    />
  );
  // Edit's form takes its entry's place; Add's, and an Edit whose profile left the list (a 404), sits above the list.
  const formAbove =
    form !== null && (form.id === null || !profiles.some(({ id }) => id === form.id));

  return (
    <div className="laptop-profiles" ref={sectionRef}>
      {profiles.length === 0 && (
        <p className="muted">
          No Laptop profiles yet. Guard Local stays off on your Team's laptops until you add one.
        </p>
      )}
      <div className="products-toolbar">
        <button
          type="button"
          className="primary"
          data-focus="add"
          disabled={form !== null}
          onClick={() => openForm(null)}
        >
          {ADD}
        </button>
      </div>
      {formAbove && <div className="product product-adding">{profileForm(form)}</div>}
      {profiles.length > 0 && (
        <ul className="products" aria-label="Laptop profiles">
          {profiles.map((profile) =>
            form?.id === profile.id ? (
              <li key={profile.id} className="product">
                {profileForm(form)}
              </li>
            ) : (
              <LaptopProfileEntry
                key={profile.id}
                profile={profile}
                editDisabled={form !== null}
                onEdit={() => openForm(profile)}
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
  editDisabled,
  onEdit,
}: {
  profile: LaptopProfile;
  editDisabled: boolean;
  onEdit: () => void;
}) {
  return (
    <li className="product laptop-profile">
      <div className="product-head">
        {/* Focus lands here after a save, so it takes focus from script only. */}
        <h3 className="product-name" tabIndex={-1} data-focus={`name:${profile.id}`}>
          {profile.name}
        </h3>
        <div className="product-actions">
          <button
            type="button"
            className="secondary"
            aria-label={`Edit ${profile.name}`}
            data-focus={`edit:${profile.id}`}
            disabled={editDisabled}
            onClick={onEdit}
          >
            Edit
          </button>
        </div>
      </div>
      <p>{MODE_WORDS[profile.mode]}</p>
      <p>Covers: {profile.agents.map((agent) => AGENT_WORDS[agent]).join(", ")}</p>
      <dl className="judge-model-setting">
        <dt>Allowed orgs</dt>
        <dd>
          <ul className="laptop-profile-orgs">
            {profile.allowedOrgs.map((org) => (
              <li key={org}>
                <code className="judge-model-value">{org}</code>
              </li>
            ))}
          </ul>
        </dd>
        <dt>Langfuse</dt>
        <dd>
          <code className="judge-model-value">{profile.langfuseHost}</code>
        </dd>
      </dl>
      <p className="muted">Application key set</p>
    </li>
  );
}

function LaptopProfileForm(props: {
  label: string;
  editing: boolean;
  draft: Draft;
  onDraft: (draft: Draft) => void;
  refusal: string | null;
  busy: boolean;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onCancel: () => void;
}) {
  const { draft, busy } = props;
  const set = (change: Partial<Draft>) => props.onDraft({ ...draft, ...change });
  const orgsId = useId();
  const orgsHintId = useId();
  return (
    // noValidate: the server checks each field and its 400 names the one that's wrong, in the refusal line. Esc
    // anywhere in the form cancels it (focus back on its opener); not while it saves.
    <form
      className="product-form"
      aria-label={props.label}
      noValidate
      onSubmit={props.onSubmit}
      onKeyDown={onEscape(() => {
        if (!busy) props.onCancel();
      })}
    >
      {/* While a save runs, every control waits, so nothing typed then is lost or sent half-way. */}
      <fieldset className="product-form-fields" disabled={busy}>
        <label className="field">
          <span className="field-label">Name</span>
          <input
            type="text"
            data-focus="form-name"
            required
            autoComplete="off"
            maxLength={LAPTOP_PROFILE_NAME_MAX}
            value={draft.name}
            onChange={(event) => set({ name: event.target.value })}
          />
        </label>
        <label className="field">
          <span className="field-label">Mode</span>
          <select
            value={draft.mode}
            onChange={(event) => set({ mode: event.target.value as LaptopProfileMode })}
          >
            <option value="flag">Flag</option>
            <option value="block">Block</option>
          </select>
        </label>
        <div className="field">
          <span className="field-label">Covers</span>
          <span>{AGENT_WORDS["claude-code"]}</span>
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
        <fieldset className="field">
          <legend className="field-label">Application key</legend>
          {props.editing && (
            <p className="muted form-note">Leave both empty to keep the stored Application key.</p>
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
            <input
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={draft.secretKey}
              onChange={(event) => set({ secretKey: event.target.value })}
            />
          </label>
        </fieldset>
      </fieldset>
      {/* Outside the fieldset, so Save's busy is `aria-disabled`, not `disabled`, and focus stays on it (a browser
          drops it from a disabled button to <body>, #585); `save` sends nothing more. Cancel waits, disabled. */}
      <div className="form-actions">
        <button
          type="submit"
          className="primary"
          disabled={draft.name.trim() === "" && !busy}
          aria-disabled={busy ? "true" : undefined}
          aria-busy={busy ? "true" : undefined}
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
