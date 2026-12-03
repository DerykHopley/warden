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
  const zods = typeof locale === "string" ? locale : (locale?.message ?? "Invalid input");
  return issue.code === "invalid_type"
    ? issue.message.replace(RECEIVED, "") === zods.replace(RECEIVED, "")
    : issue.message === zods;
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

/** What's wrong with the field, after its name: `is empty`, `isn't an email address`. */
function plainWords(issue: z.core.$ZodIssue): string {
  switch (issue.code) {
    case "invalid_type":
      // A body that isn't JSON reads as undefined.
      if (issue.path.length === 0 && issue.expected === "object") return "isn't a JSON object";
      if (issue.message.endsWith("received undefined")) return "is missing";
      return `isn't ${TYPES[issue.expected] ?? issue.expected}`;
    case "too_small": {
      const unit = UNITS[issue.origin];
      if (unit === undefined) {
        return issue.inclusive === false
          ? `is ${issue.minimum} or under`
          : `is under ${issue.minimum}`;
      }
      if (issue.exact === true) return `isn't exactly ${issue.minimum} ${unit}`;
      return Number(issue.minimum) === 1 ? "is empty" : `is under ${issue.minimum} ${unit}`;
    }
    case "too_big": {
      const unit = UNITS[issue.origin];
      if (unit === undefined) {
        return issue.inclusive === false
          ? `is ${issue.maximum} or over`
          : `is over ${issue.maximum}`;
      }
      if (issue.exact === true) return `isn't exactly ${issue.maximum} ${unit}`;
      return `is over ${issue.maximum} ${unit}`;
    }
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
