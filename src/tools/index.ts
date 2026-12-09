import type { Tool } from "../types.ts";
import { calculate } from "./calculate.ts";
import { getCurrentTime } from "./current-time.ts";

export const tools: Tool[] = [calculate, getCurrentTime];
