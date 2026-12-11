// The two commands that put Guard Local on a laptop and link it to its person (Guard Local spec #562, stories 4 and 6):
// the install script from this Warden, then the login with the Team's id. Me's Connect step (#910) and Setup's Laptop
// profiles section (#1222) both show them through this one list, so their words and command blocks can't drift. Each
// command wraps in its block, so nothing scrolls sideways on a phone, and has a Copy button under it (#1688), the
// `CopyRow` Setup's agent hook copies through. Running the install again is also how a laptop updates (#1682,
// docs/guard-local.md, Upgrading): a laptop linked before 0.3.0 has no hook until one more login, which is the login
// step's own command, as a login without `--team` is refused.
import { CopyRow, CopyRows } from "./CopyRow.tsx";

/** A command's block, with its Copy button under it. */
function Command({ text, label }: { text: string; label: string }) {
  return (
    <>
      <pre className="hook-block">
        <code>{text}</code>
      </pre>
      <CopyRow label={label} text={text} />
    </>
  );
}

/** The install and login steps, with this page's origin and `team` filled in; `labelledBy` is the heading naming them. */
export function GuardLocalCommands({ team, labelledBy }: { team: string; labelledBy: string }) {
  const origin = location.origin;
  return (
    <CopyRows>
      <ol className="connect-step" aria-labelledby={labelledBy}>
        <li>
          Install or update Guard Local:
          <Command
            text={`curl -fsSL ${origin}/api/guard-local/install.sh | sh`}
            label="Copy install command"
          />
          Run it again to update Guard Local in place; the laptop stays linked. After updating from
          0.2.0 or earlier, run the login command below once to add the hook.
        </li>
        <li>
          Link it to you:
          <Command text={`guard-local login --team ${team}`} label="Copy login command" />
          It asks whether this is a Company device or a Personal device, then shows a code. Enter
          the code at <a href="/device">{`${origin}/device`}</a>, signed in to Warden.
        </li>
      </ol>
    </CopyRows>
  );
}
