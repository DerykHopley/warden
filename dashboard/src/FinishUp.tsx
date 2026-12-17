// What's left to do outside Warden once a Team or an account is deleted (#1725): Guard Local's uninstall on each
// laptop, which Warden can't run itself. The signed-out overview's notice is here, apart from `Deletion.tsx`, so the
// signed-out pages don't load the signed-in sections.
import { useId } from "react";
import { CopyRow } from "./CopyRow.tsx";

/** The command that takes Guard Local off a laptop. */
export const UNINSTALL_COMMAND = "guard-local uninstall";

/** Guard Local's uninstall command, in a block with its Copy button. */
export function UninstallCommand() {
  return (
    <>
      <pre className="hook-block">
        <code>{UNINSTALL_COMMAND}</code>
      </pre>
      <CopyRow label="Copy uninstall command" text={UNINSTALL_COMMAND} />
    </>
  );
}

/** The signed-out overview's notice once the person's account is deleted, with what's left to do on each laptop. */
export function AccountDeletedNotice() {
  const headingId = useId();
  return (
    <section className="notice account-deleted" aria-labelledby={headingId}>
      <h2 id={headingId}>Your account is deleted</h2>
      <p>To finish, run this on each laptop you connected to Warden:</p>
      <UninstallCommand />
    </section>
  );
}
