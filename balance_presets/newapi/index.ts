import { newapiBalance } from "../../src/lib/balance/newapi.ts";
import { definePreset } from "../../src/lib/balance/sdk.ts";

export default definePreset({ run: newapiBalance });
