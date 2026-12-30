import { claudeAdapter } from "./claude.ts";
import { opencodeAdapter } from "./opencode.ts";
import { HARNESS_IDS, type HarnessAdapter, type HarnessId } from "./types.ts";

export * from "./types.ts";
export { claudeAdapter, opencodeAdapter };

export const HARNESSES: Readonly<Record<HarnessId, HarnessAdapter>> = {
  claude: claudeAdapter,
  opencode: opencodeAdapter,
};

export const isHarnessId = (value: string): value is HarnessId =>
  HARNESS_IDS.some((id) => id === value);
