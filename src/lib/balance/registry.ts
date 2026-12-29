import { fileURLToPath } from "node:url";
import { checkMetadataFields, checkText, discoverPackages } from "../preset-registry.ts";
import type { BalancePreset, BalanceMetadata } from "./types.ts";

function checkMetadata(data: unknown, file: string): asserts data is BalanceMetadata {
  checkMetadataFields(data, file, ["fallbackToApiKey", "summary", "hint"]);
  checkText(data.summary, `${file}.summary`);
  checkText(data.hint, `${file}.hint`);
  if (data.id === "none" || data.id === "custom") throw new Error(`余额预设保留名称：${data.id}`);
  if (typeof data.fallbackToApiKey !== "boolean") throw new Error(`${file}.fallbackToApiKey 必须是布尔值`);
}

export function discoverBalancePresets(directory: string) {
  return discoverPackages<BalanceMetadata, BalancePreset>(directory, "余额", checkMetadata);
}

export const balancePresets = discoverBalancePresets(fileURLToPath(new URL("../../../balance_presets/", import.meta.url)));
export const defaultBalance = [...balancePresets.values()].find(preset => preset.metadata.default)?.metadata.id ?? "none";
