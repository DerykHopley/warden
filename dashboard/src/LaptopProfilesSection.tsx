// Setup's Laptop profiles section (Guard Local spec #562, stories 1 and 3; #817, #842): an Admin lists the Team's
// Laptop profiles, adds one and edits one, and sets a Standing acceptance in one, one form at a time, as the Product
// form does. A profile's Application key is write-only: the list says only that it's set, and an edit keeps the stored
// one unless a new key is typed. The form marks the fields a save needs, and checks each field before it sends: what's
// wrong shows as one sentence by its field, as does the server's 400 (#1215); any other refusal is the line under Save
// (or Set). Once the Team has a profile, the section ends with the commands that install Guard Local and link it, and an
// Admin who holds no profile gives one to themselves from its card (#1222), or as they add it (#1267), so the Team id is
// never a hunt.
import {
  type LaptopProfile,
  type LaptopProfileAgent,
  type StandingAcceptance,
} from "@warden/contracts";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { CHOOSE_A_TEAM } from "./api.ts";
import { refusalWords } from "./change-refused.ts";
import { firstWithSentence } from "./field-refusal.ts";
import { onEscape, useFormFocus } from "./form-focus.ts";
import { GuardLocalCommands } from "./GuardLocalCommands.tsx";
import {
  AGENTS,
  asksForKey,
  bodyOf,
  checkLaptopProfile,
  FIELDS,
  hasHost,
  refusalByField,
  type FieldSentences,
  type LaptopProfileDraft as Draft,
  type LaptopProfileField,
} from "./laptop-profile-checks.ts";
import {
  fetchLaptopProfiles,
  giveLaptopProfile,
  saveLaptopProfile,
  setStandingAcceptance,
  type LaptopProfileGiveResult,
  type LaptopProfilesResult,
} from "./laptop-profiles.ts";
import { useReportAnswered, type SectionProps } from "./setup-section.ts";
import {
  ACCEPTANCE_FIELDS,
  ACCEPTANCE_FOCUS,
  acceptanceBody,
  acceptanceFocus,
  acceptanceReady,
  acceptanceRefusal,
  EMPTY_ACCEPTANCE,
  SET_ACCEPTANCE,
  StandingAcceptanceForm,
  StandingAcceptanceList,
  withAcceptance,
  withoutEdited,
  type AcceptanceDraft,
  type AcceptanceSentences,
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
// "Use on my laptop" (#1222, #1267): an Admin with no profile gives one to themselves in place, as People gives one to
// anyone, or as they add it, with Add's box.
const GIVE = "Use on my laptop";
const USE_HERE = "Use this profile on my laptop";
const YOU_HAVE = "You have this profile.";
const HELD = "You already have a Laptop profile.";
const NOT_ADMIN_GIVES = "Only an Admin gives Laptop profiles.";
const MAYBE_GIVEN =
  "Warden's server didn't answer, so the profile may have been given. Check the list before you try again.";

// Block comes in a later release (#984): until then every profile flags, whatever its stored mode, and the form offers
// no choice. A profile stored as block keeps it (Edit sends it back unchanged) and its card says it's set to block.
const FLAG_WORDS = "Flag: flagged tool calls reach Warden.";
const SET_TO_BLOCK = "Set to block, which comes in a later release; until then it flags.";
const BLOCK_LATER = "Block comes in a later release.";
const AGENT_WORDS: Record<LaptopProfileAgent, string> = { "claude-code": "Claude Code" };
/** A profile's card with no Langfuse host and Application key (#1221). */
const NO_TRACES = "None: this profile sends no traces.";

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

/**
 * The draft with `change` typed in, and its fields' sentences taken away: the others stay until the next Save. A host
 * made blank hides the key fields, and their sentences with them.
 */
function withTyped(form: OpenForm, change: Partial<Draft>): OpenForm {
  const draft = { ...form.draft, ...change };
  const stays = (field: LaptopProfileField) =>
    !(field in change) && (hasHost(draft) || (field !== "publicKey" && field !== "secretKey"));
  const problems: FieldSentences = {};
  for (const field of FIELDS) {
    const sentence = form.problems[field];
    if (sentence !== undefined && stays(field)) problems[field] = sentence;
  }
  return { ...form, draft, problems };
}

/** The first field, in the form's order, with a sentence by it. */
const firstProblem = (problems: FieldSentences) =>
  FIELDS.find((field) => problems[field] !== undefined);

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

/** The list with `userId` holding `profileId`, in place of any profile they held. */
function withGiven(
  old: LaptopProfilesResult | "loading",
  userId: string,
  profileId: string,
): LaptopProfilesResult | "loading" {
  if (old === "loading" || old.kind !== "profiles") return old;
  return {
    ...old,
    assignments: [
      ...old.assignments.filter((held) => held.userId !== userId),
      { userId, laptopProfileId: profileId },
    ],
  };
}

/**
 * A give's refusal line: in the card of the profile it was for, or above the list once a 404 said that profile has
 * gone (or the list no longer holds it). A `kept` line stays on its card once the Admin holds a profile, as `HELD`'s
 * does after its read again (#1247), and goes when a list shows she holds none.
 */
type GiveLine = { profileId: string; words: string; gone: boolean; kept?: boolean };

/**
 * The open form: Add's (id null) or an Edit's, the name it opened with, whether its profile has a stored Application
 * key to keep (it had a Langfuse host), what's typed, whether Add's "Use this profile on my laptop" is ticked (shown only
 * while the Admin holds no profile, #1267), the sentence by each field that's wrong, its refusal line, and whether a 404
 * said its profile has gone (it then sits above the list, whatever the list says).
 */
type OpenForm = {
  id: string | null;
  name: string;
  keyStored: boolean;
  draft: Draft;
  useOnLaptop: boolean;
  problems: FieldSentences;
  refusal: string | null;
  gone: boolean;
};

/**
 * The open Set form: its profile and the name it opened with, what's typed, the server's 400 by field (#1232), its
 * refusal line, and a 404's gone.
 */
type OpenSet = {
  profileId: string;
  name: string;
  draft: AcceptanceDraft;
  problems: AcceptanceSentences;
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
  // The call's result as last put on screen: a save's answer adds its profile to this, not to the list its press found,
  // so a read again after Add's give starts from the exact list shown, even when a Retry answered while the save ran
  // (#1267 review).
  const onScreen = useRef(call.result);
  useLayoutEffect(() => {
    onScreen.current = call.result;
  });

  // "Use on my laptop": the profile last pressed, or last given from Add's box (busy while its give, or the read again
  // after it, runs), and its line.
  const [pressed, setPressed] = useState<string | null>(null);
  const [giving, setGiving] = useState(false);
  // The result the give's own read again started from, apart from `rereadFrom`: a Save's or a Set's read again never
  // makes the last pressed button busy (#1222 review).
  const [giveRereadFrom, setGiveRereadFrom] = useState<LaptopProfilesResult | "loading" | null>(
    null,
  );
  const giveRereading = giveRereadFrom !== null && giveRereadFrom === call.result;
  // Set while a give's read again runs: when it shows the Admin holding a profile, every Use on my laptop goes.
  const giveRereadRuns = useRef(false);
  const giveReadAgain = (from: LaptopProfilesResult | "loading") => {
    giveRereadRuns.current = true;
    setGiveRereadFrom(from);
    readAgain(from);
  };
  const [giveLine, setGiveLine] = useState<GiveLine | null>(null);
  // Set at the press itself, as `saveCall` is: one request per give, and one give at a time, a card's or Add's.
  const giveCall = useRef(false);
  const installId = useId();

  const profiles = listed.last?.profiles ?? null;
  const acceptances = listed.last?.standingAcceptances ?? [];
  const anyFormOpen = form !== null || standing !== null;
  // The profile the signed-in Admin holds, if any: while they hold one, no card offers "Use on my laptop", and Add's
  // form has no box.
  const held =
    listed.last?.assignments.find(({ userId }) => userId === me.userId)?.laptopProfileId ?? null;
  // A kept line says she holds a profile: it goes once a list answer, after its give's read again, shows she holds none,
  // set as this render runs so it never shows beside a Use on my laptop.
  if (giveLine?.kept === true && held === null && !giveRereading) setGiveLine(null);
  // Once that read again answers with a profile held, focus that went with the pressed button takes the line on the card
  // held, never the page body (#1247), as a give's own answer does. That card is an Edit form when it's open there, so
  // the refusal line on the pressed card takes it instead.
  useLayoutEffect(() => {
    if (!giveRereadRuns.current || giveRereading) return;
    giveRereadRuns.current = false;
    if (held === null || document.activeElement !== document.body) return;
    const section = sectionRef.current;
    (
      section?.querySelector<HTMLElement>(`[data-focus="held:${held}"]`) ??
      section?.querySelector<HTMLElement>('[data-focus="give-line"]')
    )?.focus();
  });

  async function give(profileId: string) {
    if (giveCall.current || rereading) return;
    const pressedOn = call.result;
    giveCall.current = true;
    setPressed(profileId);
    setGiving(true);
    setGiveLine(null);
    const result = await giveLaptopProfile(getToken, me.team, me.userId, profileId);
    giveCall.current = false;
    setGiving(false);
    // The button goes in this commit, so the line in its place takes focus rather than drop to <body>.
    answerGive(profileId, result, pressedOn, `held:${profileId}`);
  }

  /**
   * A give's answer, from a card's button or Add's box (#1267), in the card give's own words and handling: `from` is the
   * list a read again after it starts from, and `focusGiven` what takes focus once the profile is given.
   */
  function answerGive(
    profileId: string,
    result: LaptopProfileGiveResult,
    from: LaptopProfilesResult | "loading",
    focusGiven: string,
  ) {
    const refuseGive = (words: string, gone = false) => setGiveLine({ profileId, words, gone });
    switch (result.kind) {
      case "given":
        listed.setResult((old) => withGiven(old, me.userId, profileId));
        focusOn(focusGiven);
        setPressed(null);
        return;
      case "gone":
        // The line moves above the list in this commit, and takes focus there, as the card it was in goes.
        focusOn("give-line");
        refuseGive(GONE, true);
        giveReadAgain(from);
        return;
      case "held":
        // Given since this list was read (another tab, or People): the read again shows which (#1247), and the line
        // stays, as that read takes the button away at once.
        setGiveLine({ profileId, words: HELD, gone: false, kept: true });
        giveReadAgain(from);
        return;
      case "maybe-given":
        refuseGive(MAYBE_GIVEN);
        giveReadAgain(from);
        return;
      case "no-team":
        refreshMe();
        refuseGive(CHOOSE_A_TEAM);
        return;
      case "forbidden":
        refreshMe();
        break;
    }
    const words = refusalWords(result, NOT_ADMIN_GIVES);
    if (words === null) return onSessionEnded();
    refuseGive(words);
  }

  function openSet(profile: LaptopProfile) {
    focusOn("acceptance-rule");
    setStanding({
      profileId: profile.id,
      name: profile.name,
      draft: EMPTY_ACCEPTANCE,
      problems: {},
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

  // A refusal other than a 400 names no field, so the last 400's sentences go with it.
  const refuseSet = (refusal: string) =>
    setStanding((old) => (old === null ? old : { ...old, problems: {}, refusal }));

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
        setStanding((old) =>
          old === null ? old : { ...old, gone: true, problems: {}, refusal: GONE },
        );
        readAgain(pressedOn);
        return;
      case "maybe-set":
        refuseSet(MAYBE_SET);
        readAgain(pressedOn);
        return;
      case "invalid": {
        // By field, as the Laptop profile form's 400 is (#1232); a part naming no field on screen is the line under Set.
        const { fields, general } = acceptanceRefusal(result.words);
        const first = firstWithSentence(ACCEPTANCE_FIELDS, fields);
        if (first !== undefined) focusOn(ACCEPTANCE_FOCUS[first]);
        setStanding((old) => (old === null ? old : { ...old, problems: fields, refusal: general }));
        return;
      }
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
        ? {
            id: null,
            name: "",
            keyStored: false,
            draft: EMPTY_DRAFT,
            useOnLaptop: true,
            problems: {},
            refusal: null,
            gone: false,
          }
        : {
            id: profile.id,
            name: profile.name,
            keyStored: profile.langfuseHost !== null,
            draft: draftOf(profile),
            useOnLaptop: false,
            problems: {},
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
    // Add's Save waits while a card's give runs, so the give its box asks for is never dropped (#1267).
    if (form === null || saveCall.current || rereading) return;
    if (form.id === null && giveCall.current) return;
    if (form.draft.name.trim() === "") return;
    // Each field checked as the server would, on the trimmed values, so a pasted name with spaces round it is never
    // cut short as it's typed. Anything wrong is said by its field, focus on the first, and nothing is sent.
    const problems = checkLaptopProfile(form.draft, form.keyStored);
    const first = firstProblem(problems);
    setOpen((old) => (old === null ? old : { ...old, problems, refusal: null }));
    if (first !== undefined) return focusOn(`form-${first}`);
    const handBack = handToSave(event);
    const pressedOn = call.result;
    // The fields wait while the save runs, so this is the form the answer is about.
    const sent = form.draft;
    // Add's box, ticked while she holds no profile: one Save creates the profile, then gives it to her (#1267). The give
    // is taken from the press, so no card's give starts while the create runs, and every card's button waits.
    const andGive = form.id === null && form.useOnLaptop && held === null;
    saveCall.current = true;
    setSaving(true);
    if (andGive) {
      giveCall.current = true;
      setGiving(true);
      setPressed(null);
    }
    const result = await saveLaptopProfile(
      getToken,
      me.team,
      form.id,
      bodyOf(sent, form.keyStored),
    );
    // Only a create that lands is given; Save stays busy until that give answers. A refused create sends none.
    let given: LaptopProfileGiveResult | null = null;
    if (andGive && result.kind === "saved") {
      setPressed(result.profile.id);
      setGiveLine(null);
      given = await giveLaptopProfile(getToken, me.team, me.userId, result.profile.id);
    }
    if (andGive) {
      giveCall.current = false;
      setGiving(false);
    }
    saveCall.current = false;
    setSaving(false);
    if (result.kind !== "saved") handBack();
    switch (result.kind) {
      case "saved": {
        const { profile } = result;
        // The list on screen now (a Retry may have answered since the press), with the profile: a read again after a
        // refused give starts from that exact object, so the line and Save wait for it (#842).
        const now = onScreen.current;
        const shown = withSaved(now, profile);
        listed.setResult((old) => (old === now ? shown : withSaved(old, profile)));
        focusOn(`name:${profile.id}`);
        setOpen(null);
        // Never undone: a refused give leaves the profile listed, with the give's line in its card.
        if (given !== null) answerGive(profile.id, given, shown, `name:${profile.id}`);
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
      case "invalid": {
        // By field, read against the form as it was sent; a part naming no field on screen is the line under Save. A
        // key asked for whole means the stored key went: the form then needs a key, as an Add does, before it sends, and
        // the stored profile changed, so the list is read again, as after a 404 (#1236). Any other 400 is a field the
        // Admin typed, and reads nothing again.
        const { fields, general } = refusalByField(result.words, sent);
        const keyGone = asksForKey(result.words);
        const firstField = firstProblem(fields);
        if (firstField !== undefined) focusOn(`form-${firstField}`);
        setOpen((old) =>
          old === null
            ? old
            : {
                ...old,
                keyStored: old.keyStored && !keyGone,
                problems: fields,
                refusal: general,
              },
        );
        if (keyGone) readAgain(pressedOn);
        return;
      }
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
      onDraft={(change) => setOpen((old) => (old === null ? old : withTyped(old, change)))}
      useOnLaptop={
        open.id === null && held === null
          ? {
              ticked: open.useOnLaptop,
              onTick: (ticked) =>
                setOpen((old) => (old === null ? old : { ...old, useOnLaptop: ticked })),
            }
          : null
      }
      problems={open.problems}
      refusal={open.refusal}
      busy={saving}
      // Add's Save also waits on a card's give, as on a read again (#1267).
      waiting={rereading || (open.id === null && giving)}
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
      onDraft={(draft) =>
        setStanding((old) =>
          old === null
            ? old
            : { ...old, draft, problems: withoutEdited(old.problems, old.draft, draft) },
        )
      }
      problems={open.problems}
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
  // A give's line sits in its card, and above the list once its profile has gone, as the forms do.
  const giveLineAbove =
    giveLine !== null && (giveLine.gone || !profiles.some(({ id }) => id === giveLine.profileId));
  const giveWaits = giving || rereading;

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
      {giveLineAbove && <GiveRefusal words={giveLine.words} />}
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
                give={
                  held === null
                    ? {
                        busy: (giving || giveRereading) && pressed === profile.id,
                        waits: giveWaits,
                        onGive: () => void give(profile.id),
                      }
                    : null
                }
                giveLine={
                  giveLine !== null &&
                  !giveLineAbove &&
                  giveLine.profileId === profile.id &&
                  (held === null || giveLine.kept === true)
                    ? giveLine.words
                    : null
                }
                youHave={held === profile.id}
              />
            ),
          )}
        </ul>
      )}
      {/* Once the Team has a profile, a login can be linked: an Admin finds the commands here too, with or without a
          profile of their own (#1222). With none, a login would be refused, so none show. */}
      {profiles.length > 0 && me.team !== null && (
        <div className="laptop-profiles-install">
          <h3 id={installId}>Install Guard Local on a laptop</h3>
          <p>
            Each person with a Laptop profile runs these on the laptop they code on (Linux or
            macOS), as themselves, not with sudo. Me shows them the same steps.
          </p>
          <GuardLocalCommands team={me.team} labelledBy={installId} />
        </div>
      )}
    </div>
  );
}

/** A give's refusal: a line in the `.notice` look, focusable from script for when its card goes. */
function GiveRefusal({ words }: { words: string }) {
  return (
    <p className="notice" role="alert" tabIndex={-1} data-focus="give-line">
      {words}
    </p>
  );
}

function LaptopProfileEntry({
  profile,
  acceptances,
  openersDisabled,
  onEdit,
  onSet,
  setForm,
  give,
  giveLine,
  youHave,
}: {
  profile: LaptopProfile;
  acceptances: StandingAcceptance[];
  /** Edit and Set wait while any form in the section is open. */
  openersDisabled: boolean;
  onEdit: () => void;
  onSet: () => void;
  /** The Set form, when it's open on this profile. */
  setForm: ReactNode;
  /**
   * "Use on my laptop", while the signed-in Admin holds no profile (null once they hold one): busy on the profile
   * pressed while its give runs, and waiting on every card while any give (Add's too, or a read again) runs.
   */
  give: { busy: boolean; waits: boolean; onGive: () => void } | null;
  /** A give's refusal pressed on this card; gone once the Admin holds a profile, except a kept one (#1247). */
  giveLine: string | null;
  /** The signed-in Admin holds this profile. */
  youHave: boolean;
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
          {/* Busy is `aria-disabled`, not `disabled`, so focus stays on it while the give runs (#585). */}
          {give !== null && (
            <button
              type="button"
              className="secondary"
              aria-label={`Use ${profile.name} on my laptop`}
              aria-disabled={give.waits ? "true" : undefined}
              aria-busy={give.busy ? "true" : undefined}
              onClick={give.onGive}
            >
              {GIVE}
            </button>
          )}
        </div>
      </div>
      {/* Focus lands here after a give, in the button's place, so it takes focus from script only. */}
      {youHave && (
        <p className="muted" tabIndex={-1} data-focus={`held:${profile.id}`}>
          {YOU_HAVE}
        </p>
      )}
      {giveLine !== null && <GiveRefusal words={giveLine} />}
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
  /** What's typed in a field or two. */
  onDraft: (change: Partial<Draft>) => void;
  /** Add's "Use this profile on my laptop", while the Admin holds no profile (#1267); null on Edit, or once she holds one. */
  useOnLaptop: { ticked: boolean; onTick: (ticked: boolean) => void } | null;
  /** The sentence by each field that's wrong, from the form's own check or the server's 400. */
  problems: FieldSentences;
  refusal: string | null;
  busy: boolean;
  /**
   * Save waits, busy, while the fields and Cancel stay open: while the list is read again, and on Add while a card's
   * "Use on my laptop" give runs, so the give its box asks for is never dropped (#1267).
   */
  waiting: boolean;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onCancel: () => void;
}) {
  const { draft, busy, problems } = props;
  const saveBusy = busy || props.waiting;
  const set = props.onDraft;
  const ids = useId();
  const idOf = (field: LaptopProfileField) => `${ids}-${field}`;
  const orgsHintId = `${ids}-orgs-hint`;
  // The key fields are needed with a host unless a stored key is kept by leaving both empty.
  const keyRequired = !props.keyStored;
  /** A field's control's own attributes: its id, what it's focused by, and its sentence when it has one. */
  const controlOf = (field: LaptopProfileField, required: boolean, hint?: string) => {
    const described = [problems[field] === undefined ? null : problemIdOf(idOf(field)), hint];
    const describedBy = described.filter((id) => id != null).join(" ");
    return {
      id: idOf(field),
      "data-focus": `form-${field}`,
      "aria-required": required ? ("true" as const) : undefined,
      "aria-invalid": problems[field] === undefined ? undefined : ("true" as const),
      "aria-describedby": describedBy === "" ? undefined : describedBy,
    };
  };
  const head = (field: LaptopProfileField, label: string, required: boolean) => (
    <FieldHead htmlFor={idOf(field)} label={label} required={required} />
  );
  const problem = (field: LaptopProfileField) => (
    <FieldProblem id={problemIdOf(idOf(field))} sentence={problems[field]} />
  );
  return (
    // noValidate: the form checks each field itself on Save, as the server would, and says what's wrong by the field
    // in its own words (#1215), not a browser's. Esc anywhere in the form cancels it (focus back on its opener); not
    // while it saves.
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
        <div className="field">
          {head("name", "Name", true)}
          {/* No maxLength: it would cut a pasted name, spaces and all, before the trim; Save checks the trimmed one. */}
          <input
            type="text"
            {...controlOf("name", false)}
            required
            autoComplete="off"
            value={draft.name}
            onChange={(event) => set({ name: event.target.value })}
          />
          {problem("name")}
        </div>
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
          {head("orgs", "Allowed Anthropic orgs", true)}
          <textarea
            {...controlOf("orgs", true, orgsHintId)}
            rows={3}
            spellCheck={false}
            value={draft.orgs}
            onChange={(event) => set({ orgs: event.target.value })}
          />
          {problem("orgs")}
          <p id={orgsHintId} className="muted form-note">
            One org UUID per line, up to 20. To find one, run <code>claude auth status --json</code>{" "}
            on a laptop signed in to Claude Code and copy its <code>orgId</code>.
          </p>
        </div>
        <div className="field">
          {head("host", "Langfuse host", false)}
          <input
            type="text"
            {...controlOf("host", false)}
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            placeholder="https://cloud.langfuse.com"
            value={draft.host}
            onChange={(event) => set({ host: event.target.value })}
          />
          {problem("host")}
        </div>
        {/* Only with a host: a profile with no Langfuse has no key, and a cleared host sends none (#1221). */}
        {hasHost(draft) && (
          <fieldset className="field">
            <legend className="field-label">Application key</legend>
            {props.keyStored && (
              <p className="muted form-note">
                Leave both empty to keep the stored Application key.
              </p>
            )}
            <div className="field">
              {head("publicKey", "Public key", keyRequired)}
              <input
                type="text"
                {...controlOf("publicKey", keyRequired)}
                autoComplete="off"
                spellCheck={false}
                value={draft.publicKey}
                onChange={(event) => set({ publicKey: event.target.value })}
              />
              {problem("publicKey")}
            </div>
            <div className="field">
              {head("secretKey", "Secret key", keyRequired)}
              {/* new-password: browsers ignore "off" on a password field and fill a saved sign-in into it. */}
              <input
                type="password"
                {...controlOf("secretKey", keyRequired)}
                autoComplete="new-password"
                spellCheck={false}
                value={draft.secretKey}
                onChange={(event) => set({ secretKey: event.target.value })}
              />
              {problem("secretKey")}
            </div>
          </fieldset>
        )}
        {/* The Product form's Internet-facing look: the whole 44px-high label row is its target. In a `.field`, for its
            focus ring; waiting with the other fields while a save runs. */}
        {props.useOnLaptop !== null && (
          <div className="field">
            <label className="check">
              <input
                type="checkbox"
                checked={props.useOnLaptop.ticked}
                onChange={(event) => props.useOnLaptop?.onTick(event.target.checked)}
              />
              <span>{USE_HERE}</span>
            </label>
          </div>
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

const problemIdOf = (controlId: string) => `${controlId}-problem`;

/**
 * A field's label, and a visible "(required)" mark beside it for a field a save needs. The mark sits outside the label
 * and is hidden from screen readers, so the field's name stays its label alone and the control says it's required.
 */
function FieldHead(props: { htmlFor: string; label: string; required: boolean }) {
  return (
    <span className="field-head">
      <label className="field-label" htmlFor={props.htmlFor}>
        {props.label}
      </label>
      {props.required && (
        <span className="muted field-required" aria-hidden="true">
          (required)
        </span>
      )}
    </span>
  );
}

/**
 * What's wrong with a field, in one sentence under its control, which names it in `aria-describedby`. No alert role:
 * focus goes to the first field with one, which reads its sentence out with it.
 */
function FieldProblem(props: { id: string; sentence: string | undefined }) {
  return props.sentence === undefined ? null : (
    <p id={props.id} className="field-problem">
      {props.sentence}
    </p>
  );
}
