// A Copy button and its line (#1688): Setup's agent hook copies its token and block through it, and Guard Local's
// commands on Me and Setup copy each command, so a copy looks and reads the same wherever it is. The clipboard holds
// one thing, so rows inside one `CopyRows` show one line between them: the last copy's.
import { createContext, useContext, useId, useState, type ReactNode, type Ref } from "react";
import { CANT_COPY, COPIED, copied } from "./clipboard.ts";

/** Which row in the group copied last; null outside a `CopyRows`, where each row keeps its own line. */
const LastCopy = createContext<{ last: string | null; copiedBy: (row: string) => void } | null>(
  null,
);

/** Rows that share one line: a copy in one clears the line beside another. */
export function CopyRows({ children }: { children: ReactNode }) {
  const [last, copiedBy] = useState<string | null>(null);
  return <LastCopy.Provider value={{ last, copiedBy }}>{children}</LastCopy.Provider>;
}

/** A secondary button named `label` that copies `text`, with "Copied." or the select-by-hand line while it shows. */
export function CopyRow({
  label,
  text,
  buttonRef,
}: {
  label: string;
  text: string;
  buttonRef?: Ref<HTMLButtonElement>;
}) {
  const row = useId();
  const group = useContext(LastCopy);
  /** This row's last copy: the text, and whether the clipboard took it. Its line shows while that text does. */
  const [copy, setCopy] = useState<{ text: string; ok: boolean } | null>(null);
  const shown = copy?.text === text && (group === null || group.last === row) ? copy : null;

  return (
    <div className="hook-copy">
      <button
        ref={buttonRef}
        type="button"
        className="secondary"
        onClick={() =>
          void copied(text).then((ok) => {
            setCopy({ text, ok });
            group?.copiedBy(row);
          })
        }
      >
        {label}
      </button>
      {shown === null ? null : shown.ok ? (
        <span className="muted" role="status">
          {COPIED}
        </span>
      ) : (
        <p className="notice" role="alert">
          {CANT_COPY}
        </p>
      )}
    </div>
  );
}
