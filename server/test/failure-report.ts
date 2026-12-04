// A test's steps, timed, for a failure that says where the time went (#1056): when the test fails, its timeout
// included, the failure gives each step's start and time (a step still running, how long it had run) and every text
// attached to it, such as a child server's output, which would otherwise be lost with the killed child.
import { onTestFailed } from "vitest";

type Step = { name: string; start: number; end?: number };
type Attached = { label: string; text: string };

/** Names a text, read when the test fails, for its failure: a `failureReport`'s `attach`. */
export type Attach = (label: string, read: () => string) => void;

/** The failure's text: each step at its ms from `began`, then each attached text under its label. */
export function failureText({
  began,
  now,
  steps,
  attached,
}: {
  began: number;
  now: number;
  steps: readonly Step[];
  attached: readonly Attached[];
}): string {
  const ms = (time: number) => Math.round(time);
  const stepLines = steps.map(({ name, start, end }) =>
    end === undefined
      ? `  ${name}: at ${ms(start - began)}, still running after ${ms(now - start)} ms`
      : `  ${name}: at ${ms(start - began)}, took ${ms(end - start)} ms`,
  );
  return [
    "Steps, at ms from the test's start:",
    ...(stepLines.length ? stepLines : ["  (none started)"]),
    ...attached.flatMap(({ label, text }) => ["", `${label}:`, text.trimEnd() || "(empty)"]),
  ].join("\n");
}

/**
 * A report for the running test, so called at its start, before its first `await`: a hook registered after a timeout
 * would land on the file's next test. `step` times `run` under `name`; `attach` names a text read when the test fails.
 * A failure adds one error, after the test's own, with `failureText`.
 */
export function failureReport() {
  const began = performance.now();
  const steps: Step[] = [];
  const attached: { label: string; read: () => string }[] = [];
  onTestFailed(() => {
    throw new Error(
      failureText({
        began,
        now: performance.now(),
        steps,
        attached: attached.map(({ label, read }) => ({ label, text: read() })),
      }),
    );
  });
  const attach: Attach = (label, read) => {
    attached.push({ label, read });
  };
  return {
    async step<T>(name: string, run: () => Promise<T>): Promise<T> {
      const step: Step = { name, start: performance.now() };
      steps.push(step);
      try {
        return await run();
      } finally {
        step.end = performance.now();
      }
    },
    attach,
  };
}
