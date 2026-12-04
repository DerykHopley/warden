// Ask Warden's eval settings (spec #1072, slice 1c-i, #1082): the Judge eval's (`readEvalSettings`, reused unchanged),
// plus the grader (WARDEN_EVAL_GRADER) and which key each paid model's calls use. The owner's rule: an `anthropic/`
// model goes to Anthropic's Messages API with WARDEN_EVAL_ANTHROPIC_API_KEY when it's set, else to OpenRouter; every
// other paid model goes to OpenRouter. Each problem stops the run before any case, naming the variable, never a key's
// value. The eval reads its own name, never the general ANTHROPIC_API_KEY, which every Anthropic SDK and CLI in the
// checkout would pick up (#1082's review).
import { readEvalSettings, type EvalSettings } from "../judge-eval/settings.ts";

/** Who answers a chat eval call: a local model, OpenRouter, or Anthropic's API directly. */
export const CHAT_EVAL_PROVIDERS = ["local", "openrouter", "anthropic"] as const;
export type ChatEvalProvider = (typeof CHAT_EVAL_PROVIDERS)[number];

/** A model the run calls, and what reaching it takes; a paid model is named by its OpenRouter slug either way. */
export type ChatEvalModel =
  | { provider: "local"; model: string; url: string }
  /** `apiKey` is OpenRouter's key: never printed. */
  | { provider: "openrouter"; model: string; apiKey: string }
  /** `apiKey` is Anthropic's key: never printed. */
  | { provider: "anthropic"; model: string; apiKey: string };

export type ChatEvalSettings = Omit<EvalSettings, "models"> & {
  /** Every answer model, the local ones first, each with the provider its calls go to. */
  models: ChatEvalModel[];
  /** The model that grades each answer. */
  grader: ChatEvalModel;
};

/** An OpenRouter slug: the vendor, a slash, the model (anthropic/claude-sonnet-5.5, openai/gpt-oss-120b). */
const SLUG = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9._:-]*$/i;

const LOCAL = "local:";

/** Stands in for OpenRouter's key in the Judge's reader when no model needs it: every paid model's key is set below. */
const CHECKED_HERE = "checked by readChatEvalSettings";

/** The variable holding the eval's Anthropic key: read by the eval alone. */
export const ANTHROPIC_KEY_VARIABLE = "WARDEN_EVAL_ANTHROPIC_API_KEY";

type Keys = { anthropic: string | undefined; openRouter: string | undefined };

/** The paid keys `env` sets, an empty one read as unset. */
const readKeys = (env: Record<string, string | undefined>): Keys => ({
  anthropic: env[ANTHROPIC_KEY_VARIABLE] || undefined,
  openRouter: env.OPENROUTER_API_KEY || undefined,
});

/**
 * The provider a paid model's calls go to, with its key: Anthropic's API for an `anthropic/` slug when its key is set,
 * else OpenRouter. Throws naming `variable` and the key variables it needs when neither is set.
 */
function paidModel(variable: string, model: string, keys: Keys): ChatEvalModel {
  const anthropic = model.startsWith("anthropic/");
  if (anthropic && keys.anthropic !== undefined)
    return { provider: "anthropic", model, apiKey: keys.anthropic };
  if (keys.openRouter !== undefined)
    return { provider: "openrouter", model, apiKey: keys.openRouter };
  const needs = anthropic
    ? `${ANTHROPIC_KEY_VARIABLE} or OPENROUTER_API_KEY`
    : "OPENROUTER_API_KEY";
  throw new Error(`${variable} names ${model}, which needs ${needs}`);
}

/** WARDEN_EVAL_GRADER's model: `local:<model>` at WARDEN_EVAL_LOCAL_URL, or a paid model's OpenRouter slug. */
function readGrader(
  env: Record<string, string | undefined>,
  url: string | undefined,
  keys: Keys,
): ChatEvalModel {
  const value = env.WARDEN_EVAL_GRADER;
  if (value === undefined)
    throw new Error(
      "set WARDEN_EVAL_GRADER to the grader: local:<model>, or a paid model's OpenRouter slug",
    );
  const grader = value.trim();
  if (grader === "") throw new Error("WARDEN_EVAL_GRADER is empty: name local:<model> or a slug");
  if (grader.startsWith(LOCAL) && grader.length > LOCAL.length) {
    if (url === undefined)
      throw new Error(
        "WARDEN_EVAL_GRADER names a local grader, which needs WARDEN_EVAL_LOCAL_URL, the models' base URL",
      );
    return { provider: "local", model: grader.slice(LOCAL.length), url };
  }
  if (!SLUG.test(grader))
    throw new Error(
      `WARDEN_EVAL_GRADER is "${grader}", not local:<model> or an OpenRouter slug such as anthropic/claude-sonnet-5.5`,
    );
  return paidModel("WARDEN_EVAL_GRADER", grader, keys);
}

/** The grader alone, for the grader check (`eval:chat-grader`): WARDEN_EVAL_GRADER, its URL or its key. */
export function readGraderSetting(env: Record<string, string | undefined>): ChatEvalModel {
  return readGrader(env, env.WARDEN_EVAL_LOCAL_URL?.trim() || undefined, readKeys(env));
}

/**
 * The run's settings from `env`: `readEvalSettings`'s, each paid model sent to the provider its key allows, and the
 * grader (WARDEN_EVAL_GRADER). A paid model needs OPENROUTER_API_KEY only when it goes to OpenRouter. Throws at the
 * first problem, naming its variable.
 */
export function readChatEvalSettings(
  env: Record<string, string | undefined>,
  caseNames: readonly string[],
): ChatEvalSettings {
  const keys = readKeys(env);
  // Each paid model's key is checked here, so the Judge's reader, which asks OpenRouter's key of every one, doesn't.
  const base = readEvalSettings(
    { ...env, OPENROUTER_API_KEY: keys.openRouter ?? CHECKED_HERE },
    caseNames,
  );
  const models = base.models.map((model) =>
    model.provider === "local"
      ? model
      : paidModel("WARDEN_EVAL_OPENROUTER_MODELS", model.model, keys),
  );
  const url = env.WARDEN_EVAL_LOCAL_URL?.trim() || undefined;
  return { ...base, models, grader: readGrader(env, url, keys) };
}
