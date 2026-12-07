// Which paid route an eval's model takes, by the owner's key rule (#1082, #1137), shared by Ask Warden's eval and the
// Judge's (#556): an `anthropic/` model goes to Anthropic's Messages API with WARDEN_EVAL_ANTHROPIC_API_KEY when it's
// set, else to OpenRouter; every other paid model goes to OpenRouter. The eval reads its own key names, never the
// general ANTHROPIC_API_KEY, which every Anthropic SDK and CLI in the checkout would pick up (#1082's review).
//
// A backup Anthropic key (#1137), WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY, eval-only too: an `anthropic/` model starts on
// it with WARDEN_EVAL_ANTHROPIC_USE_BACKUP=1, or when the first key is unset (before OpenRouter); a run that starts on
// the first key switches to it when the first runs out of credit (`switchingAnthropicModel`). Each problem throws,
// naming the variable, never a key's value.

/** Which of the eval's Anthropic keys a call went out on: the first (`anthropic`) or the backup (#1137). */
export const ANTHROPIC_KEYS = ["first", "backup"] as const;
export type AnthropicKey = (typeof ANTHROPIC_KEYS)[number];

/** A paid model the run calls, named by its OpenRouter slug either way, and the key reaching it takes. */
export type PaidModel =
  /** `apiKey` is OpenRouter's key: never printed. */
  | { provider: "openrouter"; model: string; apiKey: string }
  /** `apiKey` is the Anthropic key its calls start on, `key` says which: never printed. */
  | { provider: "anthropic"; model: string; apiKey: string; key: AnthropicKey };

/** The variable holding the eval's Anthropic key: read by the eval alone. */
export const ANTHROPIC_KEY_VARIABLE = "WARDEN_EVAL_ANTHROPIC_API_KEY";

/** The variable holding the eval's backup Anthropic key (#1137): read by the eval alone. */
export const ANTHROPIC_BACKUP_KEY_VARIABLE = "WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY";

/** Set to 1, the eval's Anthropic calls start on the backup key (#1137). */
export const USE_BACKUP_VARIABLE = "WARDEN_EVAL_ANTHROPIC_USE_BACKUP";

/** The variable each Anthropic key is read from, as the run's messages name it. */
export const ANTHROPIC_KEY_VARIABLES: Readonly<Record<AnthropicKey, string>> = {
  first: ANTHROPIC_KEY_VARIABLE,
  backup: ANTHROPIC_BACKUP_KEY_VARIABLE,
};

/** The line a run prints as its Anthropic calls switch to the backup key. */
export const SWITCHED_TO_BACKUP =
  `${ANTHROPIC_KEY_VARIABLE} is out of credit; the rest of the run's Anthropic calls use ` +
  ANTHROPIC_BACKUP_KEY_VARIABLE;

export type Keys = {
  /** The Anthropic key the run's `anthropic/` models start on; undefined when none is set. */
  anthropic: { key: AnthropicKey; apiKey: string } | undefined;
  /** The backup, when the run starts on the first key and it's set: what an out-of-credit first key switches to. */
  backup: string | undefined;
  /** Set when the run starts on the backup only because the first key is unset. */
  firstUnset: boolean;
  openRouter: string | undefined;
};

/**
 * The paid keys `env` sets, an empty one read as unset, and which Anthropic key the run starts on: the backup with
 * WARDEN_EVAL_ANTHROPIC_USE_BACKUP=1, else the first when it's set, else the backup when it's set. Throws, naming the
 * variable, at a flag other than empty or 1, and at the flag with the backup unset.
 */
export function readKeys(env: Record<string, string | undefined>): Keys {
  const first = env[ANTHROPIC_KEY_VARIABLE] || undefined;
  const backup = env[ANTHROPIC_BACKUP_KEY_VARIABLE] || undefined;
  const openRouter = env.OPENROUTER_API_KEY || undefined;
  const flag = env[USE_BACKUP_VARIABLE] ?? "";
  if (flag !== "" && flag !== "1")
    throw new Error(
      `${USE_BACKUP_VARIABLE} is neither 1 nor empty: set it to 1 to use the backup key`,
    );
  if (flag === "1") {
    if (backup === undefined)
      throw new Error(
        `${USE_BACKUP_VARIABLE} is 1, which needs ${ANTHROPIC_BACKUP_KEY_VARIABLE}, and it's unset`,
      );
    return {
      anthropic: { key: "backup", apiKey: backup },
      backup: undefined,
      firstUnset: false,
      openRouter,
    };
  }
  if (first !== undefined)
    return { anthropic: { key: "first", apiKey: first }, backup, firstUnset: false, openRouter };
  if (backup !== undefined)
    return {
      anthropic: { key: "backup", apiKey: backup },
      backup: undefined,
      firstUnset: true,
      openRouter,
    };
  return { anthropic: undefined, backup: undefined, firstUnset: false, openRouter };
}

/**
 * The provider a paid model's calls go to, with its key: Anthropic's API for an `anthropic/` slug when one of its keys
 * is set, else OpenRouter. Throws naming `variable` and the key variables it needs when none is set.
 */
export function paidModel(variable: string, model: string, keys: Keys): PaidModel {
  const anthropic = model.startsWith("anthropic/");
  if (anthropic && keys.anthropic !== undefined)
    return { provider: "anthropic", model, ...keys.anthropic };
  if (keys.openRouter !== undefined)
    return { provider: "openrouter", model, apiKey: keys.openRouter };
  const needs = anthropic
    ? `${ANTHROPIC_KEY_VARIABLE}, ${ANTHROPIC_BACKUP_KEY_VARIABLE} or OPENROUTER_API_KEY`
    : "OPENROUTER_API_KEY";
  throw new Error(`${variable} names ${model}, which needs ${needs}`);
}

/**
 * The line a run prints before any call when `models` include an `anthropic` one that starts on the backup only because
 * the first key is unset; undefined otherwise.
 */
export function backupNoticeOf(
  models: readonly { provider: string }[],
  keys: Keys,
): string | undefined {
  if (!keys.firstUnset || !models.some(({ provider }) => provider === "anthropic"))
    return undefined;
  return (
    `${ANTHROPIC_KEY_VARIABLE} is unset, so ${ANTHROPIC_BACKUP_KEY_VARIABLE} pays for the ` +
    "Anthropic calls"
  );
}
