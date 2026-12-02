// Guard's "may have moved" rule (ADR 0005, GLOSSARY Unconfirmed fix): the same Rule on the same Asset. On a Device
// (#823) each setting is one agent's (`<agent>.login-org`), so a Finding there moves only to the same setting: one
// agent's login put right isn't "moved" to another agent's new one.
import type { Location } from "@warden/contracts";
import { sameAsset, type MoveRule } from "../../findings/index.ts";

const settingName = (location: Location) =>
  location.kind === "setting" ? location.name : undefined;

export const guardMoveRule: MoveRule = (fixed, opened) =>
  fixed.rule_id === opened.rule_id &&
  sameAsset(fixed.asset, opened.asset) &&
  (fixed.asset.kind !== "device" || settingName(fixed.location) === settingName(opened.location));
