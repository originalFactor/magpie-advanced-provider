import type { JsonObject, Protocol } from "../lib/types.js";

// Classic scripts share these contracts without adding a module to the page.
declare global {
  type PageObject = JsonObject;
  type PageProtocol = Protocol;
  var magpie: {
    ready: Promise<void>;
    options: {
      get(): Promise<unknown>;
      set(options: PageObject): Promise<PageObject | null | undefined>;
    };
  };
}
