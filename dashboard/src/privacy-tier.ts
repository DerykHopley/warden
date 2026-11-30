// A Privacy tier as the dashboard says it (GLOSSARY.md): the one place these words live, so Setup's picker and Me's
// first-day section always say the same thing.
import type { PrivacyTier } from "@warden/contracts";

/** Each tier and what it adds, in GLOSSARY's words ("Privacy tier"). */
export const TIER_WORDS: Record<PrivacyTier, string> = {
  metadata: "Metadata: tool names and outcomes",
  details: "Details: adds commands, file paths and URLs",
  content: "Content: adds tool output and prompts",
};
