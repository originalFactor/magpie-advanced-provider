import { fileURLToPath } from "node:url";
import { checkMetadataFields, checkObject, checkText, discoverPackages } from "../preset-registry.ts";
import type { CheckinPreset } from "./sdk.ts";
import type { PresetMetadata } from "./types.ts";

function checkMetadata(data: unknown, file: string): asserts data is PresetMetadata {
  checkMetadataFields(data, file, ["description", "credential", "ui", "telegram"]);
  checkText(data.description, `${file}.description`);
  if (data.telegram !== undefined && typeof data.telegram !== "boolean") throw new Error(`${file}.telegram 必须是布尔值`);
  const { credential, ui } = data;
  checkObject(credential, `${file}.credential`, ["mode", "label", "placeholder", "hint", "scope", "validateLogin"]);
  if (credential.scope !== undefined && credential.scope !== "account" && credential.scope !== "key") throw new Error(`${file}.credential.scope 必须是 account 或 key`);
  if (credential.validateLogin !== undefined && (credential.mode !== "login" || typeof credential.validateLogin !== "boolean")) throw new Error(`${file}.credential.validateLogin 仅用于 login 模式，必须是布尔值`);
  if (credential.mode !== "token" && credential.mode !== "login") throw new Error(`${file}.credential.mode 必须是 token 或 login`);
  checkText(credential.label, `${file}.credential.label`);
  if (credential.placeholder !== undefined) checkText(credential.placeholder, `${file}.credential.placeholder`);
  if (credential.hint !== undefined) checkText(credential.hint, `${file}.credential.hint`);
  checkObject(ui, `${file}.ui`, ["hint"]);
  checkText(ui.hint, `${file}.ui.hint`);
}

export function discoverPresets(directory: string) {
  return discoverPackages<PresetMetadata, CheckinPreset>(directory, "签到", checkMetadata);
}

export const presets = discoverPresets(fileURLToPath(new URL("../../../checkin_presets/", import.meta.url)));
