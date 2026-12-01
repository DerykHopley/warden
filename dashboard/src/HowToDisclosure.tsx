import type { ReactNode } from "react";

/**
 * A how-to disclosure (`docs/design.md`'s how-to look): `summary` over `children`, open when `open` says. The browser's
 * own toggle is read back through `onToggle`, so find-in-page opening it is kept too. The summary takes `summaryId`,
 * so the caller's list inside can be named by it (`aria-labelledby`).
 */
export function HowToDisclosure({
  summary,
  summaryId,
  open,
  onToggle,
  className,
  children,
}: {
  summary: string;
  summaryId: string;
  open: boolean;
  onToggle: (open: boolean) => void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <details
      className={className === undefined ? "how-to" : `how-to ${className}`}
      open={open}
      onToggle={(event) => onToggle(event.currentTarget.open)}
    >
      <summary id={summaryId}>{summary}</summary>
      {children}
    </details>
  );
}
