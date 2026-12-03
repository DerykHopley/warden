// How every route words a body a schema refused, so a 400 reads the same on each: the app's own routes and the
// modules' (which may import this file; the app still imports no module, ADR 0005).
import { z } from "zod";

/**
 * A body a schema refused, as one line a person can act on: each issue's field and what's wrong with it, such as
 * `reason: is over 2000 characters`, as the Judge's model's refusals read (#464). A schema's own words stay as they are;
 * zod's own English (`Too big: expected string to have <=2000 characters`) is put in plain words (#885).
 */
export function refusedBody(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const words = zodWrote(issue) ? plainWords(issue) : issue.message;
      return `${issue.path.join(".") || "body"}: ${words}`;
    })
    .join("; ");
}

/** zod words a wrong type with what it was given, which the issue no longer holds: compared up to there. */
const RECEIVED = /, received .*$/;

/** Whether the issue's message is zod's own English (its locale's words for it), rather than the schema's. */
function zodWrote(issue: z.core.$ZodIssue): boolean {
  const locale = z.config().localeError?.({ ...issue, input: undefined });
  const zodsMessage = typeof locale === "string" ? locale : (locale?.message ?? "Invalid input");
  return issue.code === "invalid_type"
    ? issue.message.replace(RECEIVED, "") === zodsMessage.replace(RECEIVED, "")
    : issue.message === zodsMessage;
}

/** The types a body's field can be, as a person reads them. */
const TYPES: Readonly<Record<string, string>> = {
  string: "text",
  number: "a number",
  int: "a whole number",
  boolean: "true or false",
  object: "an object",
  array: "a list",
};

/** What a too short or too long text, list or set is counted in; a number has none. */
const UNITS: Readonly<Record<string, string>> = {
  string: "characters",
  array: "items",
  set: "items",
};

/** The formats a field may be refused for, as a person reads them; any other reads as a form Warden doesn't take. */
const FORMATS: Readonly<Record<string, string>> = {
  email: "an email address",
  datetime: "a date and time",
  date: "a date",
  url: "a URL",
};

/** Values as a list to choose from: `"member", "lead" or "admin"`. */
function oneOf(values: readonly unknown[]): string {
  const words = values.map((value) => JSON.stringify(value));
  const last = words.pop();
  return words.length === 0 ? `${last}` : `${words.join(", ")} or ${last}`;
}

/**
 * A number, or a text, list or set's count, past its bound: `under` a minimum or `over` a maximum, such as
 * `is over 2000 characters`, `is 0 or under`, or `is empty` for a count under 1.
 */
function pastBound(
  issue: z.core.$ZodIssueTooSmall | z.core.$ZodIssueTooBig,
  bound: number | bigint,
  past: "under" | "over",
): string {
  const unit = UNITS[issue.origin];
  if (unit === undefined)
    return issue.inclusive === false ? `is ${bound} or ${past}` : `is ${past} ${bound}`;
  if (issue.exact === true) return `isn't exactly ${bound} ${unit}`;
  if (past === "under" && Number(bound) === 1) return "is empty";
  return `is ${past} ${bound} ${unit}`;
}

/** What's wrong with the field, after its name: `is empty`, `isn't an email address`. */
function plainWords(issue: z.core.$ZodIssue): string {
  switch (issue.code) {
    case "invalid_type":
      // A body that isn't JSON reads as undefined.
      if (issue.path.length === 0 && issue.expected === "object") return "isn't a JSON object";
      if (issue.message.endsWith("received undefined")) return "is missing";
      return `isn't ${TYPES[issue.expected] ?? issue.expected}`;
    case "too_small":
      return pastBound(issue, issue.minimum, "under");
    case "too_big":
      return pastBound(issue, issue.maximum, "over");
    case "invalid_format": {
      const format = FORMATS[issue.format];
      return format === undefined ? "isn't in a form Warden takes" : `isn't ${format}`;
    }
    case "invalid_value":
      return `isn't ${oneOf(issue.values)}`;
    case "invalid_union":
      // A discriminated union names the values its field takes.
      return "options" in issue && Array.isArray(issue.options)
        ? `isn't ${oneOf(issue.options)}`
        : "isn't one Warden takes";
    case "unrecognized_keys":
      return issue.keys.length === 1
        ? `holds a field Warden doesn't take: ${issue.keys[0]}`
        : `holds fields Warden doesn't take: ${issue.keys.join(", ")}`;
    case "not_multiple_of":
      return `isn't a multiple of ${issue.divisor}`;
    default:
      return "isn't one Warden takes";
  }
}
