// The two commands that put Guard Local on a laptop and link it to its person (Guard Local spec #562, stories 4 and 6):
// the install script from this Warden, then the login with the Team's id. Me's Connect step (#910) and Setup's Laptop
// profiles section (#1222) both show them through this one list, so their words and command blocks can't drift. Each
// command wraps in its block, so nothing scrolls sideways on a phone, and has a Copy button under it (#1688) that copies
// it as Setup's agent hook copies its block, with the same lines. Running the install again is also how a laptop
// updates (#1682, docs/guard-local.md, Upgrading): a laptop linked before 0.3.0 has no hook until one more login,
// which is the login step's own command, as a login without `--team` is refused.
import { useState } from "react";
import { CANT_COPY, COPIED, copied } from "./clipboard.ts";

/** Which command a Copy button copies. */
type Command = "install" | "login";

/** The install and login steps, with this page's origin and `team` filled in; `labelledBy` is the heading naming them. */
export function GuardLocalCommands({ team, labelledBy }: { team: string; labelledBy: string }) {
  const origin = location.origin;
  const commands: Record<Command, string> = {
    install: `curl -fsSL ${origin}/api/guard-local/install.sh | sh`,
    login: `guard-local login --team ${team}`,
  };
  /** The last copy: which command, its text, and whether the clipboard took it. Its line shows while that text does. */
  const [copy, setCopy] = useState<{ which: Command; text: string; ok: boolean } | null>(null);

  /** A command's block and its Copy button, with the last copy's line while it copied this command as shown. */
  const block = (which: Command) => {
    const text = commands[which];
    const line =
      copy?.which !== which || copy.text !== text ? null : copy.ok ? (
        <span className="muted" role="status">
          {COPIED}
        </span>
      ) : (
        <p className="notice" role="alert">
          {CANT_COPY}
        </p>
      );
    return (
      <>
        <pre className="hook-block">
          <code>{text}</code>
        </pre>
        <div className="hook-copy">
          <button
            type="button"
            className="secondary"
            onClick={() => void copied(text).then((ok) => setCopy({ which, text, ok }))}
          >
            Copy {which} command
          </button>
          {line}
        </div>
      </>
    );
  };

  return (
    <ol className="connect-step" aria-labelledby={labelledBy}>
      <li>
        Install or update Guard Local:
        {block("install")}
        Run it again to update Guard Local in place; the laptop stays linked. After updating from
        0.2.0 or earlier, run the login command below once to add the hook.
      </li>
      <li>
        Link it to you:
        {block("login")}
        It asks whether this is a Company device or a Personal device, then shows a code. Enter the
        code at <a href="/device">{`${origin}/device`}</a>, signed in to Warden.
      </li>
    </ol>
  );
}
