import { readFileSync } from "node:fs";
import { parse } from "yaml";

const defaults = parse(readFileSync(new URL("../../configs/applications/chat.yaml", import.meta.url), "utf8"));
export const defaultRole: string = defaults.role;
export const defaultSummaryPrompt: string = defaults.summaryPrompt;
