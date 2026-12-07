// Ask Warden's eval settings (spec #1072, slice 1c-i, #1082): the Judge eval's (`readEvalSettings`), plus the grader
// (WARDEN_EVAL_GRADER) and which key each paid model's calls use, by the owner's key rule (`paidModel`, shared with the
// Judge's eval since #556): an `anthropic/` model goes to Anthropic's Messages API with WARDEN_EVAL_ANTHROPIC_API_KEY
// (or its backup) when it's set, else to OpenRouter; every other paid model goes to OpenRouter. Each problem stops the
// run before any case, naming the variable, never a key's value. A run that starts on the first Anthropic key switches
// to the backup when the first runs out of credit (`runChatEval`).
import { readEvalSettings, type EvalSettings } from "../judge-eval/settings.ts";
import {
  ANTHROPIC_BACKUP_KEY_VARIABLE,
  ANTHROPIC_KEY_VARIABLE,
  backupNoticeOf,
  paidModel,
  readKeys,
  type Keys,
  type PaidModel,
} from "./anthropic-keys.ts";

export {
  ANTHROPIC_BACKUP_KEY_VARIABLE,
  ANTHROPIC_KEY_VARIABLE,
  ANTHROPIC_KEY_VARIABLES,
  ANTHROPIC_KEYS,
  USE_BACKUP_VARIABLE,
  type AnthropicKey,
} from "./anthropic-keys.ts";

/** Who answers a chat eval call: a local model, OpenRouter, or Anthropic's API directly. */
export const CHAT_EVAL_PROVIDERS = ["local", "openrouter", "anthropic"] as const;
export type ChatEvalProvider = (typeof CHAT_EVAL_PROVIDERS)[number];

/** A model the run calls, and what reaching it takes; a paid model is named by its OpenRouter slug either way. */
export type ChatEvalModel = { provider: "local"; model: string; url: string } | PaidModel;

/**
 * How a case is answered (#1170): in one model call with the one-call instructions (`one_call`), or through Ask
 * Warden's agent with its read tools (`agent`), as the live route answers.
 */
export const CHAT_EVAL_MODES = ["one_call", "agent"] as const;
export type ChatEvalMode = (typeof CHAT_EVAL_MODES)[number];

/** The variable naming the mode: unset or empty is one call. */
export const CHAT_MODE_VARIABLE = "WARDEN_EVAL_CHAT_MODE";

export type ChatEvalSettings = Omit<EvalSettings, "models" | "anthropicBackup" | "backupNotice"> & {
  /** Every answer model, the local ones first, each with the provider its calls go to. */
  models: ChatEvalModel[];
  /** How each case is answered (#1170); in agent mode, every answer model is on Anthropic's API. */
  mode: ChatEvalMode;
  /** The model that grades each answer. */
  grader: ChatEvalModel;
  /**
   * The backup key an `anthropic` model's calls switch to when the first key runs out of credit: set when they start on
   * the first key and the backup is set. Never printed.
   */
  anthropicBackup?: string;
  /** The line the run prints before any call when its Anthropic calls start on the backup because the first is unset. */
  backupNotice?: string;
};

/** An OpenRouter slug: the vendor, a slash, the model (anthropic/claude-sonnet-5.5, openai/gpt-oss-120b). */
const SLUG = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9._:-]*$/i;

const LOCAL = "local:";

/** Stands in for OpenRouter's key in the Judge's reader when no model needs it: every paid model's key is set below. */
const CHECKED_HERE = "checked by readChatEvalSettings";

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

/**
 * The grader alone, for the grader check (`eval:chat-grader`): WARDEN_EVAL_GRADER, its URL or its key. Prints with
 * `log` the notice `readChatEvalSettings` returns when the grader starts on the backup because the first key is unset.
 */
export function readGraderSetting(
  env: Record<string, string | undefined>,
  log: (line: string) => void = console.log,
): ChatEvalModel {
  const keys = readKeys(env);
  const grader = readGrader(env, env.WARDEN_EVAL_LOCAL_URL?.trim() || undefined, keys);
  const notice = backupNoticeOf([grader], keys);
  if (notice !== undefined) log(notice);
  return grader;
}

/**
 * WARDEN_EVAL_CHAT_MODE's mode: one call when unset, empty or `one_call`; throws at any other value, naming the variable
 * and the values it takes, never the value it holds.
 */
function readMode(env: Record<string, string | undefined>): ChatEvalMode {
  const value = env[CHAT_MODE_VARIABLE]?.trim() ?? "";
  if (value === "" || value === "one_call") return "one_call";
  if (value === "agent") return "agent";
  throw new Error(
    `${CHAT_MODE_VARIABLE} is neither one_call nor agent: unset it for one call, or set it to agent`,
  );
}

/**
 * In agent mode (#1170), throws at an answer model that wouldn't go to Anthropic's API: a local one, a slug outside
 * `anthropic/`, or an `anthropic/` slug with neither Anthropic key set, which would go to OpenRouter. Names the mode
 * and the key variables, never a key's value.
 */
function checkAgentModel(model: { provider: string; model: string }, keys: Keys): void {
  const route =
    model.provider === "local"
      ? "a local model"
      : !model.model.startsWith("anthropic/") || keys.anthropic === undefined
        ? "OpenRouter"
        : undefined;
  if (route === undefined) return;
  const name = model.provider === "local" ? `${LOCAL}${model.model}` : model.model;
  throw new Error(
    `${CHAT_MODE_VARIABLE} is agent, which answers on Anthropic's API only, with an anthropic/ model and ` +
      `${ANTHROPIC_KEY_VARIABLE} or ${ANTHROPIC_BACKUP_KEY_VARIABLE} set: ${name} would go to ${route}`,
  );
}

/**
 * The run's settings from `env`: `readEvalSettings`'s, each paid model sent to the provider its key allows, the grader
 * (WARDEN_EVAL_GRADER) and the mode (WARDEN_EVAL_CHAT_MODE, #1170). A paid model needs OPENROUTER_API_KEY only when it
 * goes to OpenRouter; in agent mode every answer model must go to Anthropic. With an `anthropic` model, the backup to
 * switch to and the notice that the backup pays, when either applies. Throws at the first problem, naming its
 * variable.
 */
export function readChatEvalSettings(
  env: Record<string, string | undefined>,
  caseNames: readonly string[],
): ChatEvalSettings {
  const keys = readKeys(env);
  const mode = readMode(env);
  // Each paid model's key is checked below, after agent mode's check: CHECKED_HERE stands in for OpenRouter's key, so
  // the Judge's reader doesn't refuse a model first.
  const base = readEvalSettings(
    { ...env, OPENROUTER_API_KEY: keys.openRouter ?? CHECKED_HERE },
    caseNames,
  );
  if (mode === "agent") for (const model of base.models) checkAgentModel(model, keys);
  const models = base.models.map((model) =>
    model.provider === "local"
      ? model
      : paidModel("WARDEN_EVAL_OPENROUTER_MODELS", model.model, keys),
  );
  const url = env.WARDEN_EVAL_LOCAL_URL?.trim() || undefined;
  const grader = readGrader(env, url, keys);
  const onAnthropic = [...models, grader].some(({ provider }) => provider === "anthropic");
  const backupNotice = backupNoticeOf([...models, grader], keys);
  // The Anthropic backup and its notice are this reader's own, not the Judge reader's, as the grader counts too.
  return {
    resultsFile: base.resultsFile,
    split: base.split,
    caseNames: base.caseNames,
    models,
    mode,
    grader,
    ...(onAnthropic && keys.backup !== undefined ? { anthropicBackup: keys.backup } : {}),
    ...(backupNotice === undefined ? {} : { backupNotice }),
  };
}
