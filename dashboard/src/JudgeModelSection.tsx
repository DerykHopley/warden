// Setup's Judge's model section (spec #225, slice 6b, story 10): an Admin sees which model judges the Team's sessions,
// names the Team's own OpenAI-compatible model (a URL and a model name), or puts the Team back on OpenRouter. The
// server checks the URL against its URL rule and says why it refuses one; its 400 shows as one plain sentence under
// URL or Model name, as the Laptop profile form's does (#1232), or the line under Save.
import { type JudgeModelBody, type JudgeModelChange } from "@warden/contracts";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { refusalWords } from "./change-refused.ts";
import { dayAndTimeWords } from "./date-words.ts";
import { useFocusLineWhenButtonGoes } from "./decision-form.tsx";
import { firstWithSentence, type Sentences } from "./field-refusal.ts";
import { FieldProblem, problemAttributes } from "./FieldProblem.tsx";
import { useFormFocus } from "./form-focus.ts";
import {
  fetchJudgeModel,
  JUDGE_MODEL_FIELDS,
  judgeModelRefusal,
  setJudgeModel,
  type JudgeModelField,
} from "./judge-model.ts";
import { askInTeam } from "./products.ts";
import { useReportAnswered, type SectionProps } from "./setup-section.ts";
import { CallRefused, TeamRefused, useTeamRead } from "./warden-call.tsx";

const ADMIN_SETS = "An Admin sets the Judge's model.";
const ONLY_ADMIN = "Only an Admin sets the Judge's model.";

type JudgeModelSectionProps = SectionProps & {
  /** Setup's one ask for the Role, which the other sections' 403s share as the page opens. */
  roleChanged: () => void;
};

/**
 * An Admin's Judge's model; a Lead or a Member reads who sets it, and the route is never called. Only an Admin's Setup
 * waits for the setting to answer.
 */
export function JudgeModelSection(props: JudgeModelSectionProps) {
  return props.me.role === "admin" ? (
    <JudgeModelSetting {...props} />
  ) : (
    <p className="muted">{ADMIN_SETS}</p>
  );
}

/** Which change is under way: a save, or the clear that puts the Team back on OpenRouter. */
type Changing = "save" | "clear";

function JudgeModelSetting({
  getToken,
  me,
  onSessionEnded,
  refreshMe,
  roleChanged,
  onAnswered,
}: JudgeModelSectionProps) {
  const call = useTeamRead(fetchJudgeModel, { getToken, me, onSessionEnded });
  const { setResult } = call;
  useReportAnswered(call.result !== "loading", "judge-model", onAnswered);
  // A 403 as the page opens: the Role changed since /api/me answered, so Setup asks again, once the page has rendered.
  // A 403 on a later change asks the shell itself (`refused`), as the agent hook's changes do.
  const notAdmin = call.result !== "loading" && call.result.kind === "not-admin";
  useEffect(() => {
    if (notAdmin) roleChanged();
  }, [notAdmin, roleChanged]);

  // Use OpenRouter is on screen while the setting reads a local model.
  const openRouterButtonShown =
    call.result !== "loading" &&
    call.result.kind === "model" &&
    call.result.body.local_model !== null;

  const [url, setUrl] = useState("");
  const [model, setModel] = useState("");
  const [changing, setChanging] = useState<Changing | null>(null);
  // Set at the click (or the Enter) itself, before React renders the busy button: one PUT per change. The pressed
  // button's busy is `aria-disabled`, not `disabled`, so focus stays on it (a browser drops it from a disabled button
  // to <body>, #585), and this stops its second press; the other waits, disabled.
  const changeCall = useRef(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  // The server's 400, a sentence under each field it named (#1232); a field's goes once it's edited.
  const [problems, setProblems] = useState<Sentences<JudgeModelField>>({});
  const sectionRef = useRef<HTMLDivElement>(null);
  const { focusOn, handToSave } = useFormFocus(sectionRef);
  const ids = useId();
  const idOf = (field: JudgeModelField) => `${ids}-${field}`;
  /**
   * A field's control's own attributes: its id, what it's focused by, and its sentence when it has one. It waits,
   * disabled, while a change runs, as the other Setup forms' busy fieldsets do, so a sentence says what was sent and its
   * focus never lands in a field being typed in.
   */
  const controlOf = (field: JudgeModelField) => ({
    id: idOf(field),
    "data-focus": `judge-${field}`,
    disabled: changing !== null,
    ...problemAttributes(idOf(field), problems[field]),
  });
  /** `field` as typed, its sentence gone. */
  const edited = (field: JudgeModelField) =>
    setProblems((old) => {
      const kept = { ...old };
      delete kept[field];
      return kept;
    });
  // Use OpenRouter goes once the setting reads OpenRouter, so focus on it would drop to <body>: it goes to the line
  // that took its place (#695).
  const {
    buttonRef: openRouterButton,
    lineRef: defaultLine,
    noteHeld,
    forget,
  } = useFocusLineWhenButtonGoes(openRouterButtonShown);

  /** Shows `body` as the setting; one that reads OpenRouter takes Use OpenRouter away, and its focus with it. */
  function showSetting(body: JudgeModelBody) {
    if (body.local_model === null) noteHeld();
    else forget();
    setResult(() => ({ kind: "model", body }));
  }

  /**
   * PUTs `localModel`. `handBack` (a save's, from `handToSave`) gives focus back to the field Enter was pressed in when
   * the change is refused.
   */
  async function change(
    what: Changing,
    localModel: JudgeModelChange["local_model"],
    handBack: () => void = () => {},
  ) {
    if (changeCall.current) return;
    changeCall.current = true;
    setChanging(what);
    setRefusal(null);
    setProblems({});
    const result = await setJudgeModel(getToken, me.team, localModel);
    if (result.kind !== "set" && result.kind !== "session-ended") {
      // Another Admin may have changed it since it was read, or this PUT may have landed with its answer lost: read it
      // again, busy still, so the shown setting is the server's, as the agent hook's rotation does.
      const reread = await askInTeam(getToken, me.team, fetchJudgeModel);
      if (reread.kind === "model") showSetting(reread.body);
    }
    changeCall.current = false;
    setChanging(null);
    if (result.kind === "set") {
      showSetting(result.body);
      return;
    }
    handBack();
    if (result.kind === "invalid") {
      const { fields, general } = judgeModelRefusal(result.words);
      const first = firstWithSentence(JUDGE_MODEL_FIELDS, fields);
      if (first !== undefined) focusOn(`judge-${first}`);
      setProblems(fields);
      setRefusal(general);
      return;
    }
    if (result.kind === "forbidden") refreshMe();
    const words = refusalWords(result, ONLY_ADMIN);
    if (words === null) return onSessionEnded();
    setRefusal(words);
  }

  function onSave(event: FormEvent) {
    event.preventDefault();
    if (changeCall.current) return;
    // The fields wait, disabled, while the save runs, so Enter in one hands its focus to Save.
    const handBack = handToSave(event);
    // Trimmed, as a paste can leave a space that the server would keep and every Judge call would then fail on; the
    // server's URL rule and model-name check say what else is wrong, in their own words.
    void change("save", { url: url.trim(), model: model.trim() }, handBack);
  }

  if (call.result === "loading") {
    return <p className="muted">Asking Warden's server about the Judge's model…</p>;
  }
  if (call.result.kind === "not-admin") return <p className="muted">{ADMIN_SETS}</p>;
  if (call.result.kind !== "model") {
    return (
      <>
        <CallRefused result={call.result} onRetry={call.retry} />
        <TeamRefused result={call.result} />
      </>
    );
  }
  const own = call.result.body.local_model;

  return (
    <div ref={sectionRef} className="judge-model">
      {own === null ? (
        // Takes focus after Use OpenRouter, but stays out of the Tab order.
        <p ref={defaultLine} className="judge-model-default" tabIndex={-1}>
          The Judge calls OpenRouter (the default).
        </p>
      ) : (
        <>
          <p>The Judge calls the Team's own model:</p>
          <dl className="judge-model-setting">
            <dt>URL</dt>
            <dd>
              <code className="judge-model-value">{own.url}</code>
            </dd>
            <dt>Model name</dt>
            <dd>
              <code className="judge-model-value">{own.model}</code>
            </dd>
          </dl>
          <p className="muted">Set {dayAndTimeWords(own.set_at)}</p>
          <div className="judge-model-actions">
            <button
              ref={openRouterButton}
              type="button"
              className="secondary"
              disabled={changing === "save"}
              aria-disabled={changing === "clear" ? "true" : undefined}
              aria-busy={changing === "clear"}
              onClick={() => void change("clear", null)}
            >
              Use OpenRouter
            </button>
          </div>
        </>
      )}
      {/* Named apart from its section, so a screen reader's landmarks tell the two apart. */}
      <form className="judge-model-form" aria-label="The Team's own model" onSubmit={onSave}>
        <div className="field">
          <label className="field-label" htmlFor={idOf("url")}>
            URL
          </label>
          <input
            {...controlOf("url")}
            type="text"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            placeholder="https://models.example.com/v1"
            value={url}
            onChange={(event) => {
              setUrl(event.target.value);
              edited("url");
            }}
          />
          <FieldProblem controlId={idOf("url")} sentence={problems.url} />
        </div>
        <div className="field">
          <label className="field-label" htmlFor={idOf("model")}>
            Model name
          </label>
          <input
            {...controlOf("model")}
            type="text"
            autoComplete="off"
            spellCheck={false}
            value={model}
            onChange={(event) => {
              setModel(event.target.value);
              edited("model");
            }}
          />
          <FieldProblem controlId={idOf("model")} sentence={problems.model} />
        </div>
        <p className="muted">
          An OpenAI-compatible base URL over https, whose host is on the public internet.
        </p>
        <div className="form-actions">
          <button
            type="submit"
            className="primary"
            disabled={changing === "clear"}
            aria-disabled={changing === "save" ? "true" : undefined}
            aria-busy={changing === "save"}
          >
            Save
          </button>
        </div>
        {refusal !== null && (
          <p className="notice" role="alert">
            {refusal}
          </p>
        )}
      </form>
    </div>
  );
}
