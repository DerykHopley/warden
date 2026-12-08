// The two commands that put Guard Local on a laptop and link it to its person (Guard Local spec #562, stories 4 and 6):
// the install script from this Warden, then the login with the Team's id. Me's Connect step (#910) and Setup's Laptop
// profiles section (#1222) both show them through this one list, so their words and command blocks can't drift. Each
// command wraps in its block, so nothing scrolls sideways on a phone; there is no Copy button.

/** The install and login steps, with this page's origin and `team` filled in; `labelledBy` is the heading naming them. */
export function GuardLocalCommands({ team, labelledBy }: { team: string; labelledBy: string }) {
  const origin = location.origin;
  return (
    <ol className="connect-step" aria-labelledby={labelledBy}>
      <li>
        Install Guard Local:
        <pre className="hook-block">
          <code>{`curl -fsSL ${origin}/api/guard-local/install.sh | sh`}</code>
        </pre>
      </li>
      <li>
        Link it to you:
        <pre className="hook-block">
          <code>{`guard-local login --team ${team}`}</code>
        </pre>
        It asks whether this is a Company device or a Personal device, then shows a code. Enter the
        code at <a href="/device">{`${origin}/device`}</a>, signed in to Warden.
      </li>
    </ol>
  );
}
